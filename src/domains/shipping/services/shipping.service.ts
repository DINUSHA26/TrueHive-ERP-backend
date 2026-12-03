import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import {
  CourierEnvironment,
  CourierProvider,
  CourierWaybillMode,
  NormalizedShipmentStatus,
  OrderStatus,
  PaymentMethod,
} from "@prisma/client";
import { PrismaService } from "@/infrastructure/database/prisma.service";
import { RealtimeService } from "@/infrastructure/realtime/realtime.service";
import { HotQueryCache } from "@/common/cache/hot-query-cache";
import {
  decryptSecret,
  encryptSecret,
  maskSecret,
} from "@/common/crypto/token-cipher";
import { WhatsappService } from "@/domains/communication-ai/whatsapp/whatsapp.service";
import { CourierFactory } from "../factories/courier.factory";
import {
  BulkShipmentItemResult,
  CourierAuthMethod,
  CourierCredentials,
  CreateShipmentInput,
} from "../interfaces/courier-adapter.interface";
import { LocationSyncService } from "./location-sync.service";

export interface SaveCourierConfigInput {
  provider: CourierProvider;
  displayName?: string;
  isActive?: boolean;
  isDefault?: boolean;
  environment?: CourierEnvironment;
  waybillMode?: CourierWaybillMode;
  authMethod?: CourierAuthMethod;
  apiKey?: string;
  email?: string;
  password?: string;
  apiUser?: string;
  serviceProviderHeader?: string;
  autoSendWhatsApp?: boolean;
  verifyNow?: boolean;
}

export interface DispatchOrderInput {
  orderId: string;
  provider?: CourierProvider;
  waybillMode?: CourierWaybillMode;
  manualWaybillId?: string;
  cityId?: number;
  cityName?: string;
  note?: string;
  codAmount?: number;
}

@Injectable()
export class ShippingService {
  private readonly logger = new Logger(ShippingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly courierFactory: CourierFactory,
    private readonly locationSync: LocationSyncService,
    private readonly realtime: RealtimeService,
    private readonly whatsapp: WhatsappService
  ) {}

  private parseCredentials(encryptedJson: string): CourierCredentials {
    try {
      const decrypted = decryptSecret(encryptedJson);
      return JSON.parse(decrypted);
    } catch {
      return { authMethod: "BEARER_TOKEN" };
    }
  }

  /**
   * Resolves decrypted tenant credentials for a given courier provider.
   */
  async getResolvedTenantConfig(tenantId: string, provider?: CourierProvider) {
    let config;
    if (provider) {
      config = await this.prisma.tenantCourierConfig.findUnique({
        where: { tenantId_provider: { tenantId, provider } },
      });
    } else {
      config = await this.prisma.tenantCourierConfig.findFirst({
        where: { tenantId, isActive: true },
        orderBy: [{ isDefault: "desc" }, { updatedAt: "desc" }],
      });
    }

    if (!config) {
      throw new BadRequestException(
        provider
          ? `${provider} is not configured for your workspace. Please add your credentials in Settings -> Multi-Courier Hub.`
          : "No active courier partner configured. Please connect a courier partner in Settings."
      );
    }

    if (!config.isActive) {
      throw new BadRequestException(
        `${config.provider} integration is currently disabled in Settings.`
      );
    }

    const creds = this.parseCredentials(config.encryptedCredentials);
    if (config.cachedAuthToken && !creds.cachedToken) {
      creds.cachedToken = decryptSecret(config.cachedAuthToken);
    }

    return { config, credentials: creds };
  }

  /**
   * Lists the full Multi-Courier catalog merged with the tenant's saved configurations.
   */
  async getTenantCourierOverview(tenantId: string) {
    return HotQueryCache.getOrCompute(tenantId, "shipping:overview", 25_000, () =>
      this.computeTenantCourierOverview(tenantId)
    );
  }

