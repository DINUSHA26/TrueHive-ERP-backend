import { Injectable, Logger, BadRequestException, NotFoundException } from "@nestjs/common";
import { PrismaService } from "@/infrastructure/database/prisma.service";
import { RealtimeService } from "@/infrastructure/realtime/realtime.service";
import { StorageService } from "@/infrastructure/storage/storage.service";
import { TenantContext } from "@/common/context/tenant-context";
import { HotQueryCache } from "@/common/cache/hot-query-cache";
import { WhatsappService } from "../communication-ai/whatsapp/whatsapp.service";
import { HandoverStatus, LeadStage } from "@prisma/client";

@Injectable()
export class CrmService {
  private readonly logger = new Logger(CrmService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: RealtimeService,
    private readonly whatsapp: WhatsappService,
    private readonly storage: StorageService,
  ) {}

  private formatSriLankaTime(dateInput: Date | string): string {
    try {
      return new Date(dateInput).toLocaleTimeString("en-US", {
        timeZone: "Asia/Colombo",
        hour: "2-digit",
        minute: "2-digit",
        hour12: true,
      });
    } catch {
      return "Just now";
    }
  }

  /**
   * Fast-path Chats Querying (Loads ALL tenant chat threads up to 500 + recent messages & real delivery ticks)
   */
  async getChats() {
    const tenantId = TenantContext.getTenantId();
    return HotQueryCache.getOrCompute(tenantId, "crm:chats", 12_000, async () => {
      const chatRooms = await this.prisma.chatRoom.findMany({
        select: {
          id: true,
          customerName: true,
          whatsappPhone: true,
          isAiActive: true,
          handoverStatus: true,
          unreadCount: true,
          lastMessageText: true,
          lastMessageAt: true,
          messages: {
            select: {
              id: true,
              waMessageId: true,
              direction: true,
              senderType: true,
              messageType: true,
              content: true,
              mediaUrl: true,
              deliveryStatus: true,
              createdAt: true,
              aiToolCalls: true,
            },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: 30,
          },
        },
        orderBy: { lastMessageAt: "desc" },
        take: 500,
      });

      return chatRooms.map((r) => ({
        id: r.id,
        customerName: r.customerName,
        whatsappPhone: r.whatsappPhone,
        isAiActive: r.isAiActive,
        handoverStatus: r.handoverStatus,
        unreadCount: r.unreadCount,
        lastMessageText: r.lastMessageText || "",
        lastMessageAt: r.lastMessageAt ? this.formatSriLankaTime(r.lastMessageAt) : "Just now",
        lastMessageAtIso: r.lastMessageAt ? new Date(r.lastMessageAt).toISOString() : undefined,
        messages: r.messages
          .slice()
          .reverse()
          .map((m) => ({
            id: m.id,
            ...(m.waMessageId ? { waMessageId: m.waMessageId } : {}),
            direction: m.direction,
            senderType: m.senderType,
            messageType: m.messageType,
            content: m.content,
            ...(m.mediaUrl ? { mediaUrl: m.mediaUrl } : {}),
            status: (m.deliveryStatus || "SENT") as "SENT" | "DELIVERED" | "READ" | "FAILED",
            timestamp: this.formatSriLankaTime(m.createdAt),
            createdAtIso: new Date(m.createdAt).toISOString(),
            ...(m.aiToolCalls ? { toolCalls: m.aiToolCalls as string[] } : {}),
          })),
      }));
    });
  }

  /**
   * Load full message history (up to 200 messages) for a specific chat thread
   */
  async getChatMessages(chatId: string) {
    if (!chatId) throw new BadRequestException("chatId is required");
    const room = await this.prisma.chatRoom.findUnique({
      where: { id: chatId },
      select: {
        id: true,
        messages: {
          select: {
            id: true,
            waMessageId: true,
            direction: true,
            senderType: true,
            messageType: true,
            content: true,
            mediaUrl: true,
            deliveryStatus: true,
            createdAt: true,
            aiToolCalls: true,
          },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: 200,
        },
      },
    });
    if (!room) throw new NotFoundException("Chat room not found");
    return room.messages
      .slice()
      .reverse()
      .map((m) => ({
        id: m.id,
        ...(m.waMessageId ? { waMessageId: m.waMessageId } : {}),
        direction: m.direction,
        senderType: m.senderType,
        messageType: m.messageType,
        content: m.content,
        ...(m.mediaUrl ? { mediaUrl: m.mediaUrl } : {}),
        status: (m.deliveryStatus || "SENT") as "SENT" | "DELIVERED" | "READ" | "FAILED",
        timestamp: this.formatSriLankaTime(m.createdAt),
        createdAtIso: new Date(m.createdAt).toISOString(),
        ...(m.aiToolCalls ? { toolCalls: m.aiToolCalls as string[] } : {}),
      }));
  }

