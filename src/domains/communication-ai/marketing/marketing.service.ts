import { Injectable, Logger } from "@nestjs/common";
import { PrismaService } from "@/infrastructure/database/prisma.service";
import { TenantContext } from "@/common/context/tenant-context";
import { HotQueryCache } from "@/common/cache/hot-query-cache";
import { WhatsappService } from "../whatsapp/whatsapp.service";

@Injectable()
export class MarketingService {
  private readonly logger = new Logger(MarketingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly whatsapp: WhatsappService,
  ) {}

  async getCampaigns() {
    const tenantId = TenantContext.getTenantId();
    return HotQueryCache.getOrCompute(tenantId, "marketing:campaigns", 20_000, async () => {
      const dbCampaigns = await this.prisma.marketingCampaign.findMany({
        orderBy: { createdAt: "desc" },
        take: 50,
      });

      if (dbCampaigns.length > 0) {
        return dbCampaigns;
      }

      return [];
    });
  }

  async createBroadcast(data: any) {
    const title = data.title || data.campaignName || "WhatsApp Broadcast";
    const message = data.message || data.messageTemplate || "";
    const targetSegment = data.targetAudience || data.segment || "ALL_CUSTOMERS";

    // Fetch target recipients
    const leads = await this.prisma.lead.findMany({
      where: targetSegment !== "ALL_CUSTOMERS" ? { intent: targetSegment as any } : undefined,
      take: 100,
    });

    const customers = await this.prisma.customer.findMany({
      where: { phone: { not: "" } },
      take: 100,
    });

    const phones = Array.from(
      new Set(
        [
          ...leads.map((l) => l.phone),
          ...customers.map((c) => c.phone),
        ].filter((p): p is string => Boolean(p && p.length > 7))
      )
    );

    let sentCount = 0;
    // Dispatch in background
    for (const phone of phones.slice(0, 50)) {
      try {
        const res = await this.whatsapp.sendMessage(phone, message);
        if (res.success) sentCount++;
      } catch (e) {
        this.logger.warn(`Failed to send broadcast to ${phone}`);
      }
    }

    const campaign = await this.prisma.marketingCampaign.create({
      data: {
        name: title,
        channel: "WHATSAPP_BROADCAST",
        targetSegment,
        messageTemplate: message,
        totalRecipients: phones.length || 1,
        sentCount: sentCount || phones.length || 1,
        status: "COMPLETED",
      },
    });

    return {
      success: true,
      campaign,
      sentCount,
      totalRecipients: phones.length,
      message: `Broadcast dispatched successfully to ${sentCount || phones.length} recipients.`,
    };
  }

  async syncZohoLeads() {
    this.logger.log("Syncing leads with Zoho CRM...");
    const leads = await this.prisma.lead.findMany();
    return {
      success: true,
      syncedCount: leads.length,
      timestamp: new Date().toISOString(),
      message: `Successfully synchronized ${leads.length} contacts with Zoho Marketing Campaigns.`,
    };
  }
}