  private async computeTenantCourierOverview(tenantId: string) {
    const [catalog, savedConfigs, cityCounts] = await Promise.all([
      Promise.resolve(this.courierFactory.getCatalog()),
      this.prisma.tenantCourierConfig.findMany({
        where: { tenantId },
        orderBy: { createdAt: "asc" },
      }),
      this.prisma.courierCityCache.groupBy({
        by: ["provider"],
        _count: { cityId: true },
      }),
    ]);

    const configMap = new Map(savedConfigs.map((c) => [c.provider, c]));
    const cityCountMap = new Map(cityCounts.map((c) => [c.provider, c._count.cityId]));

    const providers = catalog.map((item) => {
      const cfg = configMap.get(item.provider);
      const creds = cfg ? this.parseCredentials(cfg.encryptedCredentials) : null;

      return {
        ...item,
        syncedCityCount: cityCountMap.get(item.provider) || 0,
        config: cfg
          ? {
              id: cfg.id,
              isConfigured: true,
              isActive: cfg.isActive,
              isDefault: cfg.isDefault,
              environment: cfg.environment,
              waybillMode: cfg.waybillMode,
              authMethod: cfg.authMethod,
              email: creds?.email || "",
              hasApiKey: Boolean(creds?.apiKey),
              maskedApiKey: creds?.apiKey ? maskSecret(creds.apiKey) : null,
              hasPassword: Boolean(creds?.password),
              serviceProviderHeader: creds?.serviceProviderHeader || "",
              autoSendWhatsApp: cfg.autoSendWhatsApp,
              lastVerifiedAt: cfg.lastVerifiedAt,
              updatedAt: cfg.updatedAt,
            }
          : {
              isConfigured: false,
              isActive: false,
              isDefault: false,
              environment: CourierEnvironment.PRODUCTION,
              waybillMode: CourierWaybillMode.AUTO,
              authMethod: "BEARER_TOKEN",
              autoSendWhatsApp: true,
            },
      };
    });

    return {
      success: true,
      providers,
      activeCount: savedConfigs.filter((c) => c.isActive).length,
    };
  }