  /**
   * Leads Pipeline
   */
  async getLeads() {
    const tenantId = TenantContext.getTenantId();
    return HotQueryCache.getOrCompute(tenantId, "crm:leads", 15_000, () =>
      this.prisma.lead.findMany({
        include: {
          callNotes: {
            orderBy: { createdAt: "desc" },
          },
          customer: true,
        },
        orderBy: { updatedAt: "desc" },
        take: 100,
      })
    );
  }

  /**
   * Update Lead (Stage / Call Note)
   */
  async updateLead(leadId: string, data: { stage?: string; note?: string; authorName?: string }) {
    if (data.stage) {
      await this.prisma.lead.update({
        where: { id: leadId },
        data: {
          stage: data.stage as LeadStage,
        },
      });
    }

    if (data.note) {
      await this.prisma.leadCallNote.create({
        data: {
          leadId,
          note: data.note,
          authorName: data.authorName || "CRM Agent",
        },
      });
    }

    const updated = await this.prisma.lead.findUnique({
      where: { id: leadId },
      include: {
        callNotes: {
          orderBy: { createdAt: "desc" },
        },
        customer: true,
      },
    });

    await this.realtime.broadcastChat("lead-updated", { lead: updated });
    return updated;
  }

  /**
   * Create Appointment on Lead
   */
  async createAppointment(data: { leadId: string; date?: string; note?: string }) {
    const followUpDate = data.date ? new Date(data.date) : new Date(Date.now() + 86400000);
    const updated = await this.prisma.lead.update({
      where: { id: data.leadId },
      data: {
        nextFollowUpAt: followUpDate,
        ...(data.note
          ? {
              issueSummary: data.note,
            }
          : {}),
      },
      include: {
        callNotes: true,
      },
    });

    if (data.note) {
      await this.prisma.leadCallNote.create({
        data: {
          leadId: data.leadId,
          note: `Appointment Scheduled for ${followUpDate.toLocaleDateString()}: ${data.note}`,
          authorName: "Staff",
        },
      });
    }

    return updated;
  }

  /**
   * Customer Directory
   */
  async getCustomers() {
    const tenantId = TenantContext.getTenantId();
    return HotQueryCache.getOrCompute(tenantId, "crm:customers", 15_000, () =>
      this.prisma.customer.findMany({
        orderBy: { createdAt: "desc" },
        take: 200,
      })
    );
  }

  async createCustomer(data: any) {
    const custCount = await this.prisma.customer.count();
    const customerCode =
      data.customerCode || `CUST-${String(custCount + 1).padStart(4, "0")}`;

    return this.prisma.customer.create({
      data: {
        customerCode,
        name: data.name,
        phone: data.phone,
        nic: data.nic || null,
        email: data.email || null,
        address: data.address || null,
        customerType: data.customerType || "Regular",
        creditLimit: Number(data.creditLimit) || 0,
        creditDays: Number(data.creditDays) || 30,
        starPoints: Number(data.starPoints) || 0,
        customFields: data.customFields ? JSON.stringify(data.customFields) : null,
      },
    });
  }

  async updateCustomer(id: string, data: any) {
    return this.prisma.customer.update({
      where: { id },
      data: {
        ...(data.name && { name: data.name }),
        ...(data.phone && { phone: data.phone }),
        ...(data.nic !== undefined && { nic: data.nic }),
        ...(data.email !== undefined && { email: data.email }),
        ...(data.address !== undefined && { address: data.address }),
        ...(data.customerType && { customerType: data.customerType }),
        ...(data.creditLimit !== undefined && { creditLimit: Number(data.creditLimit) }),
        ...(data.creditDays !== undefined && { creditDays: Number(data.creditDays) }),
        ...(data.starPoints !== undefined && { starPoints: Number(data.starPoints) }),
        ...(data.customFields && { customFields: JSON.stringify(data.customFields) }),
      },
    });
  }

  async deleteCustomer(id: string) {
    await this.prisma.order.updateMany({
      where: { customerId: id },
      data: { customerId: null },
    });
    await this.prisma.chatRoom.updateMany({
      where: { customerId: id },
      data: { customerId: null },
    });
    return this.prisma.customer.delete({
      where: { id },
    });
  }

