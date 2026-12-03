import { Logger } from "@nestjs/common";
import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  MessageBody,
  ConnectedSocket,
  OnGatewayInit,
  OnGatewayConnection,
  OnGatewayDisconnect,
} from "@nestjs/websockets";
import * as jwt from "jsonwebtoken";
import type { Server, Socket } from "socket.io";

function parseCookieValue(cookieHeader: string | undefined, name: string): string | undefined {
  if (!cookieHeader) return undefined;
  const parts = cookieHeader.split(";");
  for (const part of parts) {
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    if (key === name) {
      return decodeURIComponent(part.slice(eqIdx + 1).trim());
    }
  }
  return undefined;
}

function extractTokenFromSocket(socket: Socket): string | undefined {
  const authToken = socket.handshake.auth?.token;
  if (typeof authToken === "string" && authToken.trim()) {
    return authToken.replace(/^Bearer\s+/i, "").trim();
  }

  const headerAuth = socket.handshake.headers?.authorization;
  if (typeof headerAuth === "string" && headerAuth.startsWith("Bearer ")) {
    return headerAuth.slice(7).trim();
  }

  const cookieHeader = socket.handshake.headers?.cookie;
  return (
    parseCookieValue(cookieHeader, "truehive_token") ||
    parseCookieValue(cookieHeader, "truehive_auth_token")
  );
}

@WebSocketGateway({
  namespace: "/realtime",
  cors: {
    origin: true,
    credentials: true,
  },
  transports: ["websocket", "polling"],
  pingInterval: 20000,
  pingTimeout: 10000,
})
export class RealtimeGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect
{
  private readonly logger = new Logger(RealtimeGateway.name);
  private readonly jwtSecret =
    process.env.JWT_SECRET || "truehive-super-secret-jwt-key-change-in-production-2026";

  @WebSocketServer()
  server!: Server;

  private readonly connectedClientIds = new Set<string>();

  afterInit(server: Server) {
    // Authenticate every WebSocket connection on /realtime and bind socket.data.tenantId
    server.use((socket, next) => {
      const token = extractTokenFromSocket(socket);
      if (!token) {
        return next(new Error("Unauthorized: Authentication token missing"));
      }
      try {
        const verifyFn = (jwt as any).verify || (jwt as any).default?.verify;
        const decoded = verifyFn(token, this.jwtSecret) as any;
        if (!decoded?.tenantId && decoded?.role !== "PLATFORM_SUPER_ADMIN") {
          return next(new Error("Unauthorized: Workspace tenant missing in token"));
        }
        socket.data.userId = decoded.id || decoded.sub || null;
        socket.data.tenantId = decoded.tenantId || null;
        socket.data.role = decoded.role || null;
        return next();
      } catch {
        return next(new Error("Unauthorized: Invalid or expired authentication token"));
      }
    });

    this.logger.log("✅ Native Socket.IO WebSocket Gateway initialized on namespace: /realtime (Tenant-Isolated)");
  }

  handleConnection(client: Socket) {
    this.connectedClientIds.add(client.id);
    const tenantId: string | null = client.data?.tenantId || null;
    if (tenantId) {
      const defaultChannels = [
        "presence-live-chat",
        "pos-realtime-stock",
        "marketing-metrics",
        "audit-logs",
      ];
      for (const ch of defaultChannels) {
        client.join(`tenant-${tenantId}-${ch}`);
      }
    }
    this.logger.debug(`🔌 WebSocket client connected: ${client.id} (tenant=${tenantId || "none"})`);
  }

  handleDisconnect(client: Socket) {
    this.connectedClientIds.delete(client.id);
    this.logger.debug(`🔌 WebSocket client disconnected: ${client.id}`);
  }

  private resolveAuthorizedRoom(client: Socket, requestedChannel: string): string | null {
    const trimmed = requestedChannel.trim();
    if (!trimmed) return null;
    const tenantId: string | null = client.data?.tenantId || null;
    if (!tenantId) return null;

    if (trimmed.startsWith("tenant-")) {
      const ownPrefix = `tenant-${tenantId}-`;
      if (trimmed === `tenant-${tenantId}` || trimmed.startsWith(ownPrefix)) {
        return trimmed;
      }
      this.logger.warn(
        `Blocked cross-tenant WS subscribe attempt by ${client.id} (tenant=${tenantId}, requested=${trimmed})`,
      );
      return null;
    }

    return `tenant-${tenantId}-${trimmed}`;
  }

  @SubscribeMessage("subscribe")
  async handleSubscribe(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: string | string[] | { channel?: string; channels?: string[] },
  ) {
    const rawChannels = this.extractChannels(payload);
    const authorizedRooms = rawChannels
      .map((ch) => this.resolveAuthorizedRoom(client, ch))
      .filter((r): r is string => Boolean(r));

    if (authorizedRooms.length > 0) {
      await client.join(authorizedRooms);
      this.logger.debug(`Client ${client.id} joined tenant channels: ${authorizedRooms.join(", ")}`);
    }
    return { subscribed: authorizedRooms };
  }

  @SubscribeMessage("unsubscribe")
  async handleUnsubscribe(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: string | string[] | { channel?: string; channels?: string[] },
  ) {
    const rawChannels = this.extractChannels(payload);
    const authorizedRooms = rawChannels
      .map((ch) => this.resolveAuthorizedRoom(client, ch))
      .filter((r): r is string => Boolean(r));

    for (const room of authorizedRooms) {
      await client.leave(room);
    }
    return { unsubscribed: authorizedRooms };
  }

  private extractChannels(
    payload: string | string[] | { channel?: string; channels?: string[] },
  ): string[] {
    if (!payload) return [];
    if (typeof payload === "string") return [payload];
    if (Array.isArray(payload)) return payload.filter((c) => typeof c === "string" && c.trim());
    if (typeof payload === "object") {
      if (Array.isArray(payload.channels)) {
        return payload.channels.filter((c) => typeof c === "string" && c.trim());
      }
      if (typeof payload.channel === "string" && payload.channel.trim()) {
        return [payload.channel];
      }
    }
    return [];
  }

  emitToChannel(channel: string, event: string, data: any): boolean {
    if (!this.server) {
      return false;
    }
    const payload = {
      ...data,
      _channel: channel,
      _event: event,
      _ts: Date.now(),
    };
    this.server.to(channel).emit(event, payload);
    return true;
  }

  getConnectedCount(): number {
    return this.connectedClientIds.size;
  }
}