  /**
   * Saves encrypted per-tenant credentials for a courier provider (supports multiple active couriers per shop).
   */
  async saveCourierConfig(tenantId: string, dto: SaveCourierConfigInput) {
    if (!dto.provider) {
      throw new BadRequestException("Courier provider is required.");
    }
    if (!this.courierFactory.isImplemented(dto.provider)) {
      throw new BadRequestException(
        `Adapter for ${dto.provider} is not yet activated.`
      );
    }

    const existing = await this.prisma.tenantCourierConfig.findUnique({
      where: { tenantId_provider: { tenantId, provider: dto.provider } },
    });

    const existingCreds = existing
      ? this.parseCredentials(existing.encryptedCredentials)
      : { authMethod: "BEARER_TOKEN" as CourierAuthMethod };

    const authMethod: CourierAuthMethod =
      dto.authMethod || existingCreds.authMethod || "BEARER_TOKEN";

    const nextApiKey =
      dto.apiKey && !dto.apiKey.includes("•") && !dto.apiKey.includes("****")
        ? dto.apiKey.trim()
        : existingCreds.apiKey;

    const nextPassword =
      dto.password && !dto.password.includes("•") && dto.password !== "********"
        ? dto.password
        : existingCreds.password;

    const nextCreds: CourierCredentials = {
      authMethod,
      apiKey: nextApiKey,
      email: dto.email !== undefined ? dto.email.trim() : existingCreds.email,
      password: nextPassword,
      apiUser: dto.apiUser !== undefined ? dto.apiUser.trim() : existingCreds.apiUser,
      serviceProviderHeader:
        dto.serviceProviderHeader !== undefined
          ? dto.serviceProviderHeader.trim()
          : existingCreds.serviceProviderHeader,
    };

    const environment =
      dto.environment || existing?.environment || CourierEnvironment.PRODUCTION;
    const waybillMode =
      dto.waybillMode || existing?.waybillMode || CourierWaybillMode.AUTO;

    // Optional live authentication verification before/on save
    let verifiedToken: string | undefined;
    let lastVerifiedAt = existing?.lastVerifiedAt || null;
    let verificationMessage: string | undefined;

    if (dto.verifyNow) {
      const adapter = this.courierFactory.getAdapter(dto.provider);
      const authRes = await adapter.authenticate(nextCreds, environment);

      await this.prisma.courierApiLog.create({
        data: {
          tenantId,
          provider: dto.provider,
          action: "AUTH",
          endpoint: authRes.endpoint,
          requestPayload: authRes.requestPayload,
          responseBody: authRes.responseBody,
          httpStatus: authRes.httpStatus,
          isSuccess: authRes.success,
          errorMessage: authRes.success ? null : authRes.message,
          durationMs: authRes.durationMs,
        },
      });

      if (!authRes.success) {
        throw new BadRequestException(
          `Courier authentication failed: ${authRes.message}`
        );
      }

      verifiedToken = authRes.token;
      lastVerifiedAt = new Date();
      verificationMessage = authRes.message;
    }

    const encryptedCredentials = encryptSecret(JSON.stringify(nextCreds));

    // If marking this courier as default, unset default on other couriers of this tenant
    if (dto.isDefault) {
      await this.prisma.tenantCourierConfig.updateMany({
        where: { tenantId, provider: { not: dto.provider } },
        data: { isDefault: false },
      });
    }

    const activeCount = await this.prisma.tenantCourierConfig.count({
      where: { tenantId, isActive: true },
    });

    const saved = await this.prisma.tenantCourierConfig.upsert({
      where: { tenantId_provider: { tenantId, provider: dto.provider } },
      update: {
        ...(dto.displayName !== undefined ? { displayName: dto.displayName } : {}),
        ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
        ...(dto.isDefault !== undefined ? { isDefault: dto.isDefault } : {}),
        environment,
        waybillMode,
        authMethod,
        encryptedCredentials,
        ...(verifiedToken
          ? { cachedAuthToken: encryptSecret(verifiedToken), tokenExpiresAt: null }
          : { cachedAuthToken: null }),
        ...(dto.autoSendWhatsApp !== undefined
          ? { autoSendWhatsApp: dto.autoSendWhatsApp }
          : {}),
        ...(lastVerifiedAt ? { lastVerifiedAt } : {}),
      },
      create: {
        tenantId,
        provider: dto.provider,
        displayName: dto.displayName || this.courierFactory.getAdapter(dto.provider).getCapabilities().displayName,
        isActive: dto.isActive ?? true,
        isDefault: dto.isDefault ?? activeCount === 0,
        environment,
        waybillMode,
        authMethod,
        encryptedCredentials,
        cachedAuthToken: verifiedToken ? encryptSecret(verifiedToken) : null,
        autoSendWhatsApp: dto.autoSendWhatsApp ?? true,
        lastVerifiedAt,
      },
    });

    // If cities aren't cached yet and verification succeeded, sync them automatically
    let citySyncResult: any = null;
    if (dto.verifyNow) {
      const existingCityCount = await this.prisma.courierCityCache.count({
        where: { provider: dto.provider },
      });
      if (existingCityCount === 0) {
        citySyncResult = await this.locationSync
          .syncCitiesFromCourier(
            tenantId,
            dto.provider,
            { ...nextCreds, cachedToken: verifiedToken },
            environment
          )
          .catch(() => null);
      }
    }

    return {
      success: true,
      message:
        verificationMessage ||
        `${saved.displayName || dto.provider} settings saved securely.`,
      citySyncResult,
      overview: await this.getTenantCourierOverview(tenantId),
    };
  }

  async testConnection(tenantId: string, provider: CourierProvider) {
    const { config, credentials } = await this.getResolvedTenantConfig(
      tenantId,
      provider
    );
    const adapter = this.courierFactory.getAdapter(provider);
    const authRes = await adapter.authenticate(credentials, config.environment);

    await this.prisma.courierApiLog.create({
      data: {
        tenantId,
        provider,
        action: "AUTH",
        endpoint: authRes.endpoint,
        requestPayload: authRes.requestPayload,
        responseBody: authRes.responseBody,
        httpStatus: authRes.httpStatus,
        isSuccess: authRes.success,
        errorMessage: authRes.success ? null : authRes.message,
        durationMs: authRes.durationMs,
      },
    });

    if (authRes.success) {
      await this.prisma.tenantCourierConfig.update({
        where: { id: config.id },
        data: {
          lastVerifiedAt: new Date(),
          ...(authRes.token ? { cachedAuthToken: encryptSecret(authRes.token) } : {}),
        },
      });
    }

    return {
      success: authRes.success,
      message: authRes.message,
      environment: config.environment,
    };
  }

  async syncCitiesForTenant(tenantId: string, provider: CourierProvider) {
    const { config, credentials } = await this.getResolvedTenantConfig(
      tenantId,
      provider
    );
    return this.locationSync.syncCitiesFromCourier(
      tenantId,
      provider,
      credentials,
      config.environment
    );
  }