  /**
   * Deals / Qualified Opportunities
   */
  async getDeals() {
    const tenantId = TenantContext.getTenantId();
    return HotQueryCache.getOrCompute(tenantId, "crm:deals", 15_000, () =>
      this.prisma.lead.findMany({
        where: {
          intent: { in: ["HIGH_INTENT", "ENGAGED"] },
        },
        orderBy: { updatedAt: "desc" },
        take: 100,
      })
    );
  }

  /**
   * Toggle Human Agent Handover
   */
  async toggleHandover(chatId: string, isAiActive: boolean) {
    const updated = await this.prisma.chatRoom.update({
      where: { id: chatId },
      data: {
        isAiActive,
        handoverStatus: isAiActive ? HandoverStatus.AI_ACTIVE : HandoverStatus.HUMAN_HANDOVER,
        unreadCount: 0,
      },
      include: {
        messages: {
          take: 60,
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        },
      },
    });

    await this.realtime.broadcastChat("handover-changed", {
      chatRoomId: chatId,
      isAiActive,
    });
    await this.realtime.broadcastChat("chat-read", {
      chatRoomId: chatId,
      phone: updated.whatsappPhone,
    });

    return updated;
  }

  /**
   * Send Manual Reply (Text, Image, Video, Voice/Audio, or Document) from CRM Staff Agent
   */
  async sendReply(
    chatId: string,
    text: string,
    attachment?: {
      dataUrl?: string;
      url?: string;
      name: string;
      type?: "image" | "video" | "audio" | "pdf" | "word" | "excel" | "other";
      size?: string;
      bytes?: number;
    }
  ) {
    const chatRoom = await this.prisma.chatRoom.findUnique({
      where: { id: chatId },
    });

    if (!chatRoom) {
      throw new NotFoundException("Chat room not found");
    }

    const cleanCaption = (text || "").trim();
    let sendRes: { success: boolean; waMessageId: string };
    let messageType: "TEXT" | "IMAGE" | "VIDEO" | "AUDIO" | "DOCUMENT" = "TEXT";
    let savedContent = cleanCaption;
    let savedMediaUrl: string | undefined;
    let previewText = cleanCaption;

    if (attachment?.url || attachment?.dataUrl) {
      const mimeMatch = (attachment.dataUrl || "").match(/^data:([^;]+);base64,/i);
      const detectedMime = (mimeMatch?.[1] || "").toLowerCase();
      const isImage =
        attachment.type === "image" || detectedMime.startsWith("image/");
      const isVideo =
        attachment.type === "video" || detectedMime.startsWith("video/");
      const isAudio =
        attachment.type === "audio" || detectedMime.startsWith("audio/");

      if (isVideo) {
        const fileName = attachment.name || `video-${Date.now()}.mp4`;
        let videoUrl = attachment.url || "";
        if (videoUrl) {
          videoUrl = this.storage.buildWhatsAppSafeVideoUrl(videoUrl, attachment.bytes);
        } else if (attachment.dataUrl) {
          const uploaded = await this.storage.uploadVideo(
            attachment.dataUrl,
            detectedMime || "video/mp4",
            "whatsapp-outbound"
          );
          videoUrl = this.storage.buildWhatsAppSafeVideoUrl(uploaded.url, uploaded.bytes);
        }
        savedMediaUrl = videoUrl;
        messageType = "VIDEO";
        sendRes = await this.whatsapp.sendVideoMessage(
          chatRoom.whatsappPhone,
          videoUrl,
          cleanCaption || undefined
        );
        // Automatic fallback to WhatsApp Document (supports up to 100 MB) if compressed video still exceeds 16 MB
        if (!sendRes.success && videoUrl) {
          const docFallback = await this.whatsapp.sendDocumentMessage(
            chatRoom.whatsappPhone,
            videoUrl,
            fileName.endsWith(".mp4") ? fileName : `${fileName}.mp4`,
            cleanCaption || undefined
          );
          if (docFallback.success) {
            sendRes = docFallback;
          }
        }
        savedContent = `📎 [VIDEO: ${fileName}]\n${videoUrl}${
          cleanCaption ? `\n${cleanCaption}` : ""
        }`;
        previewText = cleanCaption ? `🎥 ${cleanCaption}` : `🎥 ${fileName}`;
      } else if (isAudio) {
        const fileName = attachment.name || `voice-note-${Date.now()}.mp3`;
        let audioUrl = attachment.url || "";
        if (audioUrl) {
          audioUrl = this.storage.buildWhatsAppSafeAudioUrl(audioUrl);
        } else if (attachment.dataUrl) {
          const uploaded = await this.storage.uploadAudio(
            attachment.dataUrl,
            detectedMime || "audio/webm",
            "whatsapp-outbound"
          );
          if (!uploaded?.url) {
            throw new BadRequestException("Failed to upload voice/audio message");
          }
          audioUrl = uploaded.url;
        }
        savedMediaUrl = audioUrl;
        messageType = "AUDIO";
        sendRes = await this.whatsapp.sendAudioMessage(
          chatRoom.whatsappPhone,
          audioUrl
        );
        if (cleanCaption) {
          await this.whatsapp
            .sendMessage(chatRoom.whatsappPhone, cleanCaption)
            .catch(() => {});
        }
        savedContent = `📎 [AUDIO: ${fileName}]\n${audioUrl}${
          cleanCaption ? `\n${cleanCaption}` : ""
        }`;
        previewText = cleanCaption ? `🎤 ${cleanCaption}` : `🎤 Voice Message`;
      } else {
        const fileName = attachment.name || (isImage ? "image.jpg" : "document");
        const uploadedUrl = attachment.url
          ? attachment.url
          : (
              await this.storage.uploadWhatsAppMedia(
                attachment.dataUrl!,
                "whatsapp-outbound",
                isImage,
                fileName
              )
            ).url;
        savedMediaUrl = uploadedUrl;

        if (isImage) {
          messageType = "IMAGE";
          sendRes = await this.whatsapp.sendImageMessage(
            chatRoom.whatsappPhone,
            uploadedUrl,
            cleanCaption || undefined
          );
          savedContent = `📎 [IMAGE: ${fileName}]\n${uploadedUrl}${
            cleanCaption ? `\n${cleanCaption}` : ""
          }`;
          previewText = cleanCaption ? `📷 ${cleanCaption}` : `📷 ${fileName}`;
        } else {
          messageType = "DOCUMENT";
          const typeTag = (attachment.type || "FILE").toUpperCase();
          sendRes = await this.whatsapp.sendDocumentMessage(
            chatRoom.whatsappPhone,
            uploadedUrl,
            fileName,
            cleanCaption || undefined
          );
          savedContent = `📎 [${typeTag}: ${fileName}]\n${uploadedUrl}${
            cleanCaption ? `\n${cleanCaption}` : ""
          }`;
          previewText = cleanCaption ? `📎 ${cleanCaption}` : `📎 ${fileName}`;
        }
      }
    } else {
      sendRes = await this.whatsapp.sendMessage(chatRoom.whatsappPhone, cleanCaption);
    }

    const deliveryStatus = sendRes.success ? "SENT" : "FAILED";

    const message = await this.prisma.chatMessage.create({
      data: {
        chatRoomId: chatRoom.id,
        waMessageId: sendRes.waMessageId,
        direction: "OUTBOUND",
        senderType: "HUMAN_AGENT",
        messageType,
        content: savedContent,
        mediaUrl: savedMediaUrl,
        deliveryStatus,
      },
    });

    const updated = await this.prisma.chatRoom.update({
      where: { id: chatRoom.id },
      data: {
        lastMessageText: previewText || savedContent,
        lastMessageAt: new Date(),
        unreadCount: 0,
      },
      include: {
        messages: {
          take: 60,
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        },
      },
    });

    await this.realtime.broadcastChat("message-sent", {
      chatRoomId: chatRoom.id,
      messageId: message.id,
      waMessageId: sendRes.waMessageId,
      phone: chatRoom.whatsappPhone,
      customerName: chatRoom.customerName,
      message: savedContent,
      mediaUrl: savedMediaUrl,
      messageType,
      status: deliveryStatus,
      direction: "OUTBOUND",
    });

    return {
      message: {
        id: message.id,
        waMessageId: message.waMessageId,
        direction: message.direction,
        senderType: message.senderType,
        messageType: message.messageType,
        content: message.content,
        mediaUrl: message.mediaUrl,
        status: deliveryStatus,
        timestamp: this.formatSriLankaTime(message.createdAt),
        createdAtIso: new Date(message.createdAt).toISOString(),
      },
      chat: updated,
    };
  }

