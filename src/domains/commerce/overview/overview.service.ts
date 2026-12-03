import { Injectable } from "@nestjs/common";
import { PrismaService } from "@/infrastructure/database/prisma.service";
import { TenantContext } from "@/common/context/tenant-context";
import { HotQueryCache } from "@/common/cache/hot-query-cache";

@Injectable()
export class OverviewService {
  constructor(private readonly prisma: PrismaService) {}

  async getOverviewStats() {
    const tenantId = TenantContext.getTenantId();
    return HotQueryCache.getOrCompute(tenantId, "overview", 20_000, () =>
      this.computeOverviewStats(tenantId)
    );
  }

  private async computeOverviewStats(tenantId: string | null | undefined) {
    // Collapse 10 separate COUNT/SUM/AVG roundtrips into 1 fast PostgreSQL query
    const metricsPromise = tenantId
      ? this.prisma.$queryRaw<any[]>`
          SELECT
            (SELECT COUNT(*)::int FROM "Order" WHERE "tenantId" = ${tenantId}) AS "totalOrders",
            (SELECT COALESCE(SUM("totalAmount"), 0)::float FROM "Order" WHERE "tenantId" = ${tenantId}) AS "totalRevenue",
            (SELECT COALESCE(SUM("totalCogs"), 0)::float FROM "Order" WHERE "tenantId" = ${tenantId}) AS "totalCogs",
            (SELECT COALESCE(AVG("totalAmount"), 0)::float FROM "Order" WHERE "tenantId" = ${tenantId}) AS "avgOrder",
            (SELECT COUNT(*)::int FROM "Order" WHERE "tenantId" = ${tenantId} AND "status" = 'PENDING') AS "pendingOrdersCount",
            (SELECT COUNT(*)::int FROM "Product" WHERE "tenantId" = ${tenantId}) AS "totalProducts",
            (SELECT COUNT(*)::int FROM "Product" WHERE "tenantId" = ${tenantId} AND "currentStock" <= 10) AS "lowStockCount",
            (SELECT COUNT(*)::int FROM "Customer" WHERE "tenantId" = ${tenantId}) AS "totalCustomers",
            (SELECT COUNT(*)::int FROM "Lead" WHERE "tenantId" = ${tenantId}) AS "totalLeads",
            (SELECT COALESCE(SUM("unreadCount"), 0)::int FROM "ChatRoom" WHERE "tenantId" = ${tenantId}) AS "unreadChats",
            (SELECT COUNT(*)::int FROM "ChatRoom" WHERE "tenantId" = ${tenantId} AND "isAiActive" = false) AS "escalatedChats"
        `
      : this.prisma.$queryRaw<any[]>`
          SELECT
            (SELECT COUNT(*)::int FROM "Order") AS "totalOrders",
            (SELECT COALESCE(SUM("totalAmount"), 0)::float FROM "Order") AS "totalRevenue",
            (SELECT COALESCE(SUM("totalCogs"), 0)::float FROM "Order") AS "totalCogs",
            (SELECT COALESCE(AVG("totalAmount"), 0)::float FROM "Order") AS "avgOrder",
            (SELECT COUNT(*)::int FROM "Order" WHERE "status" = 'PENDING') AS "pendingOrdersCount",
            (SELECT COUNT(*)::int FROM "Product") AS "totalProducts",
            (SELECT COUNT(*)::int FROM "Product" WHERE "currentStock" <= 10) AS "lowStockCount",
            (SELECT COUNT(*)::int FROM "Customer") AS "totalCustomers",
            (SELECT COUNT(*)::int FROM "Lead") AS "totalLeads",
            (SELECT COALESCE(SUM("unreadCount"), 0)::int FROM "ChatRoom") AS "unreadChats",
            (SELECT COUNT(*)::int FROM "ChatRoom" WHERE "isAiActive" = false) AS "escalatedChats"
        `;

    const [metricsRows, recentOrders, topProducts] = await Promise.all([
      metricsPromise,
      this.prisma.order.findMany({
        take: 6,
        orderBy: { createdAt: "desc" },
        include: { items: true },
      }),
      this.prisma.product.findMany({
        take: 5,
        orderBy: { currentStock: "asc" },
        select: {
          id: true,
          name: true,
          sku: true,
          barcode: true,
          currentStock: true,
          reorderLevel: true,
          sellingPrice: true,
          unit: true,
          imageUrl: true,
        },
      }),
    ]);

    const m = metricsRows?.[0] || {};

    return {
      success: true,
      stats: {
        totalRevenue: Number(m.totalRevenue || 0),
        totalCogs: Number(m.totalCogs || 0),
        totalOrders: Number(m.totalOrders || 0),
        pendingOrdersCount: Number(m.pendingOrdersCount || 0),
        avgOrder: Math.round(Number(m.avgOrder || 0)),
        totalProducts: Number(m.totalProducts || 0),
        lowStockCount: Number(m.lowStockCount || 0),
        totalCustomers: Number(m.totalCustomers || 0),
        totalLeads: Number(m.totalLeads || 0),
        unreadChats: Number(m.unreadChats || 0),
        escalatedChats: Number(m.escalatedChats || 0),
      },
      recentOrders,
      topProducts,
    };
  }
}
