import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from "@nestjs/common";
import {
  CourierProvider,
  NormalizedShipmentStatus,
  OrderStatus,
  PaymentMethod,
} from "@prisma/client";
import { PrismaService } from "@/infrastructure/database/prisma.service";
import { TenantContext } from "@/common/context/tenant-context";
import { RealtimeService } from "@/infrastructure/realtime/realtime.service";
import { WhatsappService } from "@/domains/communication-ai/whatsapp/whatsapp.service";
import { CourierFactory } from "../factories/courier.factory";
import { ShippingService } from "./shipping.service";
import { mapCourierStatusToOrderStatus } from "../utils/status-normalizer";

@Injectable()
export class TrackingService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TrackingService.name);
  private pollIntervalHandle: NodeJS.Timeout | null = null;
  private isBackgroundSyncRunning = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly courierFactory: CourierFactory,
    private readonly shippingService: ShippingService,
    private readonly realtime: RealtimeService,
    private readonly whatsapp: WhatsappService
  ) {}

  onModuleInit() {
    // Automatically sync active courier shipments every 15 minutes so ERP Fulfillment Status
    // stays aligned with the courier's live status even for non-webhook providers (like Trans Express).
    this.pollIntervalHandle = setInterval(() => {
      void this.runBackgroundTrackingSync();
    }, 15 * 60 * 1000);
  }

  onModuleDestroy() {
    if (this.pollIntervalHandle) {
      clearInterval(this.pollIntervalHandle);
      this.pollIntervalHandle = null;
    }
  }

  private async runBackgroundTrackingSync() {
    if (this.isBackgroundSyncRunning) return;
    this.isBackgroundSyncRunning = true;
    try {
      const dueShipments = await TenantContext.runUnscoped(() =>
        this.prisma.courierShipment.findMany({
          where: {
            normalizedStatus: {
              in: [
                NormalizedShipmentStatus.PENDING,
                NormalizedShipmentStatus.BOOKED,
                NormalizedShipmentStatus.PICKED_UP,
                NormalizedShipmentStatus.IN_TRANSIT,
                NormalizedShipmentStatus.OUT_FOR_DELIVERY,
                NormalizedShipmentStatus.DELIVERY_FAILED,
              ],
            },
          },
          orderBy: { lastSyncedAt: "asc" },
          take: 20,
          select: { id: true, tenantId: true, orderId: true, waybillId: true },
        })
      );

      for (const s of dueShipments) {
        try {
          await TenantContext.run({ tenantId: s.tenantId }, () =>
            this.trackOrder(s.tenantId, s.orderId)
          );
          await new Promise((r) => setTimeout(r, 1100)); // Respect 60 req/min rate limits
        } catch (err: any) {
          this.logger.warn(
            `Background tracking sync failed for ${s.waybillId}: ${err.message}`
          );
        }
      }
    } catch (err: any) {
      this.logger.warn(`Background tracking loop error: ${err.message}`);
    } finally {
      this.isBackgroundSyncRunning = false;
    }
  }

  /**
   * Syncs live courier tracking status & timeline for a single ERP order.
   */
  async trackOrder(tenantId: string, orderId: string) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, tenantId },
      include: {
        courierShipments: {
          orderBy: { createdAt: "desc" },
          take: 1,
        },
      },
    });

    if (!order) {
      throw new NotFoundException("Order not found.");
    }

    const shipment = order.courierShipments?.[0];
    const waybillId = shipment?.waybillId || order.trackingNumber;

    if (!waybillId) {
      throw new BadRequestException(
        "This order has not been assigned a waybill / tracking number yet."
      );
    }

    const provider = shipment?.provider || CourierProvider.TRANS_EXPRESS;
    const { config, credentials } = await this.shippingService.getResolvedTenantConfig(
      tenantId,
      provider
    );
    const adapter = this.courierFactory.getAdapter(provider);

    const trackRes = await adapter.trackShipment(
      credentials,
      config.environment,
      waybillId
    );

    await this.prisma.courierApiLog.create({
      data: {
        tenantId,
        provider,
        action: "TRACKING",
        endpoint: trackRes.endpoint,
        requestPayload: trackRes.requestPayload,
        responseBody: trackRes.responseBody,
        httpStatus: trackRes.httpStatus,
        isSuccess: trackRes.success,
        errorMessage: trackRes.errorMessage || null,
        durationMs: trackRes.durationMs,
      },
    });

    if (!trackRes.success) {
      throw new BadRequestException(
        trackRes.errorMessage || `Unable to fetch tracking for waybill ${waybillId}`
      );
    }

    const previousNormalized = shipment?.normalizedStatus;
    const updatedShipment = shipment
      ? await this.prisma.courierShipment.update({
          where: { id: shipment.id },
          data: {
            normalizedStatus: trackRes.normalizedStatus,
            rawStatus: trackRes.rawStatus,
            statusHistoryJson: trackRes.history as any,
            weightGrams: trackRes.weightGrams ?? shipment.weightGrams,
            cityName: trackRes.customerCity || shipment.cityName,
            districtName: trackRes.customerDistrict || shipment.districtName,
            deliveredAt:
              trackRes.normalizedStatus === NormalizedShipmentStatus.DELIVERED
                ? trackRes.completedDate
                  ? new Date(trackRes.completedDate)
                  : new Date()
                : shipment.deliveredAt,
            lastSyncedAt: new Date(),
          },
        })
      : await this.prisma.courierShipment.create({
          data: {
            tenantId,
            orderId: order.id,
            provider,
            waybillId,
            normalizedStatus: trackRes.normalizedStatus,
            rawStatus: trackRes.rawStatus,
            statusHistoryJson: trackRes.history as any,
            weightGrams: trackRes.weightGrams ?? null,
            cityName: trackRes.customerCity || order.deliveryCity,
            districtName: trackRes.customerDistrict || null,
            lastSyncedAt: new Date(),
          },
        });

    const mappedOrderStatus = mapCourierStatusToOrderStatus(trackRes.normalizedStatus);
    const statusChanged =
      previousNormalized !== trackRes.normalizedStatus ||
      (mappedOrderStatus && order.status !== mappedOrderStatus);

    if (mappedOrderStatus && order.status !== mappedOrderStatus) {
      await this.prisma.order.update({
        where: { id: order.id },
        data: {
          status: mappedOrderStatus,
          ...(mappedOrderStatus === OrderStatus.DELIVERED &&
          order.paymentMethod === PaymentMethod.COD &&
          order.settlementStatus !== "SETTLED"
            ? { settlementStatus: "AWAITING_REMITTANCE" }
            : {}),
        },
      });
    }

    if (statusChanged) {
      await this.prisma.orderStatusHistory.create({
        data: {
          orderId: order.id,
          status: mappedOrderStatus || order.status,
          note: `${adapter.getCapabilities().displayName} tracking sync: "${trackRes.rawStatus}" (Waybill #${waybillId})`,
          updatedBy: "Courier Sync",
        },
      });

      await this.realtime.broadcastStock(
        "order-updated",
        {
          orderId: order.id,
          status: mappedOrderStatus || order.status,
          waybillId,
        },
        tenantId
      );

      // Send customer WhatsApp milestone alert on key transitions
      if (
        config.autoSendWhatsApp &&
        order.customerPhone &&
        (trackRes.normalizedStatus === NormalizedShipmentStatus.OUT_FOR_DELIVERY ||
          trackRes.normalizedStatus === NormalizedShipmentStatus.DELIVERED ||
          trackRes.normalizedStatus === NormalizedShipmentStatus.DELIVERY_FAILED)
      ) {
        void this.sendTrackingMilestoneWhatsApp(
          tenantId,
          order,
          adapter.getCapabilities().displayName,
          waybillId,
          trackRes.normalizedStatus,
          trackRes.rawStatus
        );
      }
    }

    return {
      success: true,
      shipment: updatedShipment,
      tracking: trackRes,
      mappedOrderStatus,
    };
  }

  private async sendTrackingMilestoneWhatsApp(
    tenantId: string,
    order: any,
    courierName: string,
    waybillId: string,
    status: NormalizedShipmentStatus,
    rawStatus: string
  ) {
    try {
      const tenant = await this.prisma.tenant.findUnique({
        where: { id: tenantId },
        select: { name: true },
      });
      const shopName = tenant?.name || "Our Store";
      let headline = "🚚 Delivery Update";
      if (status === NormalizedShipmentStatus.OUT_FOR_DELIVERY) {
        headline = "🛵 Out for Delivery Today!";
      } else if (status === NormalizedShipmentStatus.DELIVERED) {
        headline = "✅ Order Delivered Successfully!";
      } else if (status === NormalizedShipmentStatus.DELIVERY_FAILED) {
        headline = "⚠️ Delivery Attempt Unsuccessful";
      }

      const msg =
        `${headline}\n\n` +
        `Hi ${order.customerName},\n` +
        `Your *${shopName}* order *#${order.orderNumber}* (${courierName} — Waybill \`${waybillId}\`) status is now: *${rawStatus}*.\n` +
        (status === NormalizedShipmentStatus.DELIVERY_FAILED
          ? `Please keep your phone reachable for the courier rider's next delivery attempt.`
          : `Thank you for choosing ${shopName}!`);

      await this.whatsapp.sendMessage(order.customerPhone, msg, tenantId);
    } catch (err: any) {
      this.logger.warn(`Tracking WhatsApp alert skipped: ${err.message}`);
    }
  }

  /**
   * Batch syncs all active in-flight courier shipments for a tenant (rate-limit safe).
   */
  async syncAllActiveShipments(tenantId: string, provider?: CourierProvider) {
    const activeShipments = await this.prisma.courierShipment.findMany({
      where: {
        tenantId,
        ...(provider ? { provider } : {}),
        normalizedStatus: {
          in: [
            NormalizedShipmentStatus.PENDING,
            NormalizedShipmentStatus.BOOKED,
            NormalizedShipmentStatus.PICKED_UP,
            NormalizedShipmentStatus.IN_TRANSIT,
            NormalizedShipmentStatus.OUT_FOR_DELIVERY,
            NormalizedShipmentStatus.DELIVERY_FAILED,
            NormalizedShipmentStatus.RETURNED_TO_CLIENT,
          ],
        },
      },
      orderBy: { lastSyncedAt: "asc" },
      take: 30, // Keep safely within 60 req/min rate limits per run
    });

    let synced = 0;
    let failed = 0;
    const updates: any[] = [];

    for (const s of activeShipments) {
      try {
        const res = await this.trackOrder(tenantId, s.orderId);
        synced++;
        updates.push({
          orderId: s.orderId,
          waybillId: s.waybillId,
          status: res.shipment.normalizedStatus,
          rawStatus: res.shipment.rawStatus,
        });
      } catch (err: any) {
        failed++;
        this.logger.warn(`Sync failed for waybill ${s.waybillId}: ${err.message}`);
      }
    }

    return {
      success: true,
      totalChecked: activeShipments.length,
      synced,
      failed,
      updates,
      message: `Synced ${synced} active shipment(s)${failed > 0 ? `, ${failed} failed` : ""}.`,
    };
  }

  /**
   * Acknowledges receipt of returned courier parcels and optionally restores stock to inventory.
   */
  async acknowledgeReturnReceived(
    tenantId: string,
    waybillIds: string[],
    provider?: CourierProvider,
    restoreStock = true
  ) {
    const cleanIds = waybillIds.map((w) => w.trim()).filter(Boolean);
    if (cleanIds.length === 0) {
      throw new BadRequestException("Provide at least one waybill ID.");
    }

    const shipments = await this.prisma.courierShipment.findMany({
      where: {
        tenantId,
        waybillId: { in: cleanIds },
        ...(provider ? { provider } : {}),
      },
      include: {
        order: { include: { items: true } },
      },
    });

    const targetProvider =
      provider || shipments[0]?.provider || CourierProvider.TRANS_EXPRESS;
    const { config, credentials } = await this.shippingService.getResolvedTenantConfig(
      tenantId,
      targetProvider
    );
    const adapter = this.courierFactory.getAdapter(targetProvider);

    let apiResult: any = {
      success: true,
      message: "Marked returned locally.",
      results: cleanIds.map((id) => ({ waybillId: id, success: true, message: "Marked" })),
    };

    if (adapter.markReturnReceived) {
      apiResult = await adapter.markReturnReceived(
        credentials,
        config.environment,
        cleanIds
      );
      await this.prisma.courierApiLog.create({
        data: {
          tenantId,
          provider: targetProvider,
          action: "RETURN_RECEIVE",
          endpoint: apiResult.endpoint,
          requestPayload: apiResult.requestPayload,
          responseBody: apiResult.responseBody,
          httpStatus: apiResult.httpStatus,
          isSuccess: apiResult.success,
          errorMessage: apiResult.success ? null : apiResult.message,
          durationMs: apiResult.durationMs,
        },
      });
    }

    let restoredItemsCount = 0;

    for (const s of shipments) {
      const entry = apiResult.results?.find((r: any) => r.waybillId === s.waybillId);
      if (entry && !entry.success && adapter.markReturnReceived) continue;

      const alreadyReturnReceived =
        s.normalizedStatus === NormalizedShipmentStatus.RETURN_RECEIVED ||
        s.order?.status === OrderStatus.RETURNED;

      await this.prisma.$transaction(async (tx) => {
        await tx.courierShipment.update({
          where: { id: s.id },
          data: {
            normalizedStatus: NormalizedShipmentStatus.RETURN_RECEIVED,
            rawStatus: "Received by Client",
            returnReceivedAt: new Date(),
            lastSyncedAt: new Date(),
          },
        });

        if (s.order) {
          await tx.order.update({
            where: { id: s.order.id },
            data: {
              status: OrderStatus.RETURNED,
              settlementStatus: "NOT_DUE",
            },
          });

          await tx.orderStatusHistory.create({
            data: {
              orderId: s.order.id,
              status: OrderStatus.RETURNED,
              note: `Return parcel received back from ${adapter.getCapabilities().displayName} (Waybill #${s.waybillId})${
                restoreStock && !alreadyReturnReceived ? " — Stock restored to inventory." : ""
              }`,
              updatedBy: "Returns Hub",
            },
          });

          if (restoreStock && !alreadyReturnReceived) {
            const affectedParents = new Set<string>();
            for (const item of s.order.items) {
              if (!item.productId) continue;
              const matchedVar = item.variantId
                ? await tx.productVariant.findUnique({ where: { id: item.variantId } })
                : item.sku
                ? await tx.productVariant.findFirst({
                    where: { productId: item.productId, sku: item.sku },
                  })
                : null;

              if (matchedVar) {
                await tx.productVariant.update({
                  where: { id: matchedVar.id },
                  data: { currentStock: { increment: item.quantity } },
                });
                affectedParents.add(item.productId);
                restoredItemsCount++;
              } else {
                await tx.product.update({
                  where: { id: item.productId },
                  data: { currentStock: { increment: item.quantity } },
                });
                restoredItemsCount++;
              }
            }

            for (const parentId of affectedParents) {
              const allVars = await tx.productVariant.findMany({
                where: { productId: parentId },
                select: { currentStock: true },
              });
              const totalVarStock = allVars.reduce(
                (acc, v) => acc + Math.max(0, v.currentStock),
                0
              );
              await tx.product.update({
                where: { id: parentId },
                data: { currentStock: totalVarStock },
              });
            }
          }
        }
      });
    }

    if (restoredItemsCount > 0) {
      await this.realtime.broadcastStock(
        "stock-updated",
        { returnedRestocked: true },
        tenantId
      );
    }

    await this.realtime.broadcastStock("order-updated", { returned: cleanIds }, tenantId);

    return {
      success: apiResult.success,
      message: apiResult.message,
      results: apiResult.results,
      restockedItemsCount: restoredItemsCount,
    };
  }

  async getRecentApiLogs(tenantId: string, provider?: CourierProvider) {
    return this.prisma.courierApiLog.findMany({
      where: {
        tenantId,
        ...(provider ? { provider } : {}),
      },
      orderBy: { createdAt: "desc" },
      take: 50,
    });
  }
}