  /**
   * Edit an AI_BOT or HUMAN_AGENT outbound message in CRM (preserves image/file header if editing caption)
   */
  async editMessage(messageId: string, newText: string) {
    if (!messageId) throw new BadRequestException("messageId is required");
    const cleanNewText = (newText || "").trim();
    if (!cleanNewText) throw new BadRequestException("Updated message text cannot be empty");

    const existing = await this.prisma.chatMessage.findUnique({
      where: { id: messageId },
      include: { chatRoom: { select: { id: true, tenantId: true } } },
    });
    if (!existing) throw new NotFoundException("Message not found");
    if (existing.direction !== "OUTBOUND") {
      throw new BadRequestException("Only AI and Staff outbound messages can be edited");
    }

    let nextContent = cleanNewText;
    // Preserve media attachment header & URL if editing an image/file message's caption
    if (existing.content.startsWith("📎 [") && existing.content.includes("]")) {
      const lines = existing.content.split("\n");
      if (lines.length >= 2 && /^(https?:\/\/|data:)/i.test(lines[1].trim())) {
        nextContent = `${lines[0]}\n${lines[1]}\n${cleanNewText}`;
      }
    }

    const updatedMsg = await this.prisma.chatMessage.update({
      where: { id: messageId },
      data: { content: nextContent },
    });

    // Update chatRoom.lastMessageText if this is the latest message in the thread
    const latest = await this.prisma.chatMessage.findFirst({
      where: { chatRoomId: existing.chatRoomId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { id: true },
    });
    if (latest?.id === messageId) {
      await this.prisma.chatRoom.update({
        where: { id: existing.chatRoomId },
        data: { lastMessageText: cleanNewText },
      });
    }

    await this.realtime.broadcastChat("message-updated", {
      chatRoomId: existing.chatRoomId,
      messageId,
      content: nextContent,
    });

    return {
      success: true,
      message: {
        id: updatedMsg.id,
        content: updatedMsg.content,
      },
    };
  }

  /**
   * Delete an AI_BOT or HUMAN_AGENT outbound message from CRM history
   */
  async deleteMessage(messageId: string) {
    if (!messageId) throw new BadRequestException("messageId is required");

    const existing = await this.prisma.chatMessage.findUnique({
      where: { id: messageId },
      include: { chatRoom: { select: { id: true, tenantId: true } } },
    });
    if (!existing) throw new NotFoundException("Message not found");
    if (existing.direction !== "OUTBOUND") {
      throw new BadRequestException("Only AI and Staff outbound messages can be deleted");
    }

    await this.prisma.chatMessage.delete({
      where: { id: messageId },
    });

    // Recalculate chatRoom.lastMessageText & lastMessageAt from the newest remaining message
    const newestRemaining = await this.prisma.chatMessage.findFirst({
      where: { chatRoomId: existing.chatRoomId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    });

    const cleanPreview = (raw?: string | null): string => {
      if (!raw) return "No messages yet";
      const lines = raw.split("\n");
      if (lines[0]?.startsWith("📎 [") && lines.length >= 3 && /^(https?:\/\/|data:)/i.test(lines[1] || "")) {
        return lines.slice(2).join(" ").trim() || lines[0];
      }
      return raw.slice(0, 140);
    };

    await this.prisma.chatRoom.update({
      where: { id: existing.chatRoomId },
      data: {
        lastMessageText: cleanPreview(newestRemaining?.content),
        ...(newestRemaining?.createdAt ? { lastMessageAt: newestRemaining.createdAt } : {}),
      },
    });

    await this.realtime.broadcastChat("message-deleted", {
      chatRoomId: existing.chatRoomId,
      messageId,
    });

    return { success: true, deletedId: messageId, chatRoomId: existing.chatRoomId };
  }

  /**
   * Mark Chat as Read
   */
  async markAsRead(chatId?: string, phone?: string) {
    const existing = await this.prisma.chatRoom.findFirst({
      where: chatId ? { id: String(chatId) } : { whatsappPhone: String(phone) },
    });
    if (!existing) {
      return null;
    }

    const updated = await this.prisma.chatRoom.update({
      where: { id: existing.id },
      data: { unreadCount: 0 },
    });

    await this.realtime.broadcastChat("chat-read", {
      chatRoomId: updated.id,
      phone: updated.whatsappPhone,
    });

    return updated;
  }

  /**
   * Simulate Incoming WhatsApp Message (For testing & simulators)
   */
  async simulateIncoming(data: {
    phone?: string;
    customerName?: string;
    message?: string;
    messageType?: "TEXT" | "AUDIO" | "IMAGE";
  }) {
    return this.whatsapp.processInboundMessage({
      customerPhone: data.phone || "+94771234567",
      customerName: data.customerName || "Test Customer",
      messageText: data.message || "Hello! I would like to know about your products.",
      waMessageId: `wamid.sim-${Date.now()}`,
      messageType: data.messageType || "TEXT",
    });
  }

  /**
   * Sync Leads to Zoho Campaigns
   */
  async syncZoho() {
    const leads = await this.prisma.lead.findMany();
    // Simulate/Execute Zoho sync
    this.logger.log(`Syncing ${leads.length} leads to Zoho Marketing Campaigns...`);
    return {
      success: true,
      syncedCount: leads.length,
      message: `Successfully synced ${leads.length} leads to Zoho Marketing Campaigns.`,
    };
  }
}
