import { Injectable, Logger } from "@nestjs/common";
import {
  CourierEnvironment,
  CourierProvider,
  CourierWaybillMode,
  NormalizedShipmentStatus,
} from "@prisma/client";
import {
  AuthVerificationResult,
  BulkShipmentItemResult,
  BulkShipmentResult,
  CourierCapabilities,
  CourierCityRecord,
  CourierCredentials,
  CreateShipmentInput,
  CreateShipmentResult,
  ICourierAdapter,
  ReturnAckResult,
  ShipmentCallMeta,
  TrackingResult,
} from "../interfaces/courier-adapter.interface";
import {
  formatLocalSriLankaPhone,
  normalizeCourierStatus,
} from "../utils/status-normalizer";

@Injectable()
export class TransExpressAdapter implements ICourierAdapter {
  readonly provider = CourierProvider.TRANS_EXPRESS;
  private readonly logger = new Logger(TransExpressAdapter.name);

  private getBaseUrl(environment: CourierEnvironment): string {
    return environment === CourierEnvironment.STAGING
      ? "https://v1-cod-staging.transex.parallaxtec.dev/api"
      : "https://portal.transexpress.lk/api";
  }

  getCapabilities(): CourierCapabilities {
    return {
      provider: CourierProvider.TRANS_EXPRESS,
      displayName: "Trans Express",
      description:
        "Sri Lanka island-wide COD & express courier (V1 REST API: Auto/Manual Waybills, Bulk Dispatch, City Sync, Live Tracking & Returns).",
      supportsStaging: true,
      supportsAutoWaybill: true,
      supportsManualWaybill: true,
      supportsBulkUpload: true,
      supportsTracking: true,
      supportsReturnAck: true,
      supportsCancelShipment: false,
      supportsRateQuote: false,
      supportsWebhooks: false,
      supportsNativeLabelPdf: false,
      supportsAutoRemittance: false,
      requiresNumericCityId: true,
      rateLimitPerMinute: 60,
      supportedAuthMethods: ["BEARER_TOKEN", "LOGIN_CREDENTIALS"],
      portalUrl: "https://portal.transexpress.lk",
    };
  }

  /**
   * Resolves a valid Bearer token using either the configured static Production API key,
   * an existing cached token, or by calling POST /login/client.
   */
  private async resolveBearerToken(
    credentials: CourierCredentials,
    environment: CourierEnvironment
  ): Promise<{ token: string; freshlyFetched: boolean }> {
    if (credentials.authMethod === "BEARER_TOKEN" && credentials.apiKey?.trim()) {
      return { token: credentials.apiKey.trim(), freshlyFetched: false };
    }
    if (credentials.cachedToken?.trim()) {
      return { token: credentials.cachedToken.trim(), freshlyFetched: false };
    }
    if (credentials.email && credentials.password) {
      const authRes = await this.loginClient(
        credentials.email,
        credentials.password,
        environment
      );
      if (authRes.success && authRes.token) {
        return { token: authRes.token, freshlyFetched: true };
      }
      throw new Error(authRes.message || "Trans Express login failed");
    }
    throw new Error(
      "Missing Trans Express credentials: provide a Production Bearer API Key or Client Email & Password."
    );
  }

