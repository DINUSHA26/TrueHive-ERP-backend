import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Query,
  Body,
  Res,
  HttpStatus,
  Logger,
} from "@nestjs/common";
import { ApiTags, ApiOperation, ApiBearerAuth } from "@nestjs/swagger";
import { Response } from "express";
import { WhatsappService, SaveWhatsAppConfigDto } from "./whatsapp.service";
import { InboundReferralContext, SocialPlatform } from "../ai-agent/ai-agent.service";
import { Public, Roles } from "@/common/decorators/roles.decorator";
import { CurrentTenantId } from "@/common/decorators/current-user.decorator";

function inferSocialPlatform(urlOrSource?: string | null): SocialPlatform {
  const lower = (urlOrSource || "").toLowerCase();
  if (lower.includes("tiktok.com")) return "TIKTOK";
  if (lower.includes("instagram.com") || lower.includes("instagr.am")) return "INSTAGRAM";
  return "FACEBOOK";
}

function parseInboundWebhookPayload(body: any) {
  let matchedEntry = body?.entry?.[0];
  let matchedValue = matchedEntry?.changes?.[0]?.value;

  // Collect all delivery/read status updates across webhook entries/changes
  const allStatuses: Array<{ id?: string; status?: string; recipient_id?: string }> = [];
  if (Array.isArray(body?.entry)) {
    for (const e of body.entry) {
      if (Array.isArray(e?.changes)) {
        for (const ch of e.changes) {
          if (Array.isArray(ch?.value?.statuses)) {
            allStatuses.push(...ch.value.statuses);
          }
        }
      }
    }
  }

  // Scan all batched Meta webhook entries/changes to locate an actual inbound message
  if (Array.isArray(body?.entry)) {
    outer: for (const e of body.entry) {
      if (Array.isArray(e?.changes)) {
        for (const ch of e.changes) {
          if (ch?.value?.messages?.length) {
            matchedEntry = e;
            matchedValue = ch.value;
            break outer;
          }
        }
      }
    }
  }

  const wabaId = matchedEntry?.id ? String(matchedEntry.id) : null;
  const value = matchedValue;
  const phoneNumberId =
    value?.metadata?.phone_number_id || body?.phoneNumberId || null;

  if ((value?.statuses || allStatuses.length > 0) && !value?.messages) {
    return {
      statusOnly: true,
      phoneNumberId: phoneNumberId ? String(phoneNumberId) : null,
      wabaId,
      statuses: allStatuses.length > 0 ? allStatuses : value?.statuses || [],
    };
  }

  const isMeta = Boolean(value?.messages?.[0]);
  let customerPhone = "";
  let customerName = "WhatsApp Customer";
  let messageText = "";
  let waMessageId = `wamid.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
  let messageType: "TEXT" | "AUDIO" | "IMAGE" | "DOCUMENT" | "VIDEO" = "TEXT";
  let mediaId = "";
  let documentFilename = "";
  let documentMimeType = "";
  let referral: InboundReferralContext | undefined;
  let replyToWaMessageId: string | undefined;
  let referredProductRetailerId: string | undefined;
  let rawWebhookKeys: string[] | undefined;

  if (isMeta) {
    const msg = value.messages[0];
    rawWebhookKeys = Object.keys(msg || {});
    waMessageId = msg.id || waMessageId;
    customerPhone = msg.from || "";
    customerName = value.contacts?.[0]?.profile?.name || customerPhone;

    // Extract Meta Click-to-WhatsApp Facebook / Instagram / Social Post or Ad referral payload
    const rawRef =
      msg.referral ||
      msg.context?.referral ||
      value?.referral ||
      msg.external_ad_reply;
    if (rawRef && typeof rawRef === "object") {
      const srcUrl = rawRef.source_url || rawRef.sourceUrl || undefined;
      referral = {
        platform: inferSocialPlatform(srcUrl || rawRef.headline || ""),
        sourceType: rawRef.source_type || rawRef.sourceType || undefined,
        sourceId: rawRef.source_id ? String(rawRef.source_id) : undefined,
        sourceUrl: srcUrl,
        headline: rawRef.headline || rawRef.title || undefined,
        body: rawRef.body || rawRef.description || undefined,
        mediaType: rawRef.media_type || rawRef.mediaType || undefined,
        imageUrl: rawRef.image_url || rawRef.imageUrl || undefined,
        thumbnailUrl: rawRef.thumbnail_url || rawRef.thumbnailUrl || undefined,
        videoUrl: rawRef.video_url || rawRef.videoUrl || undefined,
        ctwaClid: rawRef.ctwa_clid || rawRef.ctwaClid || undefined,
      };
    }

    // Extract WhatsApp swipe-reply / quoted message context or catalog product context
    if (msg.context && typeof msg.context === "object") {
      if (msg.context.id) {
        replyToWaMessageId = String(msg.context.id);
      }
      if (msg.context.referred_product?.product_retailer_id) {
        referredProductRetailerId = String(
          msg.context.referred_product.product_retailer_id
        );
      }
    }

    if (msg.type === "text") {
      messageText = msg.text?.body || "";
    } else if (msg.type === "interactive") {
      messageText =
        msg.interactive?.button_reply?.title ||
        msg.interactive?.list_reply?.title ||
        msg.interactive?.list_reply?.description ||
        "";
    } else if (msg.type === "button") {
      messageText = msg.button?.text || msg.button?.payload || "";
    } else if (msg.type === "order") {
      const items = Array.isArray(msg.order?.product_items)
        ? msg.order.product_items
            .map((it: any) => `${it.product_retailer_id} (x${it.quantity || 1})`)
            .join(", ")
        : "";
      messageText = [msg.order?.text, items].filter(Boolean).join(" — ");
    } else if (msg.type === "audio") {
      messageType = "AUDIO";
      mediaId = msg.audio?.id || "";
      messageText = "[Voice Note Received]";
    } else if (msg.type === "image") {
      messageType = "IMAGE";
      mediaId = msg.image?.id || "";
      messageText = msg.image?.caption || "";
    } else if (msg.type === "document") {
      const docMime = String(msg.document?.mime_type || "").toLowerCase();
      messageType = docMime.startsWith("image/") ? "IMAGE" : "DOCUMENT";
      mediaId = msg.document?.id || "";
      documentFilename = msg.document?.filename || "";
      documentMimeType = docMime;
      messageText = msg.document?.caption || "";
    } else if (msg.type === "video") {
      messageType = "VIDEO";
      mediaId = msg.video?.id || "";
      documentMimeType = msg.video?.mime_type || "video/mp4";
      messageText = msg.video?.caption || "";
    }
  } else {
    customerPhone = String(body?.phone || "");
    customerName = String(body?.customerName || customerPhone);
    messageText = String(body?.message || "");
    messageType = body?.messageType || "TEXT";
    if (body?.waMessageId) waMessageId = String(body.waMessageId);
    if (body?.mediaId) mediaId = String(body.mediaId);
    if (body?.documentFilename) documentFilename = String(body.documentFilename);
    if (body?.documentMimeType) documentMimeType = String(body.documentMimeType);
    if (body?.replyToWaMessageId) replyToWaMessageId = String(body.replyToWaMessageId);
    if (body?.referredProductRetailerId) {
      referredProductRetailerId = String(body.referredProductRetailerId);
    }
    if (body?.referral && typeof body.referral === "object") {
      const srcUrl = body.referral.source_url || body.referral.sourceUrl || undefined;
      referral = {
        platform: body.referral.platform || inferSocialPlatform(srcUrl || ""),
        sourceType: body.referral.source_type || body.referral.sourceType || undefined,
        sourceId: body.referral.source_id || body.referral.sourceId || undefined,
        sourceUrl: srcUrl,
        headline: body.referral.headline || undefined,
        body: body.referral.body || undefined,
        mediaType: body.referral.media_type || body.referral.mediaType || undefined,
        imageUrl: body.referral.image_url || body.referral.imageUrl || undefined,
        thumbnailUrl: body.referral.thumbnail_url || body.referral.thumbnailUrl || undefined,
        videoUrl: body.referral.video_url || body.referral.videoUrl || undefined,
        ctwaClid: body.referral.ctwa_clid || body.referral.ctwaClid || undefined,
      };
    }
  }

  return {
    statusOnly: false,
    statuses: allStatuses,
    tenantId: body?.tenantId || null,
    phoneNumberId: phoneNumberId ? String(phoneNumberId) : null,
    wabaId,
    customerPhone,
    customerName,
    messageText,
    waMessageId,
    messageType,
    mediaId,
    imageBase64: body?.imageBase64 || undefined,
    imageMimeType: body?.imageMimeType || documentMimeType || undefined,
    documentFilename: documentFilename || undefined,
    referral,
    replyToWaMessageId,
    referredProductRetailerId,
    rawWebhookKeys,
    graphBaseUrl: body?.graphBaseUrl || undefined,
  };
}

function hasActionableInboundPayload(parsed: ReturnType<typeof parseInboundWebhookPayload>): boolean {
  if (parsed.statusOnly) return false;
  return Boolean(
    (parsed.messageText && parsed.messageText.trim()) ||
      parsed.mediaId ||
      parsed.imageBase64 ||
      parsed.messageType === "IMAGE" ||
      parsed.messageType === "DOCUMENT" ||
      parsed.messageType === "VIDEO" ||
      parsed.messageType === "AUDIO" ||
      parsed.referral?.body ||
      parsed.referral?.headline ||
      parsed.referral?.sourceUrl ||
      parsed.referral?.imageUrl ||
      parsed.referral?.thumbnailUrl ||
      parsed.referredProductRetailerId
  );
}

/**
 * Central Multi-Tenant Meta WhatsApp Cloud API Webhook Receiver
 * Routes incoming messages dynamically by metadata.phone_number_id -> TenantWhatsAppConfig!
 */
@ApiTags("WhatsApp Webhook")
@Controller("webhooks/whatsapp")
export class WhatsappController {
  private readonly logger = new Logger(WhatsappController.name);

  constructor(private readonly whatsappService: WhatsappService) {}

  @Public()
  @Get()
  @ApiOperation({ summary: "Multi-tenant Meta WhatsApp Webhook Verification Challenge" })
  async verifyWebhook(
    @Query("hub.mode") mode: string,
    @Query("hub.verify_token") token: string,
    @Query("hub.challenge") challenge: string,
    @Res() res: Response
  ) {
    if (mode === "subscribe") {
      const ok = await this.whatsappService.verifyWebhookChallenge(mode, token);
      if (ok) {
        this.logger.log("✅ Multi-tenant Meta Webhook challenge verified!");
        return res.status(HttpStatus.OK).send(challenge);
      }
      return res.status(HttpStatus.FORBIDDEN).send("Forbidden");
    }

    return res.status(HttpStatus.OK).json({
      status: "Multi-Tenant WhatsApp Cloud API Webhook Active",
      webhookUrl: this.whatsappService.getCentralWebhookUrl(),
    });
  }

  @Public()
  @Post()
  @ApiOperation({
    summary: "Receive incoming WhatsApp messages & dynamically route to matching Tenant",
  })
  async handleInbound(@Body() body: any) {
    const parsed = parseInboundWebhookPayload(body);
    if (Array.isArray(parsed.statuses) && parsed.statuses.length > 0) {
      await this.whatsappService
        .processStatusUpdates(parsed.statuses, parsed.phoneNumberId, parsed.wabaId)
        .catch(() => {});
    }
    if (parsed.statusOnly) {
      return { status: "status_acknowledged", updated: parsed.statuses?.length || 0 };
    }

    if (!parsed.customerPhone || !hasActionableInboundPayload(parsed)) {
      return { status: "no_message_content" };
    }

    return this.whatsappService.processInboundMessage({
      tenantId: parsed.tenantId,
      phoneNumberId: parsed.phoneNumberId,
      wabaId: parsed.wabaId,
      customerPhone: parsed.customerPhone,
      customerName: parsed.customerName,
      messageText: parsed.messageText || "",
      waMessageId: parsed.waMessageId,
      messageType: parsed.messageType,
      mediaId: parsed.mediaId,
      imageBase64: parsed.imageBase64,
      imageMimeType: parsed.imageMimeType,
      documentFilename: parsed.documentFilename,
      referral: parsed.referral,
      replyToWaMessageId: parsed.replyToWaMessageId,
      referredProductRetailerId: parsed.referredProductRetailerId,
      rawWebhookKeys: parsed.rawWebhookKeys,
      graphBaseUrl: parsed.graphBaseUrl,
    });
  }

  @ApiBearerAuth()
  @Post("send")
  @ApiOperation({ summary: "Send outbound WhatsApp message from current tenant number" })
  async sendMessage(
    @CurrentTenantId() tenantId: string,
    @Body() body: { toPhone: string; text: string }
  ) {
    return this.whatsappService.sendMessage(body.toPhone, body.text, tenantId);
  }
}

/**
 * Authenticated Tenant BYOK WhatsApp Cloud API Onboarding & AI Management Controller
 */
@ApiTags("WhatsApp BYOK Onboarding")
@Controller("whatsapp")
export class WhatsappConfigController {
  constructor(private readonly whatsappService: WhatsappService) {}

  @Public()
  @Get("webhook")
  async verifyWebhookAlias(
    @Query("hub.mode") mode: string,
    @Query("hub.verify_token") token: string,
    @Query("hub.challenge") challenge: string,
    @Res() res: Response
  ) {
    if (mode === "subscribe") {
      const ok = await this.whatsappService.verifyWebhookChallenge(mode, token);
      if (ok) return res.status(HttpStatus.OK).send(challenge);
      return res.status(HttpStatus.FORBIDDEN).send("Forbidden");
    }
    return res.status(HttpStatus.OK).json({
      status: "Multi-Tenant WhatsApp Cloud API Webhook Active",
    });
  }

  @Public()
  @Post("webhook")
  async handleInboundAlias(@Body() body: any) {
    const parsed = parseInboundWebhookPayload(body);
    if (Array.isArray(parsed.statuses) && parsed.statuses.length > 0) {
      await this.whatsappService
        .processStatusUpdates(parsed.statuses, parsed.phoneNumberId, parsed.wabaId)
        .catch(() => {});
    }
    if (parsed.statusOnly) {
      return { status: "status_acknowledged", updated: parsed.statuses?.length || 0 };
    }
    if (!parsed.customerPhone || !hasActionableInboundPayload(parsed)) {
      return { status: "no_message_content" };
    }
    return this.whatsappService.processInboundMessage({
      tenantId: parsed.tenantId,
      phoneNumberId: parsed.phoneNumberId,
      wabaId: parsed.wabaId,
      customerPhone: parsed.customerPhone,
      customerName: parsed.customerName,
      messageText: parsed.messageText || "",
      waMessageId: parsed.waMessageId,
      messageType: parsed.messageType,
      mediaId: parsed.mediaId,
      imageBase64: parsed.imageBase64,
      imageMimeType: parsed.imageMimeType,
      documentFilename: parsed.documentFilename,
      referral: parsed.referral,
      replyToWaMessageId: parsed.replyToWaMessageId,
      referredProductRetailerId: parsed.referredProductRetailerId,
      rawWebhookKeys: parsed.rawWebhookKeys,
      graphBaseUrl: parsed.graphBaseUrl,
    });
  }

  @ApiBearerAuth()
  @Get("config")
  @ApiOperation({
    summary: "Get tenant BYOK WhatsApp Cloud API connection status & webhook URL",
  })
  getConfig(@CurrentTenantId() tenantId: string) {
    return this.whatsappService.getTenantConfig(tenantId);
  }

  @ApiBearerAuth()
  @Roles("TENANT_OWNER", "SUPER_ADMIN", "MANAGER")
  @Post("config")
  @ApiOperation({
    summary: "Save & AES-256-GCM encrypt tenant BYOK Meta Cloud API credentials",
  })
  saveConfig(
    @CurrentTenantId() tenantId: string,
    @Body() dto: SaveWhatsAppConfigDto
  ) {
    return this.whatsappService.saveTenantConfig(tenantId, dto);
  }

  @ApiBearerAuth()
  @Roles("TENANT_OWNER", "SUPER_ADMIN", "MANAGER")
  @Post("config/test")
  @ApiOperation({
    summary: "Verify tenant BYOK Phone Number ID & Access Token live against Meta Graph API",
  })
  testConfig(
    @CurrentTenantId() tenantId: string,
    @Body() body?: { graphBaseUrl?: string; sendTestTo?: string }
  ) {
    return this.whatsappService.testTenantConnection(tenantId, body);
  }

  @ApiBearerAuth()
  @Roles("TENANT_OWNER", "SUPER_ADMIN", "MANAGER")
  @Patch("config/ai")
  @ApiOperation({
    summary: "Toggle AI Auto-Reply & customize store AI instructions for this tenant",
  })
  toggleAi(
    @CurrentTenantId() tenantId: string,
    @Body()
    body: {
      isAiAutoReplyEnabled?: boolean;
      aiSystemInstructions?: string;
      adminAlertPhone?: string;
    }
  ) {
    return this.whatsappService.toggleAiSettings(tenantId, body);
  }

  @ApiBearerAuth()
  @Roles("TENANT_OWNER", "SUPER_ADMIN")
  @Delete("config")
  @ApiOperation({ summary: "Disconnect BYOK WhatsApp Cloud API credentials" })
  disconnectConfig(@CurrentTenantId() tenantId: string) {
    return this.whatsappService.disconnectTenantConfig(tenantId);
  }
}
