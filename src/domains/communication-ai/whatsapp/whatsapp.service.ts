import {
  Injectable,
  Logger,
  BadRequestException,
  ConflictException,
  NotFoundException,
} from "@nestjs/common";
import * as crypto from "crypto";
import { PrismaService } from "@/infrastructure/database/prisma.service";
import { RedisService } from "@/infrastructure/redis/redis.service";
import { RealtimeService } from "@/infrastructure/realtime/realtime.service";
import { TenantContext } from "@/common/context/tenant-context";
import { HotQueryCache } from "@/common/cache/hot-query-cache";
import {
  encryptSecret,
  decryptSecret,
  maskSecret,
} from "@/common/crypto/token-cipher";
import {
  AiAgentService,
  InboundReferralContext,
} from "../ai-agent/ai-agent.service";
import { StorageService } from "@/infrastructure/storage/storage.service";
import { TenantStatus } from "@prisma/client";

export interface SaveWhatsAppConfigDto {
  phoneNumberId: string;
  wabaId?: string;
  accessToken?: string;
  webhookVerifyToken?: string;
  displayPhoneNumber?: string;
  verifiedBusinessName?: string;
  adminAlertPhone?: string;
  isAiAutoReplyEnabled?: boolean;
  aiSystemInstructions?: string;
  verifyNow?: boolean;
  graphBaseUrl?: string;
}

interface ResolvedTenantWaCredentials {
  tenantId: string | null;
  tenantSlug: string;
  tenantName: string;
  phoneNumberId: string;
  accessToken: string;
  adminAlertPhone: string;
  isAiAutoReplyEnabled: boolean;
  isConfigured: boolean;
  graphBaseUrl: string;
}

@Injectable()
export class WhatsappService {
  private readonly logger = new Logger(WhatsappService.name);

  private get defaultApiVersion() {
    return process.env.WHATSAPP_API_VERSION || "v21.0";
  }

  private get defaultGraphBaseUrl() {
    return (process.env.META_GRAPH_API_URL || "https://graph.facebook.com").replace(
      /\/$/,
      ""
    );
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly realtime: RealtimeService,
    private readonly aiAgent: AiAgentService,
    private readonly storage: StorageService
  ) {}

  getCentralWebhookUrl(): string {
    const publicBase = (
      process.env.BACKEND_PUBLIC_URL ||
      process.env.API_PUBLIC_URL ||
      process.env.NEXT_PUBLIC_API_URL ||
      "https://truehive-erp-backend.cvnv925ffnxyj.ap-southeast-1.cs.amazonlightsail.com/api/v1"
    ).replace(/\/$/, "");

    if (publicBase.endsWith("/api/v1")) {
      return `${publicBase}/webhooks/whatsapp`;
    }
    return `${publicBase}/api/v1/webhooks/whatsapp`;
  }

  private normalizePhone(phone: string): string {
    const digits = (phone || "").replace(/\D/g, "");
    if (digits.startsWith("0") && digits.length === 10) {
      return `94${digits.slice(1)}`;
    }
    if (digits.length === 9 && digits.startsWith("7")) {
      return `94${digits}`;
    }
    return digits;
  }

  // ==========================================================
  // 1. MULTI-TENANT BYOK CONFIGURATION, ENCRYPTION & TEST API
  // ==========================================================

  async getTenantConfig(tenantId: string) {
    if (!tenantId) {
      throw new BadRequestException("Active tenant workspace is required");
    }

    return HotQueryCache.getOrCompute(tenantId, "whatsapp:config", 25_000, () =>
      this.computeTenantConfig(tenantId)
    );
  }

  private async computeTenantConfig(tenantId: string) {

    const [tenant, config] = await Promise.all([
      this.prisma.tenant.findUnique({ where: { id: tenantId } }),
      this.prisma.tenantWhatsAppConfig.findUnique({ where: { tenantId } }),
    ]);

    if (!tenant) {
      throw new NotFoundException("Tenant workspace not found");
    }

    let maskedToken: string | null = null;
    if (config?.encryptedAccessToken) {
      try {
        maskedToken = maskSecret(decryptSecret(config.encryptedAccessToken));
      } catch {
        maskedToken = "••••••••••••";
      }
    }

    const suggestedVerifyToken =
      config?.webhookVerifyToken ||
      `th_verify_${crypto
        .createHash("sha256")
        .update(`${tenantId}:${process.env.ENCRYPTION_SECRET || process.env.JWT_SECRET || "saas"}`)
        .digest("hex")
        .slice(0, 24)}`;

    return {
      success: true,
      webhookCallbackUrl: this.getCentralWebhookUrl(),
      globalVerifyTokenFallback: Boolean(process.env.WHATSAPP_VERIFY_TOKEN),
      isConfigured: Boolean(config?.phoneNumberId && config?.encryptedAccessToken),
      isConnected: Boolean(config?.isConnected),
      tenant: {
        id: tenant.id,
        name: tenant.name,
        slug: tenant.slug,
      },
      config: {
        onboardingMode: config?.onboardingMode || "BYOK",
        phoneNumberId: config?.phoneNumberId || "",
        wabaId: config?.wabaId || "",
        hasAccessToken: Boolean(config?.encryptedAccessToken),
        maskedAccessToken: maskedToken,
        webhookVerifyToken: suggestedVerifyToken,
        displayPhoneNumber: config?.displayPhoneNumber || "",
        verifiedBusinessName: config?.verifiedBusinessName || "",
        qualityRating: config?.qualityRating || null,
        adminAlertPhone: config?.adminAlertPhone || tenant.phone || "",
        isAiAutoReplyEnabled: config ? config.isAiAutoReplyEnabled : true,
        aiSystemInstructions: tenant.aiSystemInstructions || "",
        lastVerifiedAt: config?.lastVerifiedAt || null,
        lastWebhookAt: config?.lastWebhookAt || null,
      },
      quota: {
        planName: "Enterprise BYOK",
        subscriptionStatus: tenant.status || "ACTIVE",
        aiMessagesUsed: 0,
        maxAiMessages: -1,
        remainingAiMessages: -1,
        isUnlimited: true,
        usageCycleResetAt: null,
      },
    };
  }