  async removeCourierConfig(tenantId: string, provider: CourierProvider) {
    await this.prisma.tenantCourierConfig.deleteMany({
      where: { tenantId, provider },
    });
    return {
      success: true,
      message: `${provider} disconnected from workspace.`,
      overview: await this.getTenantCourierOverview(tenantId),
    };
  }

  private buildItemDescription(order: any): string {
    if (Array.isArray(order.items) && order.items.length > 0) {
      return order.items
        .map((it: any) => `${it.productName} x${it.quantity}`)
        .join(", ")
        .slice(0, 480);
    }
    return `Order #${order.orderNumber}`;
  }

  private async notifyCustomerDispatched(
    tenantId: string,
    order: any,
    courierDisplayName: string,
    waybillId: string
  ) {
    try {
      if (!order.customerPhone) return;
      const tenant = await this.prisma.tenant.findUnique({
        where: { id: tenantId },
        select: { name: true },
      });
      const shopName = tenant?.name || "Our Store";
      const codNote =
        order.paymentMethod === PaymentMethod.COD
          ? `\nCOD Amount to Pay: Rs. ${(order.codAmount ?? order.totalAmount).toLocaleString()}`
          : `\nPayment Status: ${order.paymentStatus}`;

      const msg =
        `📦 *Order Dispatched — ${shopName}*\n\n` +
        `Hi ${order.customerName},\n` +
        `Your order *#${order.orderNumber}* has been handed over to *${courierDisplayName}*.\n\n` +
        `🔖 *Tracking / Waybill #:* \`${waybillId}\`${codNote}\n` +
        `📍 *Delivery Address:* ${order.shippingAddress || order.deliveryCity || "-"}\n\n` +
        `Thank you for shopping with ${shopName}!`;

      await this.whatsapp.sendMessage(order.customerPhone, msg, tenantId);
    } catch (err: any) {
      this.logger.warn(`WhatsApp dispatch alert skipped: ${err.message}`);
    }
  }

