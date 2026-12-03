import { Injectable, OnModuleInit, OnModuleDestroy, Logger } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { TenantContext } from "@/common/context/tenant-context";
import { HotQueryCache } from "@/common/cache/hot-query-cache";

const TENANT_SCOPED_MODELS = new Set<string>([
  "Customer",
  "Lead",
  "ChatRoom",
  "Category",
  "Product",
  "Ingredient",
  "StockMovement",
  "Supplier",
  "PurchaseOrder",
  "Order",
  "FinancialAccount",
  "CashFlowTransaction",
  "GoogleReportSync",
  "MarketingCampaign",
  "CustomerCreditBill",
  "SupplierBill",
  "PettyCashFund",
  "PettyCashVoucher",
  "FundTransfer",
  "Quotation",
  "Invoice",
  "Employee",
  "TenantCourierConfig",
  "CourierShipment",
  "CourierApiLog",
]);

const CHILD_RELATION_TENANT_MAP: Record<string, string> = {
  AttendanceRecord: "employee",
  SalaryAdvance: "employee",
  PayrollRecord: "employee",
  CustomerCreditPayment: "customer",
  SupplierBillPayment: "supplier",
  PettyCashCount: "fund",
};

const WRITE_ACTIONS = new Set<string>([
  "create",
  "createMany",
  "update",
  "updateMany",
  "upsert",
  "delete",
  "deleteMany",
]);

function buildTunedDatabaseUrl(): string | undefined {
  const raw = process.env.DATABASE_URL;
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    parsed.searchParams.set("connection_limit", "5");
    parsed.searchParams.set("pool_timeout", "30");
    parsed.searchParams.set("connect_timeout", "10");
    if (parsed.port === "6543") {
      parsed.searchParams.set("pgbouncer", "true");
    }
    return parsed.toString();
  } catch {
    if (raw.includes("connection_limit=")) {
      return raw.replace(/connection_limit=\d+/, "connection_limit=5");
    }
    const sep = raw.includes("?") ? "&" : "?";
    return `${raw}${sep}connection_limit=5&pool_timeout=30&connect_timeout=10`;
  }
}

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);
  private keepAliveTimer: NodeJS.Timeout | null = null;

  constructor() {
    const tunedUrl = buildTunedDatabaseUrl();
    super({
      ...(tunedUrl ? { datasources: { db: { url: tunedUrl } } } : {}),
      log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
    });

    this.registerMultiTenantMiddleware();
  }

  private registerMultiTenantMiddleware() {
    this.$use(async (params, next) => {
      const tenantId = TenantContext.getTenantId();
      const isWrite = Boolean(params.action && WRITE_ACTIONS.has(params.action));

      const runAndInvalidate = async () => {
        const res = await next(params);
        if (isWrite) {
          const explicitTid =
            tenantId ||
            params.args?.data?.tenantId ||
            params.args?.where?.tenantId ||
            (params.model === "Tenant" ? params.args?.where?.id : null);
          HotQueryCache.invalidateTenant(explicitTid);
        }
        return res;
      };

      if (!tenantId || !params.model) {
        return runAndInvalidate();
      }

      const parentRelation = CHILD_RELATION_TENANT_MAP[params.model];
      if (parentRelation) {
        if (
          params.action === "findMany" ||
          params.action === "findFirst" ||
          params.action === "findFirstOrThrow" ||
          params.action === "count" ||
          params.action === "aggregate"
        ) {
          params.args = params.args || {};
          const relFilter = { [parentRelation]: { tenantId } };
          params.args.where = params.args.where
            ? { AND: [params.args.where, relFilter] }
            : relFilter;
        }
        return runAndInvalidate();
      }

      if (!TENANT_SCOPED_MODELS.has(params.model)) {
        return runAndInvalidate();
      }

      params.args = params.args || {};

      switch (params.action) {
        case "findMany":
        case "findFirst":
        case "findFirstOrThrow":
        case "count":
        case "aggregate":
        case "groupBy":
        case "updateMany":
        case "deleteMany": {
          params.args.where = params.args.where
            ? { AND: [params.args.where, { tenantId }] }
            : { tenantId };
          return runAndInvalidate();
        }

        case "findUnique":
        case "findUniqueOrThrow": {
          const result = await next(params);
          if (result && (result as any).tenantId !== tenantId) {
            return null;
          }
          return result;
        }

        case "create": {
          params.args.data = params.args.data || {};
          if (!params.args.data.tenantId && !params.args.data.tenant) {
            params.args.data.tenantId = tenantId;
          }
          return runAndInvalidate();
        }

        case "createMany": {
          if (Array.isArray(params.args.data)) {
            params.args.data = params.args.data.map((item: any) => ({
              ...item,
              tenantId: item.tenantId || tenantId,
            }));
          } else if (params.args.data && !params.args.data.tenantId) {
            params.args.data.tenantId = tenantId;
          }
          return runAndInvalidate();
        }

        case "update":
        case "delete": {
          if (params.args.where && params.args.where.tenantId === undefined) {
            params.args.where = {
              ...params.args.where,
              tenantId,
            };
          }
          return runAndInvalidate();
        }

        default:
          return runAndInvalidate();
      }
    });
  }

  async onModuleInit() {
    try {
      await this.$connect();
      // Pre-warm pooled sockets and keep them alive every 45s so Supabase Supavisor
      // never closes idle TLS connections (eliminating 2-3s cold reconnect spikes).
      await Promise.all([
        this.$queryRaw`SELECT 1`,
        this.$queryRaw`SELECT 1`,
      ]).catch(() => {});

      this.keepAliveTimer = setInterval(() => {
        void this.$queryRaw`SELECT 1`.catch(() => {});
      }, 45_000);
      if (this.keepAliveTimer.unref) {
        this.keepAliveTimer.unref();
      }

      this.logger.log("✅ Supabase PostgreSQL Database connected & warm pool initialized (Multi-Tenant Isolation Active)");
    } catch (err) {
      this.logger.error("❌ Failed to connect to Database", err);
    }
  }

  async onModuleDestroy() {
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
    await this.$disconnect();
    this.logger.log("Database disconnected gracefully");
  }
}