  async saveTenantConfig(tenantId: string, dto: SaveWhatsAppConfigDto) {
    if (!tenantId) {
      throw new BadRequestException("Active tenant workspace is required");
    }

    const phoneNumberId = String(dto.phoneNumberId || "").trim();
    if (!phoneNumberId) {
      throw new BadRequestException("Meta Phone Number ID is required");
    }

    const conflicting = await this.prisma.tenantWhatsAppConfig.findUnique({
      where: { phoneNumberId },
    });
    if (conflicting && conflicting.tenantId !== tenantId) {
      throw new ConflictException(
        "This Meta WhatsApp Phone Number ID is already connected to another workspace."
      );
    }

    const existing = await this.prisma.tenantWhatsAppConfig.findUnique({
      where: { tenantId },
    });

    const rawToken = dto.accessToken ? String(dto.accessToken).trim() : "";
    if (!rawToken && !existing?.encryptedAccessToken) {
      throw new BadRequestException(
        "Permanent Meta Cloud API Access Token is required for initial setup."
      );
    }

    const encryptedAccessToken = rawToken
      ? encryptSecret(rawToken)
      : existing!.encryptedAccessToken;

    const verifyToken =
      (dto.webhookVerifyToken && dto.webhookVerifyToken.trim()) ||
      existing?.webhookVerifyToken ||
      `th_verify_${crypto
        .createHash("sha256")
        .update(`${tenantId}:${process.env.ENCRYPTION_SECRET || process.env.JWT_SECRET || "saas"}`)
        .digest("hex")
        .slice(0, 24)}`;

    await this.prisma.tenantWhatsAppConfig.upsert({
      where: { tenantId },
      create: {
        tenantId,
        onboardingMode: "BYOK",
        phoneNumberId,
        wabaId: dto.wabaId?.trim() || null,
        encryptedAccessToken,
        webhookVerifyToken: verifyToken,
        displayPhoneNumber: dto.displayPhoneNumber?.trim() || null,
        verifiedBusinessName: dto.verifiedBusinessName?.trim() || null,
        adminAlertPhone: dto.adminAlertPhone?.trim() || null,
        isAiAutoReplyEnabled:
          dto.isAiAutoReplyEnabled !== undefined ? Boolean(dto.isAiAutoReplyEnabled) : true,
        isConnected: existing?.isConnected ?? false,
      },
      update: {
        phoneNumberId,
        ...(dto.wabaId !== undefined ? { wabaId: dto.wabaId?.trim() || null } : {}),
        encryptedAccessToken,
        webhookVerifyToken: verifyToken,
        ...(dto.displayPhoneNumber !== undefined
          ? { displayPhoneNumber: dto.displayPhoneNumber?.trim() || null }
          : {}),
        ...(dto.verifiedBusinessName !== undefined
          ? { verifiedBusinessName: dto.verifiedBusinessName?.trim() || null }
          : {}),
        ...(dto.adminAlertPhone !== undefined
          ? { adminAlertPhone: dto.adminAlertPhone?.trim() || null }
          : {}),
        ...(dto.isAiAutoReplyEnabled !== undefined
          ? { isAiAutoReplyEnabled: Boolean(dto.isAiAutoReplyEnabled) }
          : {}),
      },
    });

    if (dto.aiSystemInstructions !== undefined) {
      await this.prisma.tenant.update({
        where: { id: tenantId },
        data: { aiSystemInstructions: dto.aiSystemInstructions?.trim() || null },
      });
    }

    await Promise.all([
      this.redis.del(`wa:creds:${tenantId}`),
      this.redis.del(`wa:route:phone:${phoneNumberId}`),
      ...(existing?.phoneNumberId && existing.phoneNumberId !== phoneNumberId
        ? [this.redis.del(`wa:route:phone:${existing.phoneNumberId}`)]
        : []),
    ]);

    if (dto.verifyNow) {
      const verifyResult = await this.testTenantConnection(tenantId, {
        graphBaseUrl: dto.graphBaseUrl,
      });
      return {
        ...(await this.getTenantConfig(tenantId)),
        verification: verifyResult,
      };
    }

    return {
      ...(await this.getTenantConfig(tenantId)),
      message: "WhatsApp Cloud API credentials encrypted (AES-256-GCM) and saved successfully.",
    };
  }

  async testTenantConnection(
    tenantId: string,
    options?: { graphBaseUrl?: string; sendTestTo?: string }
  ) {
    const config = await this.prisma.tenantWhatsAppConfig.findUnique({
      where: { tenantId },
    });
    if (!config || !config.phoneNumberId || !config.encryptedAccessToken) {
      throw new BadRequestException(
        "Please save your Phone Number ID and Permanent Access Token before testing."
      );
    }

    let plainToken = "";
    try {
      plainToken = decryptSecret(config.encryptedAccessToken);
    } catch {
      throw new BadRequestException(
        "Stored Access Token could not be decrypted. Please re-enter your Permanent Access Token."
      );
    }

    const baseUrl = (options?.graphBaseUrl || this.defaultGraphBaseUrl).replace(/\/$/, "");
    const url = `${baseUrl}/${this.defaultApiVersion}/${encodeURIComponent(
      config.phoneNumberId
    )}?fields=display_phone_number,verified_name,quality_rating,code_verification_status,status,account_mode,webhook_configuration`;

    let res: Response;
    try {
      res = await fetch(url, {
        method: "GET",
        headers: { Authorization: `Bearer ${plainToken}` },
        signal: AbortSignal.timeout(8000),
      });
    } catch (err: any) {
      await this.prisma.tenantWhatsAppConfig.update({
        where: { tenantId },
        data: { isConnected: false },
      });
      throw new BadRequestException(
        `Unable to reach Meta Graph API (${baseUrl}): ${err.message}`
      );
    }

    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      await this.prisma.tenantWhatsAppConfig.update({
        where: { tenantId },
        data: { isConnected: false },
      });
      await this.redis.del(`wa:creds:${tenantId}`);
      const metaErr =
        data?.error?.message ||
        data?.message ||
        `Meta Graph API rejected credentials (HTTP ${res.status})`;
      throw new BadRequestException(metaErr);
    }

    // Automatically bind live central webhook URL via Meta override_callback_uri
    // so incoming messages always route to this multi-tenant backend even if the
    // Meta App-level callback URL still points to an older/different endpoint.
    const centralWebhookUrl = this.getCentralWebhookUrl();
    const verifyToken =
      config.webhookVerifyToken ||
      `th_verify_${crypto
        .createHash("sha256")
        .update(`${tenantId}:${process.env.ENCRYPTION_SECRET || process.env.JWT_SECRET || "saas"}`)
        .digest("hex")
        .slice(0, 24)}`;

    let webhookSynced = false;
    let webhookSyncError: string | null = null;
    const isRealMetaGraph = baseUrl.includes("graph.facebook.com");