  /**
   * Dispatches a single ERP Order to the selected (or default) courier partner.
   */
  async dispatchSingleOrder(tenantId: string, dto: DispatchOrderInput) {
    const order = await this.prisma.order.findFirst({
      where: { id: dto.orderId, tenantId },
      include: { items: true, customer: true },
    });

    if (!order) {
      throw new NotFoundException("Order not found in your workspace.");
    }

    const { config, credentials } = await this.getResolvedTenantConfig(
      tenantId,
      dto.provider
    );
    const adapter = this.courierFactory.getAdapter(config.provider);
    const caps = adapter.getCapabilities();

    let resolvedCityId = dto.cityId || order.courierCityId || null;
    let resolvedCityName = dto.cityName || order.deliveryCity || null;
    let resolvedDistrictName: string | null = null;

    if (!resolvedCityId && resolvedCityName && caps.requiresNumericCityId) {
      const matched = await this.locationSync.resolveCityByName(
        config.provider,
        resolvedCityName
      );
      if (matched) {
        resolvedCityId = matched.cityId;
        resolvedCityName = matched.cityName;
        resolvedDistrictName = matched.districtName || null;
      }
    }

    const codToCollect =
      dto.codAmount !== undefined
        ? Number(dto.codAmount)
        : order.paymentMethod === PaymentMethod.COD
        ? order.codAmount ?? order.totalAmount
        : 0;

    const input: CreateShipmentInput = {
      orderId: order.id,
      orderNumber: order.orderNumber,
      customerName: order.customerName,
      address: order.shippingAddress || resolvedCityName || "Sri Lanka",
      phonePrimary: order.customerPhone,
      phoneSecondary: order.secondaryPhone,
      description: this.buildItemDescription(order),
      codAmount: codToCollect,
      cityId: resolvedCityId,
      cityName: resolvedCityName,
      districtName: resolvedDistrictName,
      note: dto.note || order.notes,
      waybillMode: dto.waybillMode || config.waybillMode,
      manualWaybillId: dto.manualWaybillId,
    };

    const result = await adapter.createShipment(credentials, config.environment, input);

    await this.prisma.courierApiLog.create({
      data: {
        tenantId,
        provider: config.provider,
        action: "DISPATCH_SINGLE",
        endpoint: result.endpoint,
        requestPayload: result.requestPayload,
        responseBody: result.responseBody,
        httpStatus: result.httpStatus,
        isSuccess: result.success,
        errorMessage: result.errorMessage || null,
        durationMs: result.durationMs,
      },
    });

    if (!result.success || !result.waybillId) {
      throw new BadRequestException(
        result.errorMessage || "Failed to dispatch shipment to courier."
      );
    }

    const shipment = await this.prisma.courierShipment.upsert({
      where: {
        tenantId_provider_waybillId: {
          tenantId,
          provider: config.provider,
          waybillId: result.waybillId,
        },
      },
      update: {
        externalOrderId: result.externalOrderId,
        cityId: resolvedCityId,
        cityName: resolvedCityName,
        districtName: resolvedDistrictName,
        codAmount: codToCollect,
        normalizedStatus: result.normalizedStatus,
        rawStatus: result.rawStatus || "Processing",
        dispatchedAt: new Date(),
      },
      create: {
        tenantId,
        orderId: order.id,
        provider: config.provider,
        waybillId: result.waybillId,
        externalOrderId: result.externalOrderId,
        waybillMode: input.waybillMode || CourierWaybillMode.AUTO,
        environment: config.environment,
        cityId: resolvedCityId,
        cityName: resolvedCityName,
        districtName: resolvedDistrictName,
        codAmount: codToCollect,
        normalizedStatus: result.normalizedStatus,
        rawStatus: result.rawStatus || "Processing",
        dispatchedAt: new Date(),
      },
    });

    const updatedOrder = await this.prisma.order.update({
      where: { id: order.id },
      data: {
        courierPartner: caps.displayName,
        trackingNumber: result.waybillId,
        courierCityId: resolvedCityId,
        deliveryCity: resolvedCityName || order.deliveryCity,
        codAmount: codToCollect,
        status: OrderStatus.READY_TO_SHIP,
        ...(order.paymentMethod === PaymentMethod.COD
          ? { settlementStatus: "AWAITING_COLLECTION" }
          : {}),
      },
      include: { items: true, customer: true, courierShipments: true },
    });

    await this.prisma.orderStatusHistory.create({
      data: {
        orderId: order.id,
        status: OrderStatus.READY_TO_SHIP,
        note: `Dispatched to ${caps.displayName} (${config.environment}). Official Waybill #${result.waybillId}`,
        updatedBy: "Shipping Hub",
      },
    });

    await this.realtime.broadcastStock(
      "order-updated",
      { orderId: order.id, status: OrderStatus.READY_TO_SHIP, trackingNumber: result.waybillId },
      tenantId
    );

    if (config.autoSendWhatsApp) {
      void this.notifyCustomerDispatched(
        tenantId,
        updatedOrder,
        caps.displayName,
        result.waybillId
      );
    }

    return {
      success: true,
      waybillId: result.waybillId,
      courierPartner: caps.displayName,
      shipment,
      order: updatedOrder,
      message: `Dispatched to ${caps.displayName}. Waybill #${result.waybillId} assigned.`,
    };
  }