  private async loginClient(
    email: string,
    password: string,
    environment: CourierEnvironment
  ): Promise<AuthVerificationResult> {
    const endpoint = `${this.getBaseUrl(environment)}/login/client`;
    const started = Date.now();
    const payload = { email: email.trim(), password };

    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });

    const data: any = await res.json().catch(() => ({}));
    const durationMs = Date.now() - started;

    if (!res.ok || !data?.token) {
      return {
        success: false,
        message: data?.error || data?.message || `Login rejected (${res.status})`,
        endpoint,
        requestPayload: { email: email.trim(), password: "***" },
        responseBody: data,
        httpStatus: res.status,
        durationMs,
      };
    }

    return {
      success: true,
      token: data.token,
      message: "Authenticated with Trans Express client portal successfully.",
      endpoint,
      requestPayload: { email: email.trim(), password: "***" },
      responseBody: { status: data.status, token: "***" },
      httpStatus: res.status,
      durationMs,
    };
  }

  async authenticate(
    credentials: CourierCredentials,
    environment: CourierEnvironment
  ): Promise<AuthVerificationResult> {
    if (credentials.authMethod === "LOGIN_CREDENTIALS") {
      if (!credentials.email || !credentials.password) {
        return {
          success: false,
          message: "Email and password are required for client login.",
          endpoint: `${this.getBaseUrl(environment)}/login/client`,
          durationMs: 0,
        };
      }
      return this.loginClient(credentials.email, credentials.password, environment);
    }

    // Verify Bearer Token by querying provinces
    const endpoint = `${this.getBaseUrl(environment)}/provinces`;
    const started = Date.now();
    try {
      const { token } = await this.resolveBearerToken(credentials, environment);
      const res = await fetch(endpoint, {
        method: "GET",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${token}`,
          ...(credentials.serviceProviderHeader
            ? { "service-provider": credentials.serviceProviderHeader }
            : {}),
        },
      });
      const data: any = await res.json().catch(() => ({}));
      const durationMs = Date.now() - started;

      if (!res.ok) {
        return {
          success: false,
          message: data?.message || `Bearer token check failed (${res.status})`,
          endpoint,
          responseBody: data,
          httpStatus: res.status,
          durationMs,
        };
      }

      return {
        success: true,
        token,
        message: "Trans Express Bearer API Key verified successfully.",
        endpoint,
        responseBody: { count: Array.isArray(data) ? data.length : 1 },
        httpStatus: res.status,
        durationMs,
      };
    } catch (err: any) {
      return {
        success: false,
        message: err?.message || "Failed to connect to Trans Express API",
        endpoint,
        durationMs: Date.now() - started,
      };
    }
  }

  private async requestJson(
    url: string,
    method: "GET" | "POST",
    credentials: CourierCredentials,
    environment: CourierEnvironment,
    body?: any
  ): Promise<{ ok: boolean; status: number; data: any; durationMs: number; tokenUsed: string }> {
    const started = Date.now();
    let { token } = await this.resolveBearerToken(credentials, environment);

    const headers: Record<string, string> = {
      Accept: "application/json",
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    };
    if (credentials.serviceProviderHeader) {
      headers["service-provider"] = credentials.serviceProviderHeader;
    }

    let res = await fetch(url, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

    // Retry once on 401 if email/password credentials are available
    if (res.status === 401 && credentials.email && credentials.password) {
      const refreshed = await this.loginClient(
        credentials.email,
        credentials.password,
        environment
      );
      if (refreshed.success && refreshed.token) {
        token = refreshed.token;
        headers.Authorization = `Bearer ${token}`;
        res = await fetch(url, {
          method,
          headers,
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
      }
    }

    const data: any = await res.json().catch(() => ({}));
    return {
      ok: res.ok,
      status: res.status,
      data,
      durationMs: Date.now() - started,
      tokenUsed: token,
    };
  }

  private formatLaravelError(data: any, status: number): string {
    if (data?.errors && typeof data.errors === "object") {
      const messages = Object.entries(data.errors)
        .map(([field, msgs]) => `${field}: ${Array.isArray(msgs) ? msgs.join(", ") : msgs}`)
        .join(" | ");
      return `${data.message || "Validation failed"} (${messages})`;
    }
    return data?.error || data?.message || `Trans Express API error (${status})`;
  }

  async fetchLocations(
    credentials: CourierCredentials,
    environment: CourierEnvironment
  ): Promise<{ cities: CourierCityRecord[]; meta: ShipmentCallMeta }> {
    const baseUrl = this.getBaseUrl(environment);
    const started = Date.now();
    const cityMap = new Map<number, CourierCityRecord>();

    // 1. Fetch provinces & districts where possible so every city carries province/district metadata
    try {
      const provRes = await this.requestJson(
        `${baseUrl}/provinces`,
        "GET",
        credentials,
        environment
      );
      const provinces: Array<{ id: number; text: string }> = Array.isArray(provRes.data)
        ? provRes.data
        : Array.isArray(provRes.data?.data)
        ? provRes.data.data
        : [];

      for (const prov of provinces) {
        const distRes = await this.requestJson(
          `${baseUrl}/districts?province_id=${prov.id}`,
          "GET",
          credentials,
          environment
        );
        const districts: Array<{ id: number; text: string }> = Array.isArray(distRes.data)
          ? distRes.data
          : Array.isArray(distRes.data?.data)
          ? distRes.data.data
          : [];

        for (const dist of districts) {
          const cRes = await this.requestJson(
            `${baseUrl}/cities?district_id=${dist.id}`,
            "GET",
            credentials,
            environment
          );
          const cities: Array<{ id: number; text: string }> = Array.isArray(cRes.data)
            ? cRes.data
            : Array.isArray(cRes.data?.data)
            ? cRes.data.data
            : [];

          for (const city of cities) {
            if (city?.id) {
              cityMap.set(Number(city.id), {
                provinceId: Number(prov.id),
                provinceName: prov.text,
                districtId: Number(dist.id),
                districtName: dist.text,
                cityId: Number(city.id),
                cityName: city.text,
              });
            }
          }
        }
      }
    } catch (err: any) {
      this.logger.warn(`Hierarchical location sync warning: ${err.message}`);
    }

    // 2. Fallback / completeness merge via GET /cities
    const allCitiesUrl = `${baseUrl}/cities`;
    const allRes = await this.requestJson(allCitiesUrl, "GET", credentials, environment);
    const flatCities: Array<{ id: number; text: string }> = Array.isArray(allRes.data)
      ? allRes.data
      : Array.isArray(allRes.data?.data)
      ? allRes.data.data
      : [];

    for (const city of flatCities) {
      const cid = Number(city?.id);
      if (cid && !cityMap.has(cid)) {
        cityMap.set(cid, {
          cityId: cid,
          cityName: city.text,
        });
      }
    }

    return {
      cities: Array.from(cityMap.values()),
      meta: {
        endpoint: allCitiesUrl,
        httpStatus: allRes.status,
        durationMs: Date.now() - started,
        responseBody: { syncedCities: cityMap.size },
      },
    };
  }

  async createShipment(
    credentials: CourierCredentials,
    environment: CourierEnvironment,
    input: CreateShipmentInput
  ): Promise<CreateShipmentResult> {
    const baseUrl = this.getBaseUrl(environment);
    const isManual =
      input.waybillMode === CourierWaybillMode.MANUAL || Boolean(input.manualWaybillId?.trim());

    if (isManual && !input.manualWaybillId?.trim()) {
      return {
        success: false,
        normalizedStatus: NormalizedShipmentStatus.PENDING,
        errorMessage: "Manual waybill ID (8 characters) is required in Manual mode.",
        endpoint: `${baseUrl}/orders/upload/single-manual`,
        durationMs: 0,
      };
    }

    if (!input.cityId && !isManual) {
      return {
        success: false,
        normalizedStatus: NormalizedShipmentStatus.PENDING,
        errorMessage:
          "Trans Express requires a numeric City ID. Please select a valid delivery city from the synced city list.",
        endpoint: `${baseUrl}/orders/upload/single-auto`,
        durationMs: 0,
      };
    }

    const endpoint = isManual
      ? `${baseUrl}/orders/upload/single-manual`
      : `${baseUrl}/orders/upload/single-auto`;

    const primaryPhone = formatLocalSriLankaPhone(input.phonePrimary);
    const secondaryPhone = input.phoneSecondary
      ? formatLocalSriLankaPhone(input.phoneSecondary)
      : undefined;

    const payload: Record<string, any> = {
      ...(isManual ? { waybill_id: input.manualWaybillId!.trim() } : {}),
      order_no: input.orderNumber,
      customer_name: input.customerName.trim(),
      address: input.address.trim() || input.cityName || "Sri Lanka",
      description: (input.description || input.orderNumber).slice(0, 500),
      phone_no: primaryPhone,
      ...(secondaryPhone ? { phone_no2: secondaryPhone } : {}),
      cod: Number(input.codAmount) || 0,
      city_id: input.cityId || input.cityName,
      ...(input.note ? { note: input.note } : {}),
    };

    try {
      const res = await this.requestJson(endpoint, "POST", credentials, environment, payload);

      if (!res.ok || (!res.data?.order && !res.data?.success)) {
        return {
          success: false,
          normalizedStatus: NormalizedShipmentStatus.PENDING,
          errorMessage: this.formatLaravelError(res.data, res.status),
          endpoint,
          requestPayload: payload,
          responseBody: res.data,
          httpStatus: res.status,
          durationMs: res.durationMs,
        };
      }

      const orderObj = res.data?.order || res.data?.data || res.data;
      const waybillId = String(
        orderObj?.waybill_id || input.manualWaybillId || ""
      ).trim();

      return {
        success: Boolean(waybillId),
        waybillId,
        externalOrderId: orderObj?.id ? String(orderObj.id) : undefined,
        rawStatus: "Processing",
        normalizedStatus: NormalizedShipmentStatus.BOOKED,
        endpoint,
        requestPayload: payload,
        responseBody: res.data,
        httpStatus: res.status,
        durationMs: res.durationMs,
      };
    } catch (err: any) {
      return {
        success: false,
        normalizedStatus: NormalizedShipmentStatus.PENDING,
        errorMessage: err?.message || "Network error calling Trans Express API",
        endpoint,
        requestPayload: payload,
        durationMs: 0,
      };
    }
  }

  async createBulkShipments(
    credentials: CourierCredentials,
    environment: CourierEnvironment,
    inputs: CreateShipmentInput[]
  ): Promise<BulkShipmentResult> {
    const baseUrl = this.getBaseUrl(environment);
    const isManual = inputs.some(
      (i) => i.waybillMode === CourierWaybillMode.MANUAL || Boolean(i.manualWaybillId?.trim())
    );
    const endpoint = isManual
      ? `${baseUrl}/orders/upload/manual`
      : `${baseUrl}/orders/upload/auto`;

    const payload = inputs.map((input) => ({
      ...(isManual ? { way_bill: input.manualWaybillId?.trim() } : {}),
      order_id: input.orderNumber,
      customer_name: input.customerName.trim(),
      address: input.address.trim() || input.cityName || "Sri Lanka",
      order_description: (input.description || input.orderNumber).slice(0, 500),
      customer_phone: formatLocalSriLankaPhone(input.phonePrimary),
      ...(input.phoneSecondary
        ? { customer_phone2: formatLocalSriLankaPhone(input.phoneSecondary) }
        : {}),
      cod_amount: Number(input.codAmount) || 0,
      city: isManual ? input.cityName || input.cityId : input.cityId,
      remarks: input.note || "",
    }));

    try {
      const res = await this.requestJson(endpoint, "POST", credentials, environment, payload);

      if (!res.ok || !Array.isArray(res.data?.orders)) {
        const msg = this.formatLaravelError(res.data, res.status);
        return {
          success: false,
          items: inputs.map((inp) => ({
            orderId: inp.orderId,
            orderNumber: inp.orderNumber,
            success: false,
            errorMessage: msg,
          })),
          errorMessage: msg,
          endpoint,
          requestPayload: payload,
          responseBody: res.data,
          httpStatus: res.status,
          durationMs: res.durationMs,
        };
      }

      const returnedOrders: any[] = res.data.orders;
      const items: BulkShipmentItemResult[] = inputs.map((inp, idx) => {
        const match =
          returnedOrders.find((r) => String(r.order_no) === String(inp.orderNumber)) ||
          returnedOrders[idx];

        if (!match?.waybill_id) {
          return {
            orderId: inp.orderId,
            orderNumber: inp.orderNumber,
            success: false,
            errorMessage: "No waybill_id returned in batch response",
          };
        }

        return {
          orderId: inp.orderId,
          orderNumber: inp.orderNumber,
          success: true,
          waybillId: String(match.waybill_id),
          externalOrderId: match.id ? String(match.id) : undefined,
          rawStatus: "Processing",
          normalizedStatus: NormalizedShipmentStatus.BOOKED,
        };
      });

      return {
        success: items.some((i) => i.success),
        items,
        endpoint,
        requestPayload: payload,
        responseBody: res.data,
        httpStatus: res.status,
        durationMs: res.durationMs,
      };
    } catch (err: any) {
      return {
        success: false,
        items: inputs.map((inp) => ({
          orderId: inp.orderId,
          orderNumber: inp.orderNumber,
          success: false,
          errorMessage: err?.message || "Network error during bulk upload",
        })),
        errorMessage: err?.message || "Network error during bulk upload",
        endpoint,
        requestPayload: payload,
        durationMs: 0,
      };
    }
  }

  async trackShipment(
    credentials: CourierCredentials,
    environment: CourierEnvironment,
    waybillId: string
  ): Promise<TrackingResult> {
    const endpoint = `${this.getBaseUrl(environment)}/tracking`;
    const payload = { waybill_id: waybillId.trim() };

    try {
      const res = await this.requestJson(endpoint, "POST", credentials, environment, payload);
      const trackData = res.data?.data;

      if (!res.ok || res.data?.errors || !trackData) {
        return {
          success: false,
          waybillId,
          normalizedStatus: NormalizedShipmentStatus.PENDING,
          rawStatus: "Unknown",
          history: [],
          errorMessage: this.formatLaravelError(res.data, res.status),
          endpoint,
          requestPayload: payload,
          responseBody: res.data,
          httpStatus: res.status,
          durationMs: res.durationMs,
        };
      }

      const rawStatus = String(trackData.current_status || "Processing");
      const historyList: any[] = Array.isArray(trackData.status_history)
        ? trackData.status_history
        : [];

      return {
        success: true,
        waybillId: String(trackData.waybill_id || waybillId),
        normalizedStatus: normalizeCourierStatus(rawStatus),
        rawStatus,
        weightGrams: trackData.weight !== null && trackData.weight !== undefined
          ? Number(trackData.weight)
          : null,
        placedDate: trackData.placed_date || null,
        completedDate: trackData["completed date"] || trackData.completed_date || null,
        customerDistrict: trackData.customer_district || null,
        customerCity: trackData.customer_city || null,
        history: historyList.map((h) => ({
          normalizedStatus: normalizeCourierStatus(h.name),
          rawStatus: String(h.name || ""),
          remarks: h.remarks || "",
          timestamp: h.added_date || undefined,
        })),
        endpoint,
        requestPayload: payload,
        responseBody: res.data,
        httpStatus: res.status,
        durationMs: res.durationMs,
      };
    } catch (err: any) {
      return {
        success: false,
        waybillId,
        normalizedStatus: NormalizedShipmentStatus.PENDING,
        rawStatus: "Error",
        history: [],
        errorMessage: err?.message || "Failed to fetch tracking information",
        endpoint,
        requestPayload: payload,
        durationMs: 0,
      };
    }
  }

  async markReturnReceived(
    credentials: CourierCredentials,
    environment: CourierEnvironment,
    waybillIds: string[]
  ): Promise<ReturnAckResult> {
    const endpoint = `${this.getBaseUrl(environment)}/orders/receive-return`;
    const cleanIds = waybillIds.map((w) => w.trim()).filter(Boolean);
    const payload =
      cleanIds.length === 1 ? { waybill_id: cleanIds[0] } : { waybill_ids: cleanIds };

    try {
      const res = await this.requestJson(endpoint, "POST", credentials, environment, payload);
      const rawResults = res.data?.results || {};

      const results = cleanIds.map((id) => {
        const entry = rawResults[id];
        return {
          waybillId: id,
          success: entry?.status === "success",
          message: entry?.message || res.data?.message || "Processed",
        };
      });

      return {
        success: Boolean(res.data?.success) || results.some((r) => r.success),
        message: res.data?.message || "Processed return acknowledgment.",
        results,
        endpoint,
        requestPayload: payload,
        responseBody: res.data,
        httpStatus: res.status,
        durationMs: res.durationMs,
      };
    } catch (err: any) {
      return {
        success: false,
        message: err?.message || "Network error acknowledging return",
        results: cleanIds.map((id) => ({
          waybillId: id,
          success: false,
          message: err?.message || "Failed",
        })),
        endpoint,
        requestPayload: payload,
        durationMs: 0,
      };
    }
  }
}