    if (isRealMetaGraph) {
      try {
        if (config.wabaId) {
          await fetch(
            `${baseUrl}/${this.defaultApiVersion}/${encodeURIComponent(
              config.wabaId
            )}/subscribed_apps`,
            {
              method: "POST",
              headers: {
                Authorization: `Bearer ${plainToken}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                override_callback_uri: centralWebhookUrl,
                verify_token: verifyToken,
              }),
              signal: AbortSignal.timeout(8000),
            }
          ).catch(() => null);
        }

        const phoneHookRes = await fetch(
          `${baseUrl}/${this.defaultApiVersion}/${encodeURIComponent(config.phoneNumberId)}`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${plainToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              webhook_configuration: {
                override_callback_uri: centralWebhookUrl,
                verify_token: verifyToken,
              },
            }),
            signal: AbortSignal.timeout(8000),
          }
        );

        if (phoneHookRes.ok) {
          webhookSynced = true;
        } else {
          const hookErr: any = await phoneHookRes.json().catch(() => ({}));
          webhookSyncError =
            hookErr?.error?.message || `Webhook bind HTTP ${phoneHookRes.status}`;
          this.logger.warn(
            `Webhook override bind warning for tenant ${tenantId}: ${webhookSyncError}`
          );
        }
      } catch (e: any) {
        webhookSyncError = e.message;
        this.logger.warn(`Webhook override bind failed for tenant ${tenantId}: ${e.message}`);
      }
    }

    const updated = await this.prisma.tenantWhatsAppConfig.update({
      where: { tenantId },
      data: {
        isConnected: true,
        lastVerifiedAt: new Date(),
        webhookVerifyToken: verifyToken,
        displayPhoneNumber:
          data.display_phone_number || config.displayPhoneNumber || null,
        verifiedBusinessName:
          data.verified_name || config.verifiedBusinessName || null,
        qualityRating: data.quality_rating || config.qualityRating || "GREEN",
      },
    });

    await Promise.all([
      this.redis.del(`wa:creds:${tenantId}`),
      this.redis.del(`wa:route:phone:${updated.phoneNumberId}`),
    ]);

    let testMessageResult: any = null;
    if (options?.sendTestTo) {
      testMessageResult = await this.sendMessage(
        options.sendTestTo,
        `✅ WhatsApp Cloud API connected successfully for *${
          updated.verifiedBusinessName || "your workspace"
        }*!`,
        tenantId,
        baseUrl
      );
    }

    return {
      success: true,
      isConnected: true,
      displayPhoneNumber: updated.displayPhoneNumber,
      verifiedBusinessName: updated.verifiedBusinessName,
      qualityRating: updated.qualityRating,
      phoneStatus: data.status || null,
      accountMode: data.account_mode || null,
      webhookSynced,
      webhookCallbackUrl: centralWebhookUrl,
      webhookSyncError,
      lastVerifiedAt: updated.lastVerifiedAt,
      testMessageResult,
    };
  }

  async toggleAiSettings(
    tenantId: string,
    dto: {
      isAiAutoReplyEnabled?: boolean;
      aiSystemInstructions?: string;
      adminAlertPhone?: string;
    }
  ) {
    if (!tenantId) throw new BadRequestException("Tenant context required");

    const existing = await this.prisma.tenantWhatsAppConfig.findUnique({
      where: { tenantId },
    });

    if (existing) {
      await this.prisma.tenantWhatsAppConfig.update({
        where: { tenantId },
        data: {
          ...(dto.isAiAutoReplyEnabled !== undefined
            ? { isAiAutoReplyEnabled: Boolean(dto.isAiAutoReplyEnabled) }
            : {}),
          ...(dto.adminAlertPhone !== undefined
            ? { adminAlertPhone: dto.adminAlertPhone?.trim() || null }
            : {}),
        },
      });
    }

    if (dto.aiSystemInstructions !== undefined) {
      await this.prisma.tenant.update({
        where: { id: tenantId },
        data: { aiSystemInstructions: dto.aiSystemInstructions?.trim() || null },
      });
    }

    await this.redis.del(`wa:creds:${tenantId}`);
    return this.getTenantConfig(tenantId);
  }

  async disconnectTenantConfig(tenantId: string) {
    const existing = await this.prisma.tenantWhatsAppConfig.findUnique({
      where: { tenantId },
    });

    if (existing) {
      await this.prisma.tenantWhatsAppConfig.delete({ where: { tenantId } });
      await Promise.all([
        this.redis.del(`wa:creds:${tenantId}`),
        this.redis.del(`wa:route:phone:${existing.phoneNumberId}`),
      ]);
    }

    return {
      success: true,
      message: "WhatsApp Cloud API credentials disconnected from workspace.",
    };
  }

  // ==========================================================
  // 2. DYNAMIC WEBHOOK CHALLENGE & TENANT ROUTER
  // ==========================================================

  async verifyWebhookChallenge(mode: string, verifyToken: string): Promise<boolean> {
    if (mode !== "subscribe" || !verifyToken) return false;

    const globalToken =
      process.env.WHATSAPP_VERIFY_TOKEN ||
      "d1719eb054dc6b7b6ee5214e15dbeebc565a5f3861606c8f619423d0998fbdfa";

    if (verifyToken === globalToken) {
      return true;
    }

    const matchedTenantConfig = await this.prisma.tenantWhatsAppConfig.findFirst({
      where: { webhookVerifyToken: verifyToken },
      select: { id: true },
    });

    return Boolean(matchedTenantConfig);
  }

  async resolveTenantIdFromWebhook(
    phoneNumberId?: string | null,
    wabaId?: string | null
  ): Promise<string | null> {
    const cleanPhoneId = (phoneNumberId || "").trim();

    if (cleanPhoneId) {
      const cachedTenantId = await this.redis.get(`wa:route:phone:${cleanPhoneId}`);
      if (cachedTenantId) {
        return cachedTenantId === "__NONE__" ? null : cachedTenantId;
      }

      const cfg = await this.prisma.tenantWhatsAppConfig.findUnique({
        where: { phoneNumberId: cleanPhoneId },
        select: { tenantId: true },
      });

      if (cfg?.tenantId) {
        await this.redis.set(`wa:route:phone:${cleanPhoneId}`, cfg.tenantId, 300);
        return cfg.tenantId;
      }
    }

    const cleanWabaId = (wabaId || "").trim();
    if (cleanWabaId) {
      const cfgByWaba = await this.prisma.tenantWhatsAppConfig.findFirst({
        where: { wabaId: cleanWabaId },
        select: { tenantId: true },
      });
      if (cfgByWaba?.tenantId) {
        return cfgByWaba.tenantId;
      }
    }

    // Legacy fallback for default TrueHive Phone Number ID
    const envPhoneId = (process.env.WHATSAPP_PHONE_NUMBER_ID || "").trim();
    if (cleanPhoneId && envPhoneId && cleanPhoneId === envPhoneId) {
      const thTenant = await this.prisma.tenant.findFirst({
        where: { slug: "truehive" },
        select: { id: true },
      });
      if (thTenant?.id) {
        await this.redis.set(`wa:route:phone:${cleanPhoneId}`, thTenant.id, 300);
        return thTenant.id;
      }
    }

    return null;
  }

  async resolveTenantCredentials(
    explicitTenantId?: string | null,
    overrideGraphBaseUrl?: string
  ): Promise<ResolvedTenantWaCredentials> {
    const tenantId = explicitTenantId || TenantContext.getTenantId();
    const graphBaseUrl = (overrideGraphBaseUrl || this.defaultGraphBaseUrl).replace(/\/$/, "");

    if (!tenantId) {
      return {
        tenantId: null,
        tenantSlug: "truehive",
        tenantName: "TrueHive Wellness",
        phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID || "",
        accessToken: process.env.WHATSAPP_ACCESS_TOKEN || "",
        adminAlertPhone: process.env.WHATSAPP_ADMIN_PHONE || "0765731249",
        isAiAutoReplyEnabled: true,
        isConfigured: Boolean(
          process.env.WHATSAPP_PHONE_NUMBER_ID && process.env.WHATSAPP_ACCESS_TOKEN
        ),
        graphBaseUrl,
      };
    }

    const cacheKey = `wa:creds:${tenantId}`;
    const cachedJson = await this.redis.get(cacheKey);
    if (cachedJson) {
      try {
        const parsed = JSON.parse(cachedJson);
        return { ...parsed, graphBaseUrl };
      } catch {}
    }

    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      include: { whatsappConfig: true },
    });

    if (tenant?.whatsappConfig?.phoneNumberId && tenant.whatsappConfig.encryptedAccessToken) {
      let decrypted = "";
      try {
        decrypted = decryptSecret(tenant.whatsappConfig.encryptedAccessToken);
      } catch (e: any) {
        this.logger.error(`Failed to decrypt WhatsApp token for tenant ${tenantId}: ${e.message}`);
      }

      const resolved: ResolvedTenantWaCredentials = {
        tenantId,
        tenantSlug: tenant.slug,
        tenantName: tenant.name,
        phoneNumberId: tenant.whatsappConfig.phoneNumberId,
        accessToken: decrypted,
        adminAlertPhone:
          tenant.whatsappConfig.adminAlertPhone || tenant.phone || "",
        isAiAutoReplyEnabled: tenant.whatsappConfig.isAiAutoReplyEnabled,
        isConfigured: Boolean(decrypted && tenant.whatsappConfig.phoneNumberId),
        graphBaseUrl,
      };

      await this.redis.set(cacheKey, JSON.stringify(resolved), 120);
      return resolved;
    }

    // Fallback to env credentials ONLY for the seeded "truehive" workspace
    const isTrueHive = tenant?.slug === "truehive";
    const fallback: ResolvedTenantWaCredentials = {
      tenantId,
      tenantSlug: tenant?.slug || "",
      tenantName: tenant?.name || "Workspace",
      phoneNumberId: isTrueHive ? process.env.WHATSAPP_PHONE_NUMBER_ID || "" : "",
      accessToken: isTrueHive ? process.env.WHATSAPP_ACCESS_TOKEN || "" : "",
      adminAlertPhone:
        tenant?.phone || (isTrueHive ? process.env.WHATSAPP_ADMIN_PHONE || "0765731249" : ""),
      isAiAutoReplyEnabled: true,
      isConfigured: Boolean(
        isTrueHive &&
          process.env.WHATSAPP_PHONE_NUMBER_ID &&
          process.env.WHATSAPP_ACCESS_TOKEN
      ),
      graphBaseUrl,
    };

    await this.redis.set(cacheKey, JSON.stringify(fallback), 60);
    return fallback;
  }

  // ==========================================================
  // 3. TENANT-SCOPED OUTBOUND WHATSAPP MESSAGING
  // ==========================================================

  private splitIntoCleanBubbles(rawText: string): string[] {
    if (!rawText) return [];

    let normalized = rawText
      .replace(/\r\n/g, "\n")
      .replace(/([^\n])\s*•\s+/g, "$1\n• ")
      .trim();

    if (/---+\s*BUBBLE\s*---+/i.test(normalized)) {
      const explicitChunks = normalized
        .split(/---+\s*BUBBLE\s*---+/i)
        .map((c) => c.trim())
        .filter(Boolean);
      if (explicitChunks.length > 1) {
        if (explicitChunks.length > 4) {
          return [...explicitChunks.slice(0, 3), explicitChunks.slice(3).join("\n\n")];
        }
        return explicitChunks;
      }
      normalized = explicitChunks[0] || "";
    }

    if (normalized.includes("━━━━━━")) {
      return [normalized];
    }

    const lines = normalized.split("\n");
    if (normalized.length <= 560 && lines.length <= 10) {
      return [normalized];
    }

    const paragraphs = normalized
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(Boolean);

    if (paragraphs.length >= 2) {
      const bubbles: string[] = [];
      let current = "";
      for (const para of paragraphs) {
        if (!current) {
          current = para;
        } else if (
          current.length + para.length + 2 <= 580 &&
          current.split("\n").length + para.split("\n").length <= 10
        ) {
          current = `${current}\n\n${para}`;
        } else {
          bubbles.push(current);
          current = para;
        }
      }
      if (current) bubbles.push(current);

      if (bubbles.length > 3) {
        return [bubbles[0], bubbles[1], bubbles.slice(2).join("\n\n")];
      }
      return bubbles;
    }

    const chunkSize = Math.ceil(lines.length / (lines.length > 16 ? 3 : 2));
    const lineBubbles: string[] = [];
    for (let i = 0; i < lines.length; i += chunkSize) {
      const slice = lines.slice(i, i + chunkSize).join("\n").trim();
      if (slice) lineBubbles.push(slice);
    }
    if (lineBubbles.length > 3) {
      return [lineBubbles[0], lineBubbles[1], lineBubbles.slice(2).join("\n")];
    }
    return lineBubbles;
  }

  private normalizeWhatsAppImageUrl(rawUrl: string): string {
    if (!rawUrl) return "";
    let clean = rawUrl.trim();
    if (clean.includes("res.cloudinary.com") && clean.includes("/upload/")) {
      clean = clean.replace(/\.webp(\?.*)?$/i, ".jpg$1");
      if (!/\/upload\/[^/]*f_jpg/i.test(clean)) {
        clean = clean.replace("/upload/", "/upload/f_jpg,q_auto:good/");
      }
    } else {
      clean = clean.replace(/\.webp$/i, ".jpg");
    }
    return clean;
  }

  async sendImageMessage(
    toPhone: string,
    imageUrl: string,
    caption?: string,
    explicitTenantId?: string | null,
    overrideGraphBaseUrl?: string
  ): Promise<{ success: boolean; waMessageId: string }> {
    const creds = await this.resolveTenantCredentials(
      explicitTenantId,
      overrideGraphBaseUrl
    );
    if (!creds.isConfigured) {
      return {
        success: false,
        waMessageId: `sim-img-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      };
    }

    const cleanPhone = this.normalizePhone(toPhone);
    const safeImageUrl = this.normalizeWhatsAppImageUrl(imageUrl);
    const url = `${creds.graphBaseUrl}/${this.defaultApiVersion}/${creds.phoneNumberId}/messages`;

    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${creds.accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to: cleanPhone,
          type: "image",
          image: {
            link: safeImageUrl,
            ...(caption ? { caption: caption.slice(0, 1000) } : {}),
          },
        }),
        signal: AbortSignal.timeout(10000),
      });

      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        this.logger.error(
          `Meta Image Send Error (${res.status}) [Tenant ${creds.tenantId}]: ${JSON.stringify(data)}`
        );
        return {
          success: false,
          waMessageId: `mock-img-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        };
      }

      const waMessageId =
        data.messages?.[0]?.id ||
        `wamid.img.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
      return { success: true, waMessageId };
    } catch (err: any) {
      this.logger.error(`Failed to send WhatsApp image message: ${err.message}`);
      return {
        success: false,
        waMessageId: `mock-img-err-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      };
    }
  }

  async sendDocumentMessage(
    toPhone: string,
    documentUrl: string,
    filename?: string,
    caption?: string,
    explicitTenantId?: string | null,
    overrideGraphBaseUrl?: string
  ): Promise<{ success: boolean; waMessageId: string }> {
    const creds = await this.resolveTenantCredentials(
      explicitTenantId,
      overrideGraphBaseUrl
    );
    if (!creds.isConfigured) {
      return {
        success: false,
        waMessageId: `sim-doc-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      };
    }

    const cleanPhone = this.normalizePhone(toPhone);
    const url = `${creds.graphBaseUrl}/${this.defaultApiVersion}/${creds.phoneNumberId}/messages`;

    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${creds.accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to: cleanPhone,
          type: "document",
          document: {
            link: documentUrl,
            ...(filename ? { filename } : {}),
            ...(caption ? { caption: caption.slice(0, 1000) } : {}),
          },
        }),
        signal: AbortSignal.timeout(10000),
      });

      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        this.logger.error(
          `Meta Document Send Error (${res.status}) [Tenant ${creds.tenantId}]: ${JSON.stringify(data)}`
        );
        return {
          success: false,
          waMessageId: `mock-doc-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        };
      }

      const waMessageId =
        data.messages?.[0]?.id ||
        `wamid.doc.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
      return { success: true, waMessageId };
    } catch (err: any) {
      this.logger.error(`Failed to send WhatsApp document message: ${err.message}`);
      return {
        success: false,
        waMessageId: `mock-doc-err-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      };
    }
  }

  async sendVideoMessage(
    toPhone: string,
    videoUrl: string,
    caption?: string,
    explicitTenantId?: string | null,
    overrideGraphBaseUrl?: string
  ): Promise<{ success: boolean; waMessageId: string }> {
    const creds = await this.resolveTenantCredentials(
      explicitTenantId,
      overrideGraphBaseUrl
    );
    if (!creds.isConfigured) {
      return {
        success: false,
        waMessageId: `sim-vid-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      };
    }

    const cleanPhone = this.normalizePhone(toPhone);
    const url = `${creds.graphBaseUrl}/${this.defaultApiVersion}/${creds.phoneNumberId}/messages`;

    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${creds.accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to: cleanPhone,
          type: "video",
          video: {
            link: videoUrl,
            ...(caption ? { caption: caption.slice(0, 1000) } : {}),
          },
        }),
        signal: AbortSignal.timeout(20000),
      });

      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        this.logger.error(
          `Meta Video Send Error (${res.status}) [Tenant ${creds.tenantId}]: ${JSON.stringify(data)}`
        );
        return {
          success: false,
          waMessageId: `mock-vid-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        };
      }

      const waMessageId =
        data.messages?.[0]?.id ||
        `wamid.vid.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
      return { success: true, waMessageId };
    } catch (err: any) {
      this.logger.error(`Failed to send WhatsApp video message: ${err.message}`);
      return {
        success: false,
        waMessageId: `mock-vid-err-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      };
    }
  }

  async sendAudioMessage(
    toPhone: string,
    audioUrl: string,
    explicitTenantId?: string | null,
    overrideGraphBaseUrl?: string
  ): Promise<{ success: boolean; waMessageId: string }> {
    const creds = await this.resolveTenantCredentials(
      explicitTenantId,
      overrideGraphBaseUrl
    );
    if (!creds.isConfigured) {
      return {
        success: false,
        waMessageId: `sim-aud-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      };
    }

    const cleanPhone = this.normalizePhone(toPhone);
    const url = `${creds.graphBaseUrl}/${this.defaultApiVersion}/${creds.phoneNumberId}/messages`;

    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${creds.accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to: cleanPhone,
          type: "audio",
          audio: {
            link: audioUrl,
          },
        }),
        signal: AbortSignal.timeout(15000),
      });

      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        this.logger.error(
          `Meta Audio Send Error (${res.status}) [Tenant ${creds.tenantId}]: ${JSON.stringify(data)}`
        );
        return {
          success: false,
          waMessageId: `mock-aud-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        };
      }

      const waMessageId =
        data.messages?.[0]?.id ||
        `wamid.aud.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
      return { success: true, waMessageId };
    } catch (err: any) {
      this.logger.error(`Failed to send WhatsApp audio message: ${err.message}`);
      return {
        success: false,
        waMessageId: `mock-aud-err-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      };
    }
  }

  /**
   * Process real-time Meta WhatsApp Cloud API delivery & read (seen / blue tick) status webhooks.
   * Monotonically progresses: FAILED < SENT < DELIVERED < READ and broadcasts live updates via Socket.IO.
   */
  async processStatusUpdates(
    statuses: Array<{ id?: string; status?: string; recipient_id?: string }>,
    phoneNumberId?: string | null,
    wabaId?: string | null
  ): Promise<{ updated: number }> {
    if (!Array.isArray(statuses) || statuses.length === 0) {
      return { updated: 0 };
    }

    const resolvedTenantId =
      TenantContext.getTenantId() ||
      (await this.resolveTenantIdFromWebhook(phoneNumberId, wabaId));

    const rank: Record<string, number> = {
      FAILED: 0,
      SENT: 1,
      DELIVERED: 2,
      READ: 3,
    };

    const normalizeStatus = (raw?: string): "SENT" | "DELIVERED" | "READ" | "FAILED" | null => {
      const s = String(raw || "").toLowerCase().trim();
      if (s === "read") return "READ";
      if (s === "delivered") return "DELIVERED";
      if (s === "sent") return "SENT";
      if (s === "failed") return "FAILED";
      return null;
    };

    let updated = 0;

    const runUpdates = async () => {
      for (const st of statuses) {
        const waMessageId = st?.id ? String(st.id).trim() : "";
        const nextStatus = normalizeStatus(st?.status);
        if (!waMessageId || !nextStatus) continue;

        try {
          const existing = await this.prisma.chatMessage.findUnique({
            where: { waMessageId },
            select: {
              id: true,
              chatRoomId: true,
              deliveryStatus: true,
              chatRoom: { select: { tenantId: true } },
            },
          });
          if (!existing) continue;

          const currentRank = rank[existing.deliveryStatus || "SENT"] ?? 1;
          const nextRank = rank[nextStatus] ?? 1;

          // Never downgrade READ -> DELIVERED or DELIVERED -> SENT on out-of-order Meta webhooks
          if (nextStatus !== "FAILED" && nextRank <= currentRank) {
            continue;
          }

          await this.prisma.chatMessage.update({
            where: { id: existing.id },
            data: { deliveryStatus: nextStatus },
          });
          updated += 1;

          const targetTenantId = existing.chatRoom?.tenantId || resolvedTenantId || undefined;
          await this.realtime
            .broadcastChat(
              "message-status",
              {
                chatRoomId: existing.chatRoomId,
                messageId: existing.id,
                waMessageId,
                status: nextStatus,
              },
              targetTenantId
            )
            .catch(() => {});
        } catch (err: any) {
          this.logger.warn(
            `Failed to apply WhatsApp status (${nextStatus}) for ${waMessageId}: ${err.message}`
          );
        }
      }
    };

    if (resolvedTenantId) {
      await TenantContext.run({ tenantId: resolvedTenantId }, runUpdates);
    } else {
      await runUpdates();
    }

    return { updated };
  }

  async sendMessage(
    toPhone: string,
    text: string,
    explicitTenantId?: string | null,
    overrideGraphBaseUrl?: string
  ): Promise<{ success: boolean; waMessageId: string }> {
    const creds = await this.resolveTenantCredentials(
      explicitTenantId,
      overrideGraphBaseUrl
    );
    if (!creds.isConfigured) {
      return {
        success: false,
        waMessageId: `sim-msg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      };
    }

    const cleanPhone = this.normalizePhone(toPhone);
    const url = `${creds.graphBaseUrl}/${this.defaultApiVersion}/${creds.phoneNumberId}/messages`;

    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${creds.accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to: cleanPhone,
          type: "text",
          text: { body: text },
        }),
        signal: AbortSignal.timeout(8000),
      });

      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        this.logger.error(
          `Meta Send Error (${res.status}) [Tenant ${creds.tenantId}]: ${JSON.stringify(data)}`
        );
        return {
          success: false,
          waMessageId: `mock-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        };
      }

      const waMessageId =
        data.messages?.[0]?.id ||
        `wamid.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
      return { success: true, waMessageId };
    } catch (err: any) {
      this.logger.error(`Failed to send WhatsApp message: ${err.message}`);
      return {
        success: false,
        waMessageId: `mock-err-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      };
    }
  }

  async sendAdminAlert(
    detailedText: string,
    summaryCustomer = "Customer",
    summaryAction = "New Order / Bank Transfer",
    explicitTenantId?: string | null,
    overrideGraphBaseUrl?: string
  ): Promise<void> {
    const creds = await this.resolveTenantCredentials(
      explicitTenantId,
      overrideGraphBaseUrl
    );
    if (!creds.isConfigured || !creds.adminAlertPhone) return;

    const adminPhone = this.normalizePhone(creds.adminAlertPhone);
    if (!adminPhone) return;

    const url = `${creds.graphBaseUrl}/${this.defaultApiVersion}/${creds.phoneNumberId}/messages`;

    let hasActive24hWindow = false;
    try {
      const adminRoom = await this.prisma.chatRoom.findFirst({
        where: { whatsappPhone: adminPhone },
      });
      if (adminRoom) {
        const lastInbound = await this.prisma.chatMessage.findFirst({
          where: { chatRoomId: adminRoom.id, direction: "INBOUND" },
          orderBy: { createdAt: "desc" },
        });
        if (
          lastInbound &&
          Date.now() - new Date(lastInbound.createdAt).getTime() < 23.5 * 3600 * 1000
        ) {
          hasActive24hWindow = true;
        }
      }
    } catch {}

    await this.sendMessage(
      adminPhone,
      detailedText,
      creds.tenantId,
      overrideGraphBaseUrl
    );

    if (!hasActive24hWindow && creds.tenantSlug === "truehive") {
      try {
        const tplRes = await fetch(url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${creds.accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            messaging_product: "whatsapp",
            to: adminPhone,
            type: "template",
            template: {
              name: "truehive_admin_order_alert",
              language: { code: "en_US" },
              components: [
                {
                  type: "body",
                  parameters: [
                    { type: "text", text: summaryCustomer.slice(0, 60) },
                    { type: "text", text: summaryAction.slice(0, 120) },
                  ],
                },
              ],
            },
          }),
          signal: AbortSignal.timeout(6000),
        });

        if (!tplRes.ok) {
          await fetch(url, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${creds.accessToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              messaging_product: "whatsapp",
              to: adminPhone,
              type: "template",
              template: {
                name: "hello_world",
                language: { code: "en_US" },
              },
            }),
            signal: AbortSignal.timeout(6000),
          });
        }
      } catch (e: any) {
        this.logger.warn(`Admin template fallback error: ${e.message}`);
      }
    }
  }

  async markAsRead(
    waMessageId: string,
    showTyping = true,
    explicitTenantId?: string | null,
    overrideGraphBaseUrl?: string
  ): Promise<boolean> {
    if (
      !waMessageId ||
      waMessageId.startsWith("mock-") ||
      waMessageId.startsWith("wamid.sim-") ||
      waMessageId.startsWith("sim-")
    ) {
      return false;
    }

    const creds = await this.resolveTenantCredentials(
      explicitTenantId,
      overrideGraphBaseUrl
    );
    if (!creds.isConfigured) return false;

    const url = `${creds.graphBaseUrl}/${this.defaultApiVersion}/${creds.phoneNumberId}/messages`;

    try {
      const payload: Record<string, any> = {
        messaging_product: "whatsapp",
        status: "read",
        message_id: waMessageId,
      };
      if (showTyping) {
        payload.typing_indicator = { type: "text" };
      }

      const res = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${creds.accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(5000),
      });

      if (!res.ok && showTyping) {
        const fallbackRes = await fetch(url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${creds.accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            messaging_product: "whatsapp",
            status: "read",
            message_id: waMessageId,
          }),
          signal: AbortSignal.timeout(5000),
        });
        return fallbackRes.ok;
      }

      return res.ok;
    } catch {
      return false;
    }
  }

  private async fetchWhatsAppMediaBinary(
    mediaId: string,
    explicitTenantId?: string | null,
    overrideGraphBaseUrl?: string
  ): Promise<{ base64: string; mimeType: string; dataUrl: string } | null> {
    if (!mediaId) return null;
    const creds = await this.resolveTenantCredentials(
      explicitTenantId,
      overrideGraphBaseUrl
    );
    if (!creds.isConfigured) return null;

    try {
      const metaRes = await fetch(
        `${creds.graphBaseUrl}/${this.defaultApiVersion}/${mediaId}`,
        {
          headers: { Authorization: `Bearer ${creds.accessToken}` },
          signal: AbortSignal.timeout(8000),
        }
      );
      if (!metaRes.ok) return null;
      const metaData: any = await metaRes.json();
      const mediaUrl = metaData?.url;
      const mimeType = metaData?.mime_type || "application/octet-stream";
      if (!mediaUrl) return null;

      const binRes = await fetch(mediaUrl, {
        headers: { Authorization: `Bearer ${creds.accessToken}` },
        signal: AbortSignal.timeout(12000),
      });
      if (!binRes.ok) return null;
      const arrayBuf = await binRes.arrayBuffer();
      if (arrayBuf.byteLength > 10 * 1024 * 1024) return null;
      const base64 = Buffer.from(arrayBuf).toString("base64");
      return {
        base64,
        mimeType,
        dataUrl: `data:${mimeType};base64,${base64}`,
      };
    } catch (e: any) {
      this.logger.warn(`Failed to download WhatsApp media ${mediaId}: ${e.message}`);
      return null;
    }
  }

  // ==========================================================
  // 4. MULTI-TENANT INBOUND MESSAGE ORCHESTRATOR
  // ==========================================================

  async processInboundMessage(params: {
    tenantId?: string | null;
    phoneNumberId?: string | null;
    wabaId?: string | null;
    customerPhone: string;
    customerName: string;
    messageText: string;
    waMessageId: string;
    messageType?: "TEXT" | "AUDIO" | "IMAGE" | "DOCUMENT" | "VIDEO";
    mediaId?: string;
    imageBase64?: string;
    imageMimeType?: string;
    documentFilename?: string;
    referral?: InboundReferralContext;
    replyToWaMessageId?: string;
    referredProductRetailerId?: string;
    rawWebhookKeys?: string[];
    graphBaseUrl?: string;
  }) {
    const resolvedTenantId =
      params.tenantId ||
      TenantContext.getTenantId() ||
      (await this.resolveTenantIdFromWebhook(params.phoneNumberId, params.wabaId));

    if (!resolvedTenantId) {
      this.logger.warn(
        `Unmapped inbound WhatsApp webhook ignored (phoneNumberId=${params.phoneNumberId || "N/A"})`
      );
      return {
        success: false,
        status: "unmapped_phone_number_id",
        phoneNumberId: params.phoneNumberId || null,
      };
    }

    return TenantContext.run({ tenantId: resolvedTenantId }, async () => {
      const {
        customerPhone,
        customerName,
        messageText,
        waMessageId,
        messageType = "TEXT",
        mediaId = "",
        imageBase64: directImageBase64,
        imageMimeType: directImageMimeType,
        documentFilename,
        referral,
        replyToWaMessageId,
        referredProductRetailerId,
        rawWebhookKeys,
        graphBaseUrl,
      } = params;

      // Update webhook heartbeat asynchronously
      this.prisma.tenantWhatsAppConfig
        .updateMany({
          where: { tenantId: resolvedTenantId },
          data: { lastWebhookAt: new Date() },
        })
        .catch(() => {});

      // 1. Fire Read Receipt + Typing Indicator immediately
      this.markAsRead(waMessageId, true, resolvedTenantId, graphBaseUrl).catch(
        () => {}
      );

      // 2. Tenant-safe Idempotency Check
      const isFirstTime = await this.redis.markWebhookProcessed(
        `${resolvedTenantId}:${waMessageId}`
      );
      if (!isFirstTime) {
        return { status: "duplicate_ignored", tenantId: resolvedTenantId };
      }

      const [tenant, creds, quotedMsg] = await Promise.all([
        this.prisma.tenant.findUnique({ where: { id: resolvedTenantId } }),
        this.resolveTenantCredentials(resolvedTenantId, graphBaseUrl),
        replyToWaMessageId
          ? this.prisma.chatMessage
              .findFirst({
                where: { waMessageId: replyToWaMessageId },
                select: { content: true },
              })
              .catch(() => null)
          : Promise.resolve(null),
      ]);

      const formatSocialBanner = (ref?: InboundReferralContext): string => {
        if (!ref || (!ref.headline && !ref.body && !ref.sourceUrl)) return "";
        const plat = ref.platform || "FACEBOOK";
        const refHeadline = (ref.headline || "").trim();
        const refBody = (ref.body || "")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 320);
        const refSummary =
          [refHeadline, refBody].filter(Boolean).join(" — ") ||
          ref.sourceUrl ||
          "Social Post";
        if (plat === "INSTAGRAM") return `📸 [INSTAGRAM POST: ${refSummary}]`;
        if (plat === "TIKTOK") return `🎵 [TIKTOK POST: ${refSummary}]`;
        return `📣 [FACEBOOK POST: ${refSummary}]`;
      };

      // Build optional Facebook / Instagram / TikTok Post referral header for CRM history & staff context
      let referralBanner = formatSocialBanner(referral);

      const rawCustomerText = (messageText || "").trim();
      let combinedText = referralBanner
        ? `${referralBanner}\n${rawCustomerText || "(Replied via Social Media Post)"}`
        : rawCustomerText || `[${messageType} Received]`;

      // 3. Persist Customer & ChatRoom scoped to Tenant
      let customer = await this.prisma.customer.findFirst({
        where: { phone: customerPhone },
      });
      if (!customer) {
        customer = await this.prisma.customer.create({
          data: {
            tenantId: resolvedTenantId,
            name: customerName,
            phone: customerPhone,
            whatsappId: customerPhone,
          },
        });
      }

      let chatRoom = await this.prisma.chatRoom.findFirst({
        where: { whatsappPhone: customerPhone },
      });
      const isNewChat = !chatRoom;
      const incomingNow = new Date();
      if (!chatRoom) {
        chatRoom = await this.prisma.chatRoom.create({
          data: {
            tenantId: resolvedTenantId,
            customerId: customer.id,
            whatsappPhone: customerPhone,
            customerName,
            isAiActive: true,
            handoverStatus: "AI_ACTIVE",
            unreadCount: 1,
            lastMessageText: combinedText,
            lastMessageAt: incomingNow,
          },
        });
      } else {
        chatRoom = await this.prisma.chatRoom.update({
          where: { id: chatRoom.id },
          data: {
            customerName,
            unreadCount: { increment: 1 },
            lastMessageText: combinedText,
            lastMessageAt: incomingNow,
          },
        });
      }

      // Immediately notify CRM clients of the new/updated customer chat BEFORE media/AI latency
      // so brand-new customers appear at the top of the chat list in real time without page refresh!
      this.realtime
        .broadcastChat(
          "message-received",
          {
            chatRoomId: chatRoom.id,
            phone: customerPhone,
            customerName,
            message: combinedText,
            waMessageId,
            messageType,
            direction: "INBOUND",
            isAiActive: chatRoom.isAiActive,
            handoverStatus: chatRoom.handoverStatus,
            unreadCount: chatRoom.unreadCount,
            createdAtIso: incomingNow.toISOString(),
            isNewChat,
            isPreview: true,
          },
          resolvedTenantId
        )
        .catch(() => {});

      // 4. Download media (Audio, Image, or Document) BEFORE checking tenantPaused/handover
      // so staff in Human Handover mode can ALSO view customer images, slips, and voice notes!
      let audioBinary: { base64: string; mimeType: string; dataUrl: string } | null = null;
      let audioCloudUploadPromise: Promise<{ url: string; publicId: string } | null> =
        Promise.resolve(null);

      let visualBinary: { base64: string; mimeType: string; dataUrl: string } | null = null;
      let visualCloudUploadPromise: Promise<{ url: string; publicId: string } | null> =
        Promise.resolve(null);

      if (messageType === "AUDIO" && mediaId) {
        audioBinary = await this.fetchWhatsAppMediaBinary(
          mediaId,
          resolvedTenantId,
          graphBaseUrl
        );
        if (audioBinary?.base64) {
          audioCloudUploadPromise = this.storage
            .uploadAudio(audioBinary.base64, audioBinary.mimeType, "voice-notes")
            .catch(() => null);
        }
      } else if (
        messageType === "IMAGE" ||
        messageType === "DOCUMENT" ||
        messageType === "VIDEO"
      ) {
        if (directImageBase64) {
          const cleanBase64 = directImageBase64.replace(
            /^data:[a-z0-9/+.-]+;base64,/i,
            ""
          );
          const mime =
            directImageMimeType ||
            (messageType === "DOCUMENT"
              ? "application/pdf"
              : messageType === "VIDEO"
              ? "video/mp4"
              : "image/jpeg");
          visualBinary = {
            base64: cleanBase64,
            mimeType: mime,
            dataUrl: `data:${mime};base64,${cleanBase64}`,
          };
        } else if (mediaId) {
          visualBinary = await this.fetchWhatsAppMediaBinary(
            mediaId,
            resolvedTenantId,
            graphBaseUrl
          );
        }

        if (visualBinary?.dataUrl && visualBinary.mimeType.startsWith("image/")) {
          visualCloudUploadPromise = this.storage
            .uploadFile(visualBinary.dataUrl, "whatsapp-inbound")
            .then((u) => ({ url: u.url, publicId: u.publicId }))
            .catch(() => null);
        }
      }

      const tenantPaused =
        !tenant ||
        tenant.status === TenantStatus.SUSPENDED ||
        tenant.status === TenantStatus.INACTIVE ||
        !creds.isAiAutoReplyEnabled;

      if (!chatRoom.isAiActive || tenantPaused) {
        let pausedMediaUrl: string | undefined;
        if (messageType === "AUDIO") {
          const uploaded = await audioCloudUploadPromise;
          const playableUrl = uploaded?.url || audioBinary?.dataUrl;
          pausedMediaUrl = uploaded?.url || undefined;
          const label = "🎤 [Voice Message Received]";
          combinedText = playableUrl
            ? `📎 [AUDIO: Voice_Message.${uploaded?.url ? "mp3" : "ogg"}]\n${playableUrl}\n${label}`
            : label;
        } else if (
          messageType === "IMAGE" ||
          messageType === "DOCUMENT" ||
          messageType === "VIDEO"
        ) {
          const uploadedImg = await visualCloudUploadPromise;
          const displayUrl = uploadedImg?.url || visualBinary?.dataUrl;
          pausedMediaUrl = uploadedImg?.url || undefined;
          const attachTag =
            messageType === "DOCUMENT"
              ? `📎 [PDF: ${documentFilename || "Document_Attachment.pdf"}]`
              : messageType === "VIDEO"
              ? `📎 [VIDEO: Customer_Video_Attachment.mp4]`
              : `📎 [IMAGE: Customer_Image_Attachment.jpg]`;
          const captionLine = rawCustomerText || "Attachment Received (Staff Mode)";
          combinedText =
            displayUrl && messageType !== "VIDEO"
              ? `${attachTag}\n${displayUrl}\n${captionLine}`
              : `${attachTag}\n${captionLine}`;
        }

        const savedPausedMsg = await this.prisma.chatMessage.create({
          data: {
            chatRoomId: chatRoom.id,
            waMessageId,
            direction: "INBOUND",
            senderType: "CUSTOMER",
            messageType,
            content: combinedText,
            mediaUrl: pausedMediaUrl,
          },
        });

        await this.realtime
          .broadcastChat(
            "message-received",
            {
              chatRoomId: chatRoom.id,
              messageId: savedPausedMsg.id,
              waMessageId,
              phone: customerPhone,
              customerName,
              message: combinedText,
              mediaUrl: pausedMediaUrl,
              messageType,
              direction: "INBOUND",
              isAiActive: chatRoom.isAiActive,
              handoverStatus: chatRoom.handoverStatus,
              unreadCount: chatRoom.unreadCount,
              createdAtIso: savedPausedMsg.createdAt.toISOString(),
              isNewChat,
              aiBlockedReason: !chatRoom.isAiActive
                ? "HUMAN_HANDOVER"
                : "AI_DISABLED_BY_TENANT",
            },
            resolvedTenantId
          )
          .catch(() => {});

        return {
          success: true,
          tenantId: resolvedTenantId,
          aiPaused: true,
          reason: !chatRoom.isAiActive ? "HUMAN_HANDOVER" : "AI_DISABLED_BY_TENANT",
        };
      }

      this.realtime
        .broadcastChat(
          "ai-typing",
          { chatRoomId: chatRoom.id, phone: customerPhone, isTyping: true },
          resolvedTenantId
        )
        .catch(() => {});

      const [aiResult, uploadedAudio, uploadedVisual] = await Promise.all([
        this.aiAgent.runAgenticLoop({
          tenantId: resolvedTenantId,
          customerPhone,
          customerName,
          incomingMessage: rawCustomerText,
          messageType,
          audioBase64: audioBinary?.base64,
          audioMimeType: audioBinary?.mimeType,
          imageBase64: visualBinary?.base64,
          imageMimeType: visualBinary?.mimeType || directImageMimeType,
          documentFilename,
          referralContext: referral,
          quotedMessageContent: quotedMsg?.content,
          referredProductRetailerId,
          rawWebhookKeys,
        }),
        audioCloudUploadPromise,
        visualCloudUploadPromise,
      ]);

      // If AI unfurled a shared Facebook / Instagram / TikTok URL from the text body, persist that banner too!
      if (!referralBanner && aiResult.resolvedReferral) {
        referralBanner = formatSocialBanner(aiResult.resolvedReferral);
        if (referralBanner && messageType === "TEXT") {
          combinedText = `${referralBanner}\n${rawCustomerText || "(Replied via Social Media Post)"}`;
        }
      }

      let inboundMediaUrl: string | undefined;
      if (messageType === "AUDIO") {
        const transcriptLabel = aiResult.voiceTranscript
          ? `🎤 "${aiResult.voiceTranscript}"`
          : "🎤 [Voice Message Received]";
        const playableUrl = uploadedAudio?.url || audioBinary?.dataUrl;
        inboundMediaUrl = uploadedAudio?.url || undefined;
        combinedText = playableUrl
          ? `📎 [AUDIO: Voice_Message.${uploadedAudio?.url ? "mp3" : "ogg"}]\n${playableUrl}\n${transcriptLabel}`
          : transcriptLabel;
      } else if (
        messageType === "IMAGE" ||
        messageType === "DOCUMENT" ||
        messageType === "VIDEO"
      ) {
        const displayUrl =
          messageType === "VIDEO"
            ? uploadedVisual?.url || ""
            : uploadedVisual?.url || visualBinary?.dataUrl;
        inboundMediaUrl = uploadedVisual?.url || undefined;

        let attachTag =
          messageType === "DOCUMENT"
            ? `📎 [PDF: ${documentFilename || "Customer_Document.pdf"}]`
            : messageType === "VIDEO"
            ? `📎 [VIDEO: Customer_Product_Video.mp4]`
            : `📎 [IMAGE: Customer_Image.jpg]`;
        let fallbackCaption =
          rawCustomerText ||
          (messageType === "VIDEO" ? "Video Attachment" : "Image Attachment");

        if (aiResult.mediaClassification === "BANK_SLIP") {
          attachTag =
            messageType === "DOCUMENT"
              ? `📎 [PDF: ${documentFilename || "Bank_Payment_Slip.pdf"}]`
              : `📎 [IMAGE: Bank_Payment_Slip.jpg]`;
          fallbackCaption =
            rawCustomerText || "Bank Transfer Slip (Awaiting Staff Review & Verification)";
        } else if (aiResult.mediaClassification === "PRODUCT_IMAGE") {
          const prodTag = aiResult.matchedProductName
            ? `Product_Inquiry_${aiResult.matchedProductName.replace(/[\[\]\n]/g, "")}`
            : "Product_Inquiry";
          attachTag =
            messageType === "VIDEO"
              ? `📎 [VIDEO: ${prodTag}.mp4]`
              : `📎 [IMAGE: ${prodTag}.jpg]`;
          fallbackCaption =
            rawCustomerText ||
            (aiResult.matchedProductName
              ? `Product Inquiry: ${aiResult.matchedProductName}`
              : "Product Inquiry");
        }

        const mediaBlock = displayUrl
          ? `${attachTag}\n${displayUrl}\n${fallbackCaption}`
          : `${attachTag}\n${fallbackCaption}`;
        combinedText = referralBanner ? `${referralBanner}\n${mediaBlock}` : mediaBlock;
      }

      const savedInboundMsg = await this.prisma.chatMessage.create({
        data: {
          chatRoomId: chatRoom.id,
          waMessageId,
          direction: "INBOUND",
          senderType: "CUSTOMER",
          messageType:
            messageType === "DOCUMENT" || messageType === "VIDEO"
              ? "IMAGE"
              : messageType,
          content: combinedText,
          mediaUrl: inboundMediaUrl,
        },
      });

      this.realtime
        .broadcastChat(
          "message-received",
          {
            chatRoomId: chatRoom.id,
            messageId: savedInboundMsg.id,
            waMessageId,
            phone: customerPhone,
            customerName,
            message: combinedText,
            mediaUrl: inboundMediaUrl,
            messageType: savedInboundMsg.messageType,
            direction: "INBOUND",
            isAiActive: chatRoom.isAiActive,
            handoverStatus: chatRoom.handoverStatus,
            unreadCount: chatRoom.unreadCount,
            createdAtIso: savedInboundMsg.createdAt.toISOString(),
            isNewChat,
          },
          resolvedTenantId
        )
        .catch(() => {});

      const sanitizedReply =
        this.aiAgent.sanitizePoliteReplyText(aiResult.replyText) || aiResult.replyText;
      const replyBubbles = this.splitIntoCleanBubbles(sanitizedReply);
      const sentBubbles: Array<{
        text: string;
        crmContent: string;
        msgType: "TEXT" | "IMAGE";
        mediaUrl?: string;
        waMessageId: string;
        success: boolean;
      }> = [];

      const delayMs = (ms: number) =>
        new Promise<void>((resolve) => setTimeout(resolve, ms));

      for (let i = 0; i < replyBubbles.length; i++) {
        const bubbleText = replyBubbles[i];

        if (i > 0 && sentBubbles.length > 0) {
          const prevWasImage = sentBubbles[sentBubbles.length - 1]?.msgType === "IMAGE";
          await delayMs(prevWasImage ? 650 : 350);
        }

        if (i === 0 && aiResult.productMediaCard?.imageUrl) {
          const imgUrl = aiResult.productMediaCard.imageUrl;
          const fitsInImageCaption = bubbleText.length <= 980;
          const captionToSend = fitsInImageCaption
            ? bubbleText
            : aiResult.productMediaCard.caption || aiResult.productMediaCard.name;
          const imgRes = await this.sendImageMessage(
            customerPhone,
            imgUrl,
            captionToSend,
            resolvedTenantId,
            graphBaseUrl
          );
          if (imgRes.success) {
            const crmImgContent = `📎 [IMAGE: ${aiResult.productMediaCard.name}]\n${imgUrl}\n${captionToSend}`;
            sentBubbles.push({
              text: captionToSend,
              crmContent: crmImgContent,
              msgType: "IMAGE",
              mediaUrl: imgUrl,
              waMessageId: imgRes.waMessageId,
              success: true,
            });
            if (fitsInImageCaption) {
              continue;
            }
            await delayMs(650);
          }
        }

        const res = await this.sendMessage(
          customerPhone,
          bubbleText,
          resolvedTenantId,
          graphBaseUrl
        );
        sentBubbles.push({
          text: bubbleText,
          crmContent: bubbleText,
          msgType: "TEXT",
          waMessageId: res.waMessageId,
          success: res.success,
        });
      }

      const lastBubble = sentBubbles[sentBubbles.length - 1] || {
        text: sanitizedReply,
        crmContent: sanitizedReply,
        msgType: "TEXT" as const,
        waMessageId: `wamid.${Date.now()}`,
        success: false,
      };

      const baseOutboundMs = Date.now();

      await Promise.all([
        Promise.all([
          this.prisma.chatMessage.createMany({
            data: sentBubbles.map((b, idx) => ({
              chatRoomId: chatRoom.id,
              waMessageId: b.waMessageId,
              direction: "OUTBOUND",
              senderType: "AI_BOT",
              messageType: b.msgType,
              content: b.crmContent,
              mediaUrl: b.mediaUrl,
              aiToolCalls: aiResult.executedTools,
              deliveryStatus: b.success ? "SENT" : "FAILED",
              createdAt: new Date(baseOutboundMs + idx * 50),
            })),
          }),
          this.prisma.chatRoom.update({
            where: { id: chatRoom.id },
            data: {
              lastMessageText: lastBubble.text,
              lastMessageAt: new Date(baseOutboundMs + sentBubbles.length * 50),
            },
          }),
        ]).then(async () => {
          this.realtime
            .broadcastChat(
              "ai-typing",
              { chatRoomId: chatRoom.id, phone: customerPhone, isTyping: false },
              resolvedTenantId
            )
            .catch(() => {});
          for (let idx = 0; idx < sentBubbles.length; idx++) {
            const b = sentBubbles[idx];
            await this.realtime
              .broadcastChat(
                "message-sent",
                {
                  chatRoomId: chatRoom.id,
                  waMessageId: b.waMessageId,
                  phone: customerPhone,
                  customerName,
                  message: b.crmContent,
                  mediaUrl: b.mediaUrl,
                  messageType: b.msgType,
                  senderType: "AI_BOT",
                  status: b.success ? "SENT" : "FAILED",
                  createdAtIso: new Date(baseOutboundMs + idx * 50).toISOString(),
                  direction: "OUTBOUND",
                  tools: aiResult.executedTools,
                },
                resolvedTenantId
              )
              .catch(() => {});
          }
        }),
        (async () => {
          if (aiResult.mediaClassification === "BANK_SLIP") {
            await this.sendAdminAlert(
              `🏦 *[${creds.tenantName} - Bank Slip Verification Required]*\nCustomer: ${customerName} (+${customerPhone})\nAction: ${
                aiResult.bankTransferAlert || "Uploaded a Bank Payment Slip on WhatsApp."
              }\nStatus: Awaiting Manual Staff Review & Approval.`,
              `${customerName} (+${customerPhone})`,
              "Bank Transfer Slip Uploaded (Staff Review Needed)",
              resolvedTenantId,
              graphBaseUrl
            );
          } else if (aiResult.bankTransferAlert) {
            await this.sendAdminAlert(
              `🏦 *[${creds.tenantName} - Bank Transfer Order Request]*\nCustomer: ${customerName} (+${customerPhone})\nDetails: ${aiResult.bankTransferAlert}\nStatus: Awaiting Bank Slip & Manual Staff Approval.`,
              `${customerName} (+${customerPhone})`,
              `Bank Transfer Order: ${aiResult.bankTransferAlert}`,
              resolvedTenantId,
              graphBaseUrl
            );
          } else if (aiResult.createdOrderNumber) {
            await this.sendAdminAlert(
              `🎉 *[${creds.tenantName} - New Order Alert]*\nOrder #: ${aiResult.createdOrderNumber}\nCustomer: ${customerName} (+${customerPhone})\nDetails: ${aiResult.orderSummary || "Cash on Delivery (COD)"}`,
              `${customerName} (+${customerPhone})`,
              `New Order #${aiResult.createdOrderNumber}`,
              resolvedTenantId,
              graphBaseUrl
            );
          } else if (aiResult.handoverTriggered) {
            await this.sendAdminAlert(
              `🚨 *[${creds.tenantName} - Staff Assistance Alert]*\nCustomer: ${customerName} (+${customerPhone}) requested human staff assistance on WhatsApp!\nMessage: ${combinedText}`,
              `${customerName} (+${customerPhone})`,
              `Requested Human Staff Assistance: ${combinedText}`,
              resolvedTenantId,
              graphBaseUrl
            );
          }
        })(),
      ]);

      return {
        success: true,
        tenantId: resolvedTenantId,
        sentToWhatsApp: lastBubble.success,
        waMessageId: lastBubble.waMessageId,
        replyText: replyBubbles.join("\n\n"),
        bubblesSent: sentBubbles.length,
        mediaClassification: aiResult.mediaClassification,
        matchedProductName: aiResult.matchedProductName,
        tools: aiResult.executedTools,
      };
    });
  }
}
