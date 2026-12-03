import {
  CourierEnvironment,
  CourierProvider,
  CourierWaybillMode,
  NormalizedShipmentStatus,
} from "@prisma/client";

export type CourierAuthMethod = "BEARER_TOKEN" | "LOGIN_CREDENTIALS" | "API_KEY_SECRET";

export interface CourierCapabilities {
  provider: CourierProvider;
  displayName: string;
  description: string;
  supportsStaging: boolean;
  supportsAutoWaybill: boolean;
  supportsManualWaybill: boolean;
  supportsBulkUpload: boolean;
  supportsTracking: boolean;
  supportsReturnAck: boolean;
  supportsCancelShipment: boolean;
  supportsRateQuote: boolean;
  supportsWebhooks: boolean;
  supportsNativeLabelPdf: boolean;
  supportsAutoRemittance: boolean;
  requiresNumericCityId: boolean;
  rateLimitPerMinute: number;
  supportedAuthMethods: CourierAuthMethod[];
  portalUrl?: string;
}

export interface CourierCredentials {
  authMethod: CourierAuthMethod;
  apiKey?: string;
  email?: string;
  password?: string;
  apiUser?: string;
  serviceProviderHeader?: string;
  cachedToken?: string;
}

export interface CourierCityRecord {
  provinceId?: number | null;
  provinceName?: string | null;
  districtId?: number | null;
  districtName?: string | null;
  cityId: number;
  cityName: string;
}

export interface CreateShipmentInput {
  orderId: string;
  orderNumber: string;
  customerName: string;
  address: string;
  phonePrimary: string;
  phoneSecondary?: string | null;
  description: string;
  codAmount: number;
  cityId?: number | null;
  cityName?: string | null;
  districtName?: string | null;
  note?: string | null;
  waybillMode?: CourierWaybillMode;
  manualWaybillId?: string | null;
}

export interface ShipmentCallMeta {
  endpoint: string;
  requestPayload?: any;
  responseBody?: any;
  httpStatus?: number;
  durationMs: number;
}

export interface CreateShipmentResult extends ShipmentCallMeta {
  success: boolean;
  waybillId?: string;
  externalOrderId?: string;
  rawStatus?: string;
  normalizedStatus: NormalizedShipmentStatus;
  errorMessage?: string;
}

export interface BulkShipmentItemResult {
  orderId: string;
  orderNumber: string;
  success: boolean;
  waybillId?: string;
  externalOrderId?: string;
  rawStatus?: string;
  normalizedStatus?: NormalizedShipmentStatus;
  errorMessage?: string;
}

export interface BulkShipmentResult extends ShipmentCallMeta {
  success: boolean;
  items: BulkShipmentItemResult[];
  errorMessage?: string;
}

export interface NormalizedTrackingEvent {
  normalizedStatus: NormalizedShipmentStatus;
  rawStatus: string;
  remarks?: string;
  timestamp?: string;
}

export interface TrackingResult extends ShipmentCallMeta {
  success: boolean;
  waybillId: string;
  normalizedStatus: NormalizedShipmentStatus;
  rawStatus: string;
  weightGrams?: number | null;
  placedDate?: string | null;
  completedDate?: string | null;
  customerDistrict?: string | null;
  customerCity?: string | null;
  history: NormalizedTrackingEvent[];
  errorMessage?: string;
}

export interface ReturnAckItemResult {
  waybillId: string;
  success: boolean;
  message: string;
}

export interface ReturnAckResult extends ShipmentCallMeta {
  success: boolean;
  message: string;
  results: ReturnAckItemResult[];
}

export interface AuthVerificationResult extends ShipmentCallMeta {
  success: boolean;
  token?: string;
  message: string;
}

export interface CourierSettlementRecord {
  waybillId: string;
  orderNumber?: string;
  collectedAmount: number;
  courierFee: number;
  netAmount: number;
  remittanceRef: string;
  settledAt?: string;
  rawPayload?: any;
}

export interface SettlementSyncResult extends ShipmentCallMeta {
  success: boolean;
  records: CourierSettlementRecord[];
  errorMessage?: string;
}

export interface ICourierAdapter {
  readonly provider: CourierProvider;

  getCapabilities(): CourierCapabilities;

  authenticate(
    credentials: CourierCredentials,
    environment: CourierEnvironment
  ): Promise<AuthVerificationResult>;

  fetchLocations?(
    credentials: CourierCredentials,
    environment: CourierEnvironment
  ): Promise<{ cities: CourierCityRecord[]; meta: ShipmentCallMeta }>;

  createShipment(
    credentials: CourierCredentials,
    environment: CourierEnvironment,
    input: CreateShipmentInput
  ): Promise<CreateShipmentResult>;

  createBulkShipments?(
    credentials: CourierCredentials,
    environment: CourierEnvironment,
    inputs: CreateShipmentInput[]
  ): Promise<BulkShipmentResult>;

  trackShipment(
    credentials: CourierCredentials,
    environment: CourierEnvironment,
    waybillId: string
  ): Promise<TrackingResult>;

  markReturnReceived?(
    credentials: CourierCredentials,
    environment: CourierEnvironment,
    waybillIds: string[]
  ): Promise<ReturnAckResult>;

  fetchSettlements?(
    credentials: CourierCredentials,
    environment: CourierEnvironment,
    params?: { fromDate?: string; toDate?: string }
  ): Promise<SettlementSyncResult>;
}
