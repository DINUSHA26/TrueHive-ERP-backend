import { BadRequestException, Injectable, Logger } from "@nestjs/common";
import { CourierProvider, PaymentMethod, PaymentStatus } from "@prisma/client";
import { PrismaService } from "@/infrastructure/database/prisma.service";
import { RealtimeService } from "@/infrastructure/realtime/realtime.service";
import { CourierFactory } from "../factories/courier.factory";
import { ShippingService } from "./shipping.service";

export interface BulkSettleCodItemDto {
  orderId: string;
  collectedAmount?: number;
  courierFee?: number;
}

export interface BulkSettleCodDto {
  remittanceRef?: string;
  remittedAt?: string;
  defaultCourierFee?: number;
  notes?: string;
  items: BulkSettleCodItemDto[];
}

export interface CsvSettlementRowInput {
  rowIndex?: number;
  waybillId?: string;
  orderNumber?: string;
  collectedAmount?: number;
  courierFee?: number;
  netAmount?: number;
  remittanceRef?: string;
  settledAt?: string;
}

@Injectable()
export class RemittanceService {
  private readonly logger = new Logger(RemittanceService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly courierFactory: CourierFactory,
    private readonly shippingService: ShippingService,
    private readonly realtime: RealtimeService
  ) {}

  /**
   * Atomically settles multiple COD orders in one bank remittance deposit,
   * updates Order + CourierShipment records, and posts a reconciled CashFlowTransaction.
   */
  async bulkSettleCod(tenantId: string, dto: BulkSettleCodDto) {
    if (!Array.isArray(dto.items) || dto.items.length === 0) {
      throw new BadRequestException("Select at least one COD order to settle.");
    }

    const orderIds = dto.items.map((i) => i.orderId);
    const orders = await this.prisma.order.findMany({
      where: { id: { in: orderIds }, tenantId },
      include: {
        courierShipments: {
          orderBy: { createdAt: "desc" },
          take: 1,
        },
      },
    });

    if (orders.length === 0) {
      throw new BadRequestException("No matching orders found in your workspace.");
    }

    const itemMap = new Map(dto.items.map((i) => [i.orderId, i]));
    const remitRef =
      dto.remittanceRef?.trim() || `REMIT-${Date.now().toString().slice(-6)}`;
    const remitDate = dto.remittedAt ? new Date(dto.remittedAt) : new Date();
    const fallbackFee = Number(dto.defaultCourierFee) || 0;

    const toSettle = orders.filter((o) => o.settlementStatus !== "SETTLED");
    const alreadySettledCount = orders.length - toSettle.length;

    if (toSettle.length === 0) {
      return {
        success: false,
        settledCount: 0,
        alreadySettledCount,
        totalCollected: 0,
        totalCourierFees: 0,
        totalNetRemitted: 0,
        remittanceRef: remitRef,
        message: "All selected orders are already settled.",
      };
    }

    let totalCollected = 0;
    let totalCourierFees = 0;
    let totalNetRemitted = 0;

    await this.prisma.$transaction(async (tx) => {
      for (const order of toSettle) {
        const input = itemMap.get(order.id);
        const collected =
          input?.collectedAmount !== undefined
            ? Number(input.collectedAmount)
            : order.codAmount || order.totalAmount;
        const fee =
          input?.courierFee !== undefined
            ? Number(input.courierFee)
            : order.courierFee || fallbackFee;
        const net = Math.max(0, collected - fee);

        totalCollected += collected;
        totalCourierFees += fee;
        totalNetRemitted += net;

        await tx.order.update({
          where: { id: order.id },
          data: {
            paymentStatus: PaymentStatus.PAID,
            settlementStatus: "SETTLED",
            courierFee: fee,
            remittedAmount: net,
            remittanceRef: remitRef,
            remittedAt: remitDate,
          },
        });

        const latestShipment = order.courierShipments?.[0];
        if (latestShipment) {
          await tx.courierShipment.update({
            where: { id: latestShipment.id },
            data: {
              courierCharge: fee,
              deliveredAt: latestShipment.deliveredAt || remitDate,
            },
          });
        }

        await tx.orderStatusHistory.create({
          data: {
            orderId: order.id,
            status: order.status,
            note: `COD Remittance Settled (${remitRef}): Collected Rs. ${collected.toLocaleString()}, Fee Rs. ${fee.toLocaleString()}, Net Rs. ${net.toLocaleString()}`,
            updatedBy: "Finance",
          },
        });
      }

      const orderNumbersSummary = toSettle
        .slice(0, 5)
        .map((o) => `#${o.orderNumber}`)
        .join(", ");
      const moreSuffix = toSettle.length > 5 ? ` +${toSettle.length - 5} more` : "";
      const txCode =
        toSettle.length === 1
          ? `COD-${toSettle[0].orderNumber}-${Date.now().toString().slice(-4)}`
          : `REMIT-${remitRef.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 12)}-${Date.now()
              .toString()
              .slice(-4)}`;

      await tx.cashFlowTransaction.create({
        data: {
          tenantId,
          transactionCode: txCode,
          amount: totalNetRemitted,
          type: "INCOME",
          category: "COD_REMITTANCE",
          description: `COD Remittance (${toSettle.length} order${
            toSettle.length === 1 ? "" : "s"
          }: ${orderNumbersSummary}${moreSuffix} | Ref: ${remitRef} | Gross: Rs. ${totalCollected.toLocaleString()}, Fees: Rs. ${totalCourierFees.toLocaleString()})`,
          paymentMethod: "BANK_TRANSFER",
          referenceOrderId: toSettle.length === 1 ? toSettle[0].id : null,
          transactionDate: remitDate,
        },
      });
    });

    await this.realtime.broadcastStock(
      "order-updated",
      { bulkSettled: toSettle.length, remittanceRef: remitRef },
      tenantId
    );

    return {
      success: true,
      settledCount: toSettle.length,
      alreadySettledCount,
      totalCollected,
      totalCourierFees,
      totalNetRemitted,
      remittanceRef: remitRef,
      message: `Settled ${toSettle.length} COD order(s). Net Rs. ${totalNetRemitted.toLocaleString()} posted to Cash Flow Ledger (Ref: ${remitRef}).`,
    };
  }

