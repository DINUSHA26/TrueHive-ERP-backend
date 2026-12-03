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
import { Public, Roles } from "@/common/decorators/roles.decorator";
import { CurrentTenantId } from "@/common/decorators/current-user.decorator";

function parseInboundWebhookPayload(body: any) {
  const entry = body?.entry?.[0];
  const wabaId = entry?.id ? String(entry.id) : null;
  const value = entry?.changes?.[0]?.value;
  const phoneNumberId =
    value?.metadata?.phone_number_id || body?.phoneNumberId || null;

  if (value?.statuses && !value?.messages) {
    return { statusOnly: true, phoneNumberId, wabaId };
  }

  const isMeta = Boolean(value?.messages?.[0]);
  let customerPhone = "";
  let customerName = "WhatsApp Customer";
  let messageText = "";
  let waMessageId = `wamid.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
  let messageType: "TEXT" | "AUDIO" | "IMAGE" = "TEXT";
  let mediaId = "";

  if (isMeta) {
    const msg = value.messages[0];
    waMessageId = msg.id || waMessageId;
    customerPhone = msg.from || "";
    customerName = value.contacts?.[0]?.profile?.name || customerPhone;

    if (msg.type === "text") {
      messageText = msg.text?.body || "";
    } else if (msg.type === "interactive") {
      messageText =
        msg.interactive?.button_reply?.title ||
        msg.interactive?.list_reply?.title ||
        "";
    } else if (msg.type === "audio") {
      messageType = "AUDIO";
      mediaId = msg.audio?.id || "";
      messageText = "[Voice Note Received]";
    } else if (msg.type === "image") {
      messageType = "IMAGE";
      mediaId = msg.image?.id || "";
      messageText =
        msg.image?.caption ||
        "[Bank Transfer Slip / Image Attachment Uploaded]";
    } else if (msg.type === "document") {
      messageType = "IMAGE";
      mediaId = msg.document?.id || "";
      messageText =
        msg.document?.caption ||
        msg.document?.filename ||
        "[Payment Document Uploaded]";
    }
  } else {
    customerPhone = String(body?.phone || "");
    customerName = String(body?.customerName || customerPhone);
    messageText = String(body?.message || "");
    messageType = body?.messageType || "TEXT";
    if (body?.waMessageId) waMessageId = String(body.waMessageId);
  }

  return {
    statusOnly: false,
    tenantId: body?.tenantId || null,
    phoneNumberId: phoneNumberId ? String(phoneNumberId) : null,
    wabaId,
    customerPhone,
    customerName,
    messageText,
    waMessageId,
    messageType,
    mediaId,
    graphBaseUrl: body?.graphBaseUrl || undefined,
  };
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
    if (parsed.statusOnly) {
      return { status: "status_acknowledged" };
    }

    if (!parsed.customerPhone || !parsed.messageText.trim()) {
      return { status: "no_message_content" };
    }

    return this.whatsappService.processInboundMessage({
      tenantId: parsed.tenantId,
      phoneNumberId: parsed.phoneNumberId,
      wabaId: parsed.wabaId,
      customerPhone: parsed.customerPhone,
      customerName: parsed.customerName,
      messageText: parsed.messageText,
      waMessageId: parsed.waMessageId,
      messageType: parsed.messageType,
      mediaId: parsed.mediaId,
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
    if (parsed.statusOnly) return { status: "status_acknowledged" };
    if (!parsed.customerPhone || !parsed.messageText.trim()) {
      return { status: "no_message_content" };
    }
    return this.whatsappService.processInboundMessage({
      tenantId: parsed.tenantId,
      phoneNumberId: parsed.phoneNumberId,
      wabaId: parsed.wabaId,
      customerPhone: parsed.customerPhone,
      customerName: parsed.customerName,
      messageText: parsed.messageText,
      waMessageId: parsed.waMessageId,
      messageType: parsed.messageType,
      mediaId: parsed.mediaId,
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
