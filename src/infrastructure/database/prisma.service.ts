import { Injectable, OnModuleInit, OnModuleDestroy, Logger } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { TenantContext } from "@/common/context/tenant-context";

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

      if (!tenantId || !params.model) {
        return next(params);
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
        return next(params);
      }

      if (!TENANT_SCOPED_MODELS.has(params.model)) {
        return next(params);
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
          return next(params);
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
          return next(params);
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
          return next(params);
        }

        case "update":
        case "delete": {
          if (params.args.where && params.args.where.tenantId === undefined) {
            params.args.where = {
              ...params.args.where,
              tenantId,
            };
          }
          return next(params);
        }

        default:
          return next(params);
      }
    });
  }

  async onModuleInit() {
    try {
      await this.$connect();
      this.logger.log("✅ Supabase PostgreSQL Database connected successfully (Multi-Tenant Isolation Active)");
    } catch (err) {
      this.logger.error("❌ Failed to connect to Database", err);
    }
  }

  async onModuleDestroy() {
    await this.$disconnect();
    this.logger.log("Database disconnected gracefully");
  }
}