  /**
   * Matches parsed Courier Statement CSV/Excel rows against tenant orders & waybills
   * so the finance user can inspect discrepancies before committing auto-settlement.
   */
  async previewCsvReconciliation(
    tenantId: string,
    rows: CsvSettlementRowInput[]
  ) {
    if (!Array.isArray(rows) || rows.length === 0) {
      throw new BadRequestException("CSV file contains no data rows.");
    }

    const waybills = rows
      .map((r) => r.waybillId?.trim())
      .filter((v): v is string => Boolean(v));
    const orderNumbers = rows
      .map((r) => r.orderNumber?.trim().replace(/^#/, ""))
      .filter((v): v is string => Boolean(v));

    const [shipments, orders] = await Promise.all([
      waybills.length > 0
        ? this.prisma.courierShipment.findMany({
            where: { tenantId, waybillId: { in: waybills } },
            include: { order: true },
          })
        : Promise.resolve([]),
      this.prisma.order.findMany({
        where: {
          tenantId,
          OR: [
            ...(waybills.length > 0 ? [{ trackingNumber: { in: waybills } }] : []),
            ...(orderNumbers.length > 0 ? [{ orderNumber: { in: orderNumbers } }] : []),
          ],
        },
      }),
    ]);

    const byWaybill = new Map<string, any>();
    for (const s of shipments) {
      if (s.order) byWaybill.set(s.waybillId.trim().toLowerCase(), s.order);
    }
    const byOrderNum = new Map<string, any>();
    for (const o of orders) {
      if (o.trackingNumber) {
        const key = o.trackingNumber.trim().toLowerCase();
        if (!byWaybill.has(key)) byWaybill.set(key, o);
      }
      byOrderNum.set(o.orderNumber.trim().toLowerCase(), o);
    }

    const matchedRows = rows.map((row, idx) => {
      const wbKey = row.waybillId?.trim().toLowerCase() || "";
      const ordKey = row.orderNumber?.trim().replace(/^#/, "").toLowerCase() || "";
      const matchedOrder =
        (wbKey ? byWaybill.get(wbKey) : null) ||
        (ordKey ? byOrderNum.get(ordKey) : null) ||
        null;

      if (!matchedOrder) {
        return {
          rowIndex: row.rowIndex ?? idx + 1,
          waybillId: row.waybillId || "",
          orderNumber: row.orderNumber || "",
          matchStatus: "NOT_FOUND" as const,
          reason: "No matching Waybill ID or Order # in workspace",
        };
      }

      if (matchedOrder.settlementStatus === "SETTLED") {
        return {
          rowIndex: row.rowIndex ?? idx + 1,
          orderId: matchedOrder.id,
          orderNumber: matchedOrder.orderNumber,
          waybillId: matchedOrder.trackingNumber || row.waybillId || "",
          customerName: matchedOrder.customerName,
          matchStatus: "ALREADY_SETTLED" as const,
          reason: `Already settled (${matchedOrder.remittanceRef || "Paid"})`,
          expectedCod: matchedOrder.codAmount || matchedOrder.totalAmount,
          collectedAmount: Number(row.collectedAmount) || 0,
          courierFee: Number(row.courierFee) || 0,
          netAmount: Number(row.netAmount) || 0,
        };
      }

      if (matchedOrder.paymentMethod !== PaymentMethod.COD) {
        return {
          rowIndex: row.rowIndex ?? idx + 1,
          orderId: matchedOrder.id,
          orderNumber: matchedOrder.orderNumber,
          waybillId: matchedOrder.trackingNumber || row.waybillId || "",
          customerName: matchedOrder.customerName,
          matchStatus: "NOT_COD" as const,
          reason: `Order payment method is ${matchedOrder.paymentMethod} (not COD)`,
        };
      }

      const expectedCod = matchedOrder.codAmount || matchedOrder.totalAmount;
      let collected = Number(row.collectedAmount);
      let fee = Number(row.courierFee);
      let net = Number(row.netAmount);

      if (!Number.isFinite(collected) || collected <= 0) {
        collected =
          Number.isFinite(net) && net > 0
            ? net + (Number.isFinite(fee) && fee >= 0 ? fee : 0)
            : expectedCod;
      }
      if (!Number.isFinite(fee) || fee < 0) {
        fee =
          Number.isFinite(net) && net > 0 && collected >= net
            ? collected - net
            : 350;
      }
      if (!Number.isFinite(net) || net <= 0) {
        net = Math.max(0, collected - fee);
      }

      const hasDiscrepancy = Math.abs(collected - expectedCod) > 1;

      return {
        rowIndex: row.rowIndex ?? idx + 1,
        orderId: matchedOrder.id,
        orderNumber: matchedOrder.orderNumber,
        waybillId: matchedOrder.trackingNumber || row.waybillId || "",
        customerName: matchedOrder.customerName,
        courierPartner: matchedOrder.courierPartner,
        matchStatus: "READY_TO_SETTLE" as const,
        expectedCod,
        collectedAmount: collected,
        courierFee: fee,
        netAmount: net,
        remittanceRef: row.remittanceRef || "",
        hasDiscrepancy,
        reason: hasDiscrepancy
          ? `Collected Rs. ${collected.toLocaleString()} vs Expected Rs. ${expectedCod.toLocaleString()}`
          : "Exact match ready to settle",
      };
    });

    const readyItems = matchedRows.filter((r) => r.matchStatus === "READY_TO_SETTLE");

    return {
      success: true,
      summary: {
        totalRows: rows.length,
        readyCount: readyItems.length,
        alreadySettledCount: matchedRows.filter((r) => r.matchStatus === "ALREADY_SETTLED")
          .length,
        notFoundCount: matchedRows.filter((r) => r.matchStatus === "NOT_FOUND").length,
        discrepancyCount: readyItems.filter((r) => (r as any).hasDiscrepancy).length,
        totalNetRemittance: readyItems.reduce(
          (sum, r) => sum + ((r as any).netAmount || 0),
          0
        ),
      },
      rows: matchedRows,
    };
  }

  /**
   * Phase 2 Auto-Remittance Adapter Hook:
   * Automatically fetches settlement statements from courier adapters that support
   * `supportsAutoRemittance: true` and settles matching COD orders.
   */
  async syncAutoRemittances(tenantId: string, provider?: CourierProvider) {
    const configs = await this.prisma.tenantCourierConfig.findMany({
      where: {
        tenantId,
        isActive: true,
        ...(provider ? { provider } : {}),
      },
    });

    if (configs.length === 0) {
      throw new BadRequestException("No active courier integrations configured.");
    }

    const results: any[] = [];
    let totalSettled = 0;

    for (const cfg of configs) {
      if (!this.courierFactory.isImplemented(cfg.provider)) continue;
      const adapter = this.courierFactory.getAdapter(cfg.provider);
      const caps = adapter.getCapabilities();

      if (!caps.supportsAutoRemittance || !adapter.fetchSettlements) {
        results.push({
          provider: cfg.provider,
          displayName: caps.displayName,
          supported: false,
          settledCount: 0,
          message: `${caps.displayName} API does not expose an automated bank remittance endpoint. Use Bulk Settle or Courier CSV Upload.`,
        });
        continue;
      }

      const { credentials } = await this.shippingService.getResolvedTenantConfig(
        tenantId,
        cfg.provider
      );
      const syncRes = await adapter.fetchSettlements(credentials, cfg.environment);

      await this.prisma.courierApiLog.create({
        data: {
          tenantId,
          provider: cfg.provider,
          action: "REMITTANCE_SYNC",
          endpoint: syncRes.endpoint,
          requestPayload: syncRes.requestPayload,
          responseBody: syncRes.responseBody,
          httpStatus: syncRes.httpStatus,
          isSuccess: syncRes.success,
          errorMessage: syncRes.errorMessage || null,
          durationMs: syncRes.durationMs,
        },
      });

      let providerSettledCount = 0;
      if (syncRes.success && syncRes.records.length > 0) {
        const preview = await this.previewCsvReconciliation(
          tenantId,
          syncRes.records.map((r, i) => ({
            rowIndex: i + 1,
            waybillId: r.waybillId,
            orderNumber: r.orderNumber,
            collectedAmount: r.collectedAmount,
            courierFee: r.courierFee,
            netAmount: r.netAmount,
            remittanceRef: r.remittanceRef,
            settledAt: r.settledAt,
          }))
        );

        const ready = preview.rows.filter((r) => r.matchStatus === "READY_TO_SETTLE");
        if (ready.length > 0) {
          const batchRef =
            syncRes.records[0]?.remittanceRef ||
            `AUTO-${cfg.provider}-${Date.now().toString().slice(-4)}`;
          const settled = await this.bulkSettleCod(tenantId, {
            remittanceRef: batchRef,
            items: ready.map((r: any) => ({
              orderId: r.orderId,
              collectedAmount: r.collectedAmount,
              courierFee: r.courierFee,
            })),
          });
          providerSettledCount = settled.settledCount;
          totalSettled += settled.settledCount;
        }
      }

      results.push({
        provider: cfg.provider,
        displayName: caps.displayName,
        supported: true,
        settledCount: providerSettledCount,
        message: syncRes.success
          ? `Checked ${syncRes.records.length} settlement records from ${caps.displayName}.`
          : syncRes.errorMessage || "Sync failed",
      });
    }

    return {
      success: true,
      totalSettled,
      results,
      message:
        totalSettled > 0
          ? `Automatically reconciled and settled ${totalSettled} COD order(s).`
          : results[0]?.message || "Auto-remittance check completed.",
    };
  }
}
