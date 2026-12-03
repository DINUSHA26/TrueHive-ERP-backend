import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Query,
} from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import { CourierProvider } from "@prisma/client";
import { CurrentTenantId } from "@/common/decorators/current-user.decorator";
import {
  RequireModule,
  SkipSubscriptionCheck,
} from "@/common/decorators/roles.decorator";
import {
  DispatchOrderInput,
  SaveCourierConfigInput,
  ShippingService,
} from "../services/shipping.service";
import { TrackingService } from "../services/tracking.service";
import { LocationSyncService } from "../services/location-sync.service";
import {
  BulkSettleCodDto,
  CsvSettlementRowInput,
  RemittanceService,
} from "../services/remittance.service";

@ApiTags("Shipping & Multi-Courier Hub")
@ApiBearerAuth()
@Controller("shipping")
export class ShippingController {
  constructor(
    private readonly shippingService: ShippingService,
    private readonly trackingService: TrackingService,
    private readonly locationSync: LocationSyncService,
    private readonly remittanceService: RemittanceService
  ) {}

  @Get("providers")
  @SkipSubscriptionCheck()
  @ApiOperation({ summary: "List all courier partners & tenant connection status" })
  async getProviders(@CurrentTenantId() tenantId: string) {
    return this.shippingService.getTenantCourierOverview(tenantId);
  }

  @Post("configs")
  @SkipSubscriptionCheck()
  @ApiOperation({ summary: "Save or verify encrypted courier credentials for tenant" })
  async saveConfig(
    @CurrentTenantId() tenantId: string,
    @Body() body: SaveCourierConfigInput
  ) {
    return this.shippingService.saveCourierConfig(tenantId, body);
  }

  @Post("configs/:provider/test")
  @SkipSubscriptionCheck()
  @ApiOperation({ summary: "Test saved courier credentials" })
  async testConfig(
    @CurrentTenantId() tenantId: string,
    @Param("provider") provider: CourierProvider
  ) {
    return this.shippingService.testConnection(tenantId, provider);
  }

  @Post("configs/:provider/sync-cities")
  @SkipSubscriptionCheck()
  @ApiOperation({ summary: "Sync provinces, districts & cities from courier API" })
  async syncCities(
    @CurrentTenantId() tenantId: string,
    @Param("provider") provider: CourierProvider
  ) {
    return this.shippingService.syncCitiesForTenant(tenantId, provider);
  }

  @Delete("configs/:provider")
  @SkipSubscriptionCheck()
  @ApiOperation({ summary: "Disconnect a courier provider from tenant workspace" })
  async deleteConfig(
    @CurrentTenantId() tenantId: string,
    @Param("provider") provider: CourierProvider
  ) {
    return this.shippingService.removeCourierConfig(tenantId, provider);
  }

  @Get("cities")
  @SkipSubscriptionCheck()
  @ApiOperation({ summary: "Search cached courier delivery cities" })
  async searchCities(
    @Query("provider") provider: CourierProvider = CourierProvider.TRANS_EXPRESS,
    @Query("q") q?: string,
    @Query("districtId") districtId?: string,
    @Query("limit") limit?: string
  ) {
    const cities = await this.locationSync.searchCities(
      provider,
      q,
      districtId ? Number(districtId) : undefined,
      limit ? Number(limit) : 80
    );
    return { success: true, cities };
  }

  @Get("districts")
  @SkipSubscriptionCheck()
  @ApiOperation({ summary: "List cached courier districts" })
  async listDistricts(
    @Query("provider") provider: CourierProvider = CourierProvider.TRANS_EXPRESS
  ) {
    const districts = await this.locationSync.listDistricts(provider);
    return { success: true, districts };
  }

  @Post("dispatch")
  @RequireModule("ORDERS")
  @ApiOperation({ summary: "Dispatch a single order to the selected courier adapter" })
  async dispatchSingle(
    @CurrentTenantId() tenantId: string,
    @Body() body: DispatchOrderInput
  ) {
    return this.shippingService.dispatchSingleOrder(tenantId, body);
  }

  @Post("dispatch/bulk")
  @RequireModule("ORDERS")
  @ApiOperation({ summary: "Bulk dispatch multiple orders in one courier batch" })
  async dispatchBulk(
    @CurrentTenantId() tenantId: string,
    @Body() body: any
  ) {
    return this.shippingService.dispatchBulkOrders(tenantId, body);
  }

  @Post("labels")
  @RequireModule("ORDERS")
  @ApiOperation({ summary: "Fetch printable shipping label / waybill data for selected orders" })
  async getWaybillLabels(
    @CurrentTenantId() tenantId: string,
    @Body() body: { orderIds: string[] }
  ) {
    return this.shippingService.getPrintableWaybillData(tenantId, body.orderIds || []);
  }

  @Post("track/:orderId")
  @RequireModule("ORDERS")
  @ApiOperation({ summary: "Fetch live courier tracking status for an order" })
  async trackOrder(
    @CurrentTenantId() tenantId: string,
    @Param("orderId") orderId: string
  ) {
    return this.trackingService.trackOrder(tenantId, orderId);
  }

  @Post("track-sync-all")
  @RequireModule("ORDERS")
  @ApiOperation({ summary: "Batch sync all active in-transit shipments (rate-limit safe)" })
  async syncAllActive(
    @CurrentTenantId() tenantId: string,
    @Body() body: { provider?: CourierProvider }
  ) {
    return this.trackingService.syncAllActiveShipments(tenantId, body?.provider);
  }

  @Post("returns/receive")
  @RequireModule("ORDERS")
  @ApiOperation({ summary: "Acknowledge receipt of returned parcels and restore inventory" })
  async receiveReturns(
    @CurrentTenantId() tenantId: string,
    @Body()
    body: {
      waybillIds: string[];
      provider?: CourierProvider;
      restoreStock?: boolean;
    }
  ) {
    return this.trackingService.acknowledgeReturnReceived(
      tenantId,
      body.waybillIds || [],
      body.provider,
      body.restoreStock !== false
    );
  }

  @Get("logs")
  @SkipSubscriptionCheck()
  @ApiOperation({ summary: "View recent courier API request/response audit logs" })
  async getLogs(
    @CurrentTenantId() tenantId: string,
    @Query("provider") provider?: CourierProvider
  ) {
    const logs = await this.trackingService.getRecentApiLogs(tenantId, provider);
    return { success: true, logs };
  }

  @Post("cod/bulk-settle")
  @RequireModule("ORDERS")
  @ApiOperation({ summary: "Bulk settle multiple COD orders under one bank remittance" })
  async bulkSettleCod(
    @CurrentTenantId() tenantId: string,
    @Body() body: BulkSettleCodDto
  ) {
    return this.remittanceService.bulkSettleCod(tenantId, body);
  }

  @Post("cod/csv-preview")
  @RequireModule("ORDERS")
  @ApiOperation({ summary: "Preview & match uploaded Courier Settlement CSV rows against ERP orders" })
  async previewCsvRemittance(
    @CurrentTenantId() tenantId: string,
    @Body() body: { rows: CsvSettlementRowInput[] }
  ) {
    return this.remittanceService.previewCsvReconciliation(tenantId, body?.rows || []);
  }

  @Post("cod/sync-remittances")
  @RequireModule("ORDERS")
  @ApiOperation({ summary: "Auto-sync COD settlements for Phase 2 couriers supporting settlement APIs" })
  async syncAutoRemittances(
    @CurrentTenantId() tenantId: string,
    @Body() body: { provider?: CourierProvider }
  ) {
    return this.remittanceService.syncAutoRemittances(tenantId, body?.provider);
  }
}