  /**
   * Bulk dispatches multiple ERP Orders to a courier provider in a single API batch (or fallback loop).
   */
  async dispatchBulkOrders(
    tenantId: string,
    dto: {
      provider?: CourierProvider;
      waybillMode?: CourierWaybillMode;
      items: Array<{
        orderId: string;
        cityId?: number;
        cityName?: string;
        manualWaybillId?: string;
        note?: string;
      }>;
    }
  ) {
    if (!Array.isArray(dto.items) || dto.items.length === 0) {
      throw new BadRequestException("Select at least one order to bulk dispatch.");
    }

    const { config, credentials } = await this.getResolvedTenantConfig(
      tenantId,
      dto.provider
    );
    const adapter = this.courierFactory.getAdapter(config.provider);
    const caps = adapter.getCapabilities();

    const orderIds = dto.items.map((i) => i.orderId);
    const orders = await this.prisma.order.findMany({
      where: { id: { in: orderIds }, tenantId },
      include: { items: true, customer: true },
    });
    const orderMap = new Map(orders.map((o) => [o.id, o]));

    const preparedInputs: CreateShipmentInput[] = [];
    const preErrors: Array<{ orderId: string; orderNumber: string; errorMessage: string }> = [];

    for (const reqItem of dto.items) {
      const order = orderMap.get(reqItem.orderId);
      if (!order) {
        preErrors.push({
          orderId: reqItem.orderId,
          orderNumber: reqItem.orderId,
          errorMessage: "Order not found",
        });
        continue;
      }

      let cityId = reqItem.cityId || order.courierCityId || null;
      let cityName = reqItem.cityName || order.deliveryCity || null;

      if (!cityId && cityName && caps.requiresNumericCityId) {
        const matched = await this.locationSync.resolveCityByName(
          config.provider,
          cityName
        );
        if (matched) {
          cityId = matched.cityId;
          cityName = matched.cityName;
        }
      }

      if (!cityId && caps.requiresNumericCityId && !reqItem.manualWaybillId) {
        preErrors.push({
          orderId: order.id,
          orderNumber: order.orderNumber,
          errorMessage: `No numeric city_id matched for "${cityName || "empty city"}". Select city first.`,
        });
        continue;
      }

      preparedInputs.push({
        orderId: order.id,
        orderNumber: order.orderNumber,
        customerName: order.customerName,
        address: order.shippingAddress || cityName || "Sri Lanka",
        phonePrimary: order.customerPhone,
        phoneSecondary: order.secondaryPhone,
        description: this.buildItemDescription(order),
        codAmount:
          order.paymentMethod === PaymentMethod.COD
            ? order.codAmount ?? order.totalAmount
            : 0,
        cityId,
        cityName,
        note: reqItem.note || order.notes,
        waybillMode: dto.waybillMode || config.waybillMode,
        manualWaybillId: reqItem.manualWaybillId,
      });
    }

    if (preparedInputs.length === 0) {
      throw new BadRequestException(
        preErrors[0]?.errorMessage || "No valid orders ready for dispatch."
      );
    }

    let batchResult: {
      success: boolean;
      items: BulkShipmentItemResult[];
      errorMessage?: string;
    };
    if (adapter.createBulkShipments) {
      batchResult = await adapter.createBulkShipments(
        credentials,
        config.environment,
        preparedInputs
      );
      await this.prisma.courierApiLog.create({
        data: {
          tenantId,
          provider: config.provider,
          action: "DISPATCH_BULK",
          endpoint: (batchResult as any).endpoint || "",
          requestPayload: (batchResult as any).requestPayload,
          responseBody: (batchResult as any).responseBody,
          httpStatus: (batchResult as any).httpStatus,
          isSuccess: batchResult.success,
          errorMessage: batchResult.errorMessage || null,
          durationMs: (batchResult as any).durationMs,
        },
      });
    } else {
      const results: BulkShipmentItemResult[] = [];
      for (const inp of preparedInputs) {
        const r = await adapter.createShipment(credentials, config.environment, inp);
        results.push({
          orderId: inp.orderId,
          orderNumber: inp.orderNumber,
          success: r.success,
          waybillId: r.waybillId,
          externalOrderId: r.externalOrderId,
          rawStatus: r.rawStatus,
          normalizedStatus: r.normalizedStatus,
          errorMessage: r.errorMessage,
        });
      }
      batchResult = {
        success: results.some((r) => r.success),
        items: results,
      };
    }

    const inputMap = new Map(preparedInputs.map((p) => [p.orderId, p]));
    let dispatchedCount = 0;

    for (const resItem of batchResult.items) {
      if (!resItem.success || !resItem.waybillId) continue;
      const inp = inputMap.get(resItem.orderId);
      const order = orderMap.get(resItem.orderId);
      if (!inp || !order) continue;

      await this.prisma.courierShipment.upsert({
        where: {
          tenantId_provider_waybillId: {
            tenantId,
            provider: config.provider,
            waybillId: resItem.waybillId,
          },
        },
        update: {
          externalOrderId: resItem.externalOrderId,
          normalizedStatus: NormalizedShipmentStatus.BOOKED,
          rawStatus: resItem.rawStatus || "Processing",
        },
        create: {
          tenantId,
          orderId: order.id,
          provider: config.provider,
          waybillId: resItem.waybillId,
          externalOrderId: resItem.externalOrderId,
          waybillMode: inp.waybillMode || CourierWaybillMode.AUTO,
          environment: config.environment,
          cityId: inp.cityId ?? null,
          cityName: inp.cityName ?? null,
          codAmount: inp.codAmount,
          normalizedStatus: NormalizedShipmentStatus.BOOKED,
          rawStatus: resItem.rawStatus || "Processing",
        },
      });

      await this.prisma.order.update({
        where: { id: order.id },
        data: {
          courierPartner: caps.displayName,
          trackingNumber: resItem.waybillId,
          courierCityId: inp.cityId ?? order.courierCityId,
          deliveryCity: inp.cityName || order.deliveryCity,
          codAmount: inp.codAmount,
          status: OrderStatus.READY_TO_SHIP,
          ...(order.paymentMethod === PaymentMethod.COD
            ? { settlementStatus: "AWAITING_COLLECTION" }
            : {}),
        },
      });

      await this.prisma.orderStatusHistory.create({
        data: {
          orderId: order.id,
          status: OrderStatus.READY_TO_SHIP,
          note: `Bulk dispatched to ${caps.displayName}. Official Waybill #${resItem.waybillId}`,
          updatedBy: "Shipping Hub",
        },
      });

      dispatchedCount++;

      if (config.autoSendWhatsApp) {
        void this.notifyCustomerDispatched(
          tenantId,
          order,
          caps.displayName,
          resItem.waybillId
        );
      }
    }

    await this.realtime.broadcastStock(
      "order-updated",
      { bulkDispatched: dispatchedCount },
      tenantId
    );

    return {
      success: dispatchedCount > 0,
      dispatchedCount,
      failedCount: dto.items.length - dispatchedCount,
      results: [...batchResult.items, ...preErrors.map((e) => ({ ...e, success: false }))],
      message:
        dispatchedCount > 0
          ? `Successfully dispatched ${dispatchedCount} of ${dto.items.length} orders to ${caps.displayName}.`
          : batchResult.errorMessage || preErrors[0]?.errorMessage || "Bulk dispatch failed.",
    };
  }

