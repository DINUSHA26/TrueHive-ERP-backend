import { NormalizedShipmentStatus, OrderStatus } from "@prisma/client";

const EXACT_STATUS_MAP: Record<string, NormalizedShipmentStatus> = {
  pending: NormalizedShipmentStatus.PENDING,
  "order created": NormalizedShipmentStatus.BOOKED,
  created: NormalizedShipmentStatus.BOOKED,
  booked: NormalizedShipmentStatus.BOOKED,
  processing: NormalizedShipmentStatus.BOOKED,
  collected: NormalizedShipmentStatus.PICKED_UP,
  "picked up": NormalizedShipmentStatus.PICKED_UP,
  pickedup: NormalizedShipmentStatus.PICKED_UP,
  dispatched: NormalizedShipmentStatus.IN_TRANSIT,
  "in transit": NormalizedShipmentStatus.IN_TRANSIT,
  "on transit": NormalizedShipmentStatus.IN_TRANSIT,
  "at hub": NormalizedShipmentStatus.IN_TRANSIT,
  "with rider": NormalizedShipmentStatus.OUT_FOR_DELIVERY,
  "out for delivery": NormalizedShipmentStatus.OUT_FOR_DELIVERY,
  "on delivery": NormalizedShipmentStatus.OUT_FOR_DELIVERY,
  delivered: NormalizedShipmentStatus.DELIVERED,
  completed: NormalizedShipmentStatus.DELIVERED,
  del: NormalizedShipmentStatus.DELIVERED,
  undelivered: NormalizedShipmentStatus.DELIVERY_FAILED,
  "failed attempt": NormalizedShipmentStatus.DELIVERY_FAILED,
  "delivery failed": NormalizedShipmentStatus.DELIVERY_FAILED,
  "returned to client": NormalizedShipmentStatus.RETURNED_TO_CLIENT,
  returned: NormalizedShipmentStatus.RETURNED_TO_CLIENT,
  "return completed": NormalizedShipmentStatus.RETURNED_TO_CLIENT,
  "received by client": NormalizedShipmentStatus.RETURN_RECEIVED,
  canceled: NormalizedShipmentStatus.CANCELLED,
  cancelled: NormalizedShipmentStatus.CANCELLED,
  void: NormalizedShipmentStatus.CANCELLED,
};

/**
 * Normalizes arbitrary courier-specific tracking status strings into a unified
 * internal NormalizedShipmentStatus enum across all integrated logistics partners.
 */
export function normalizeCourierStatus(
  rawStatus?: string | null
): NormalizedShipmentStatus {
  if (!rawStatus) return NormalizedShipmentStatus.PENDING;
  const cleaned = rawStatus.trim().toLowerCase();

  if (EXACT_STATUS_MAP[cleaned]) {
    return EXACT_STATUS_MAP[cleaned];
  }

  if (cleaned.includes("received by client")) {
    return NormalizedShipmentStatus.RETURN_RECEIVED;
  }
  if (cleaned.includes("return")) {
    return NormalizedShipmentStatus.RETURNED_TO_CLIENT;
  }
  if (cleaned.includes("cancel") || cleaned.includes("void")) {
    return NormalizedShipmentStatus.CANCELLED;
  }
  if (cleaned.includes("fail") || cleaned.includes("undelivered") || cleaned.includes("re-schedule")) {
    return NormalizedShipmentStatus.DELIVERY_FAILED;
  }
  if (cleaned.includes("deliver") && !cleaned.includes("out for") && !cleaned.includes("un")) {
    return NormalizedShipmentStatus.DELIVERED;
  }
  if (cleaned.includes("out for") || cleaned.includes("rider") || cleaned.includes("on delivery")) {
    return NormalizedShipmentStatus.OUT_FOR_DELIVERY;
  }
  if (cleaned.includes("transit") || cleaned.includes("hub") || cleaned.includes("dispatch")) {
    return NormalizedShipmentStatus.IN_TRANSIT;
  }
  if (cleaned.includes("pick") || cleaned.includes("collect")) {
    return NormalizedShipmentStatus.PICKED_UP;
  }
  if (cleaned.includes("process") || cleaned.includes("book")) {
    return NormalizedShipmentStatus.BOOKED;
  }

  return NormalizedShipmentStatus.IN_TRANSIT;
}

/**
 * Maps a normalized courier status to the ERP Order's fulfillment status when appropriate.
 */
export function mapCourierStatusToOrderStatus(
  status: NormalizedShipmentStatus
): OrderStatus | null {
  switch (status) {
    case NormalizedShipmentStatus.BOOKED:
      return OrderStatus.READY_TO_SHIP;
    case NormalizedShipmentStatus.PICKED_UP:
    case NormalizedShipmentStatus.IN_TRANSIT:
    case NormalizedShipmentStatus.OUT_FOR_DELIVERY:
      return OrderStatus.SHIPPED;
    case NormalizedShipmentStatus.DELIVERED:
      return OrderStatus.DELIVERED;
    case NormalizedShipmentStatus.DELIVERY_FAILED:
      return OrderStatus.DELIVERY_FAILED;
    case NormalizedShipmentStatus.RETURNED_TO_CLIENT:
    case NormalizedShipmentStatus.RETURN_RECEIVED:
      return OrderStatus.RETURNED;
    case NormalizedShipmentStatus.CANCELLED:
      return OrderStatus.CANCELLED;
    default:
      return null;
  }
}

/**
 * Formats Sri Lankan phone numbers (e.g. +94771234567 or 94771234567 -> 0771234567)
 * for local courier APIs that strictly validate 9-10 character phone numbers.
 */
export function formatLocalSriLankaPhone(rawPhone?: string | null): string {
  const digits = (rawPhone || "").replace(/\D/g, "");
  if (!digits) return "";
  if (digits.startsWith("94") && digits.length === 11) {
    return `0${digits.slice(2)}`;
  }
  if (digits.length === 9 && digits.startsWith("7")) {
    return `0${digits}`;
  }
  if (digits.length > 10) {
    return digits.slice(-10);
  }
  return digits;
}
