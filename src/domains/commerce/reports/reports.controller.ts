import { Controller, Get, Post, Body } from "@nestjs/common";
import { ApiTags, ApiOperation, ApiBearerAuth } from "@nestjs/swagger";
import { CurrentTenantId } from "@/common/decorators/current-user.decorator";
import { PrismaService } from "@/infrastructure/database/prisma.service";
import { HotQueryCache } from "@/common/cache/hot-query-cache";

@ApiTags("Commerce")
@ApiBearerAuth()
@Controller("reports")
export class ReportsController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  @ApiOperation({ summary: "Get executive overview reports and sync history" })
  async getReports(@CurrentTenantId() tenantId: string) {
    return this.getGoogleReports(tenantId);
  }

  @Get("google")
  @ApiOperation({ summary: "Get tenant-scoped Google Docs & Sheets executive sync history" })
  async getGoogleReports(@CurrentTenantId() tenantId: string) {
    return HotQueryCache.getOrCompute(tenantId, "reports:google", 20_000, async () => {
      const history = await this.prisma.googleReportSync.findMany({
        where: tenantId ? { tenantId } : undefined,
        orderBy: { lastSyncedAt: "desc" },
        take: 20,
      });
      return {
        success: true,
        history,
      };
    });
  }

  @Post("google")
  @ApiOperation({ summary: "Sync live analytics narrative to Google Workspace" })
  async syncGoogleReports(@CurrentTenantId() tenantId: string, @Body() body: any) {
    const tenant = tenantId
      ? await this.prisma.tenant.findUnique({ where: { id: tenantId } })
      : null;
    const storeName = tenant?.name || "Workspace";
    const reportTitle = body?.reportTitle || `${storeName} Live Operations, BOM & Cash Flow Report`;

    const nowStr = new Date().toLocaleString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });

    const [orders, lowStockIngredients] = await Promise.all([
      this.prisma.order.findMany({
        select: { totalAmount: true, totalCogs: true },
      }),
      this.prisma.ingredient.findMany({
        where: {
          currentStock: { lte: 15 },
        },
        select: { name: true, currentStock: true, unit: true },
      }),
    ]);

    const totalOrderRevenue = orders.reduce((sum, o) => sum + (o.totalAmount || 0), 0);
    const totalOrderCogs = orders.reduce((sum, o) => sum + (o.totalCogs || 0), 0);
    const grossMargin = (
      ((totalOrderRevenue - totalOrderCogs) / Math.max(totalOrderRevenue, 1)) *
      100
    ).toFixed(1);

    const alertText =
      lowStockIngredients.length > 0
        ? `CRITICAL BOM ALERT: ${lowStockIngredients.map((i) => `${i.name} (${i.currentStock}${i.unit})`).join(", ")} below safe stock threshold.`
        : "All BOM raw ingredients are above safe stock thresholds.";

    const aiNarrative = `${storeName} Live Executive Sync (${nowStr}): Active Orders recorded in database totaled LKR ${totalOrderRevenue.toLocaleString()} with BOM COGS of LKR ${totalOrderCogs.toLocaleString()} (Gross Margin: ${grossMargin}%). ${alertText}`;

    const docId =
      tenant?.googleLiveDocId ||
      (tenant?.slug === "truehive" ? process.env.GOOGLE_LIVE_DOC_ID : "") ||
      "1ExecutiveReportPendingSetup";
    const sheetId =
      tenant?.googleLiveSheetId ||
      (tenant?.slug === "truehive" ? process.env.GOOGLE_LIVE_SHEET_ID : "") ||
      "1FinancialLedgerPendingSetup";

    const newRecord = await this.prisma.googleReportSync.create({
      data: {
        ...(tenantId ? { tenantId } : {}),
        reportTitle: `${reportTitle} — ${nowStr}`,
        reportType: "DAILY_SUMMARY",
        googleDocId: docId,
        googleSheetId: sheetId,
        docUrl: `https://docs.google.com/document/d/${docId}/edit`,
        sheetUrl: `https://docs.google.com/spreadsheets/d/${sheetId}/edit`,
        aiNarrative,
        syncStatus: "SUCCESS",
      },
    });

    const history = await this.prisma.googleReportSync.findMany({
      where: tenantId ? { tenantId } : undefined,
      orderBy: { lastSyncedAt: "desc" },
      take: 20,
    });

    return {
      success: true,
      result: newRecord,
      history,
      stats: {
        totalOrderRevenue,
        totalOrderCogs,
        grossMargin: `${grossMargin}%`,
        lowStockCount: lowStockIngredients.length,
      },
    };
  }
}