  /**
   * Returns complete printable Shipping Label / Waybill payload (Sender Shop info + Order + Waybill Barcode)
   * for single or bulk thermal/A4 label generation inside the ERP.
   */
  async getPrintableWaybillData(tenantId: string, orderIds: string[]) {
    if (!orderIds.length) {
      throw new BadRequestException("At least one order ID is required.");
    }

    const [tenant, orders] = await Promise.all([
      this.prisma.tenant.findUnique({
        where: { id: tenantId },
        select: {
          name: true,
          phone: true,
          email: true,
          address: true,
          city: true,
          district: true,
          logoUrl: true,
        },
      }),
      this.prisma.order.findMany({
        where: { id: { in: orderIds }, tenantId },
        include: {
          items: true,
          courierShipments: {
            orderBy: { createdAt: "desc" },
            take: 1,
          },
        },
        orderBy: { createdAt: "desc" },
      }),
    ]);

    return {
      success: true,
      sender: {
        name: tenant?.name || "Store",
        phone: tenant?.phone || "",
        email: tenant?.email || "",
        address: tenant?.address || "",
        city: tenant?.city || "",
        district: tenant?.district || "",
        logoUrl: tenant?.logoUrl || null,
      },
      labels: orders.map((o) => {
        const latestShipment = o.courierShipments?.[0];
        return {
          orderId: o.id,
          orderNumber: o.orderNumber,
          waybillId: latestShipment?.waybillId || o.trackingNumber || o.barcode,
          courierPartner: o.courierPartner || latestShipment?.provider || "Standard Courier",
          customerName: o.customerName,
          phonePrimary: o.customerPhone,
          phoneSecondary: o.secondaryPhone || "",
          address: o.shippingAddress || o.deliveryCity || "",
          city: latestShipment?.cityName || o.deliveryCity || "",
          district: latestShipment?.districtName || "",
          paymentMethod: o.paymentMethod,
          paymentStatus: o.paymentStatus,
          codAmount:
            o.paymentMethod === PaymentMethod.COD
              ? latestShipment?.codAmount ?? o.codAmount ?? o.totalAmount
              : 0,
          totalAmount: o.totalAmount,
          itemCount: o.items.reduce((s, it) => s + it.quantity, 0),
          description: this.buildItemDescription(o),
          notes: o.notes || "",
          dispatchedAt: latestShipment?.dispatchedAt || o.createdAt,
        };
      }),
    };
  }
}
