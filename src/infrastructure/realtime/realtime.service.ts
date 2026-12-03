import { Injectable, Logger } from "@nestjs/common";
import { TenantContext } from "@/common/context/tenant-context";
import { RealtimeGateway } from "./realtime.gateway";

export const CHANNELS = {
  LIVE_CHAT: "presence-live-chat",
  POS_STOCK: "pos-realtime-stock",
  MARKETING: "marketing-metrics",
  AUDIT: "audit-logs",
} as const;

@Injectable()
export class RealtimeService {
  private readonly logger = new Logger(RealtimeService.name);

  constructor(private readonly gateway: RealtimeGateway) {}

  /**
   * Resolves a strict tenant-scoped Socket.IO room so live updates never leak across workspaces.
   * Example: "presence-live-chat" -> "tenant-<tenantId>-presence-live-chat"
   */
  resolveTenantChannel(baseChannel: string, explicitTenantId?: string): string {
    if (baseChannel.startsWith("tenant-")) return baseChannel;
    const tid = explicitTenantId || TenantContext.getTenantId();
    return tid ? `tenant-${tid}-${baseChannel}` : baseChannel;
  }

  async broadcast(
    channel: string,
    event: string,
    data: any,
    explicitTenantId?: string,
  ): Promise<boolean> {
    const targetChannel = this.resolveTenantChannel(channel, explicitTenantId);
    try {
      return this.gateway.emitToChannel(targetChannel, event, data);
    } catch (err: any) {
      this.logger.error(`WebSocket Broadcast Failed [${targetChannel}/${event}]: ${err?.message || err}`);
      return false;
    }
  }

  async broadcastChat(event: string, data: any, explicitTenantId?: string) {
    return this.broadcast(CHANNELS.LIVE_CHAT, event, data, explicitTenantId);
  }

  async broadcastStock(event: string, data: any, explicitTenantId?: string) {
    return this.broadcast(CHANNELS.POS_STOCK, event, data, explicitTenantId);
  }
}
