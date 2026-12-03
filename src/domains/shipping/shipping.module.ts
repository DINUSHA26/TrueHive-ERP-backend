import { Module } from "@nestjs/common";
import { WhatsappModule } from "@/domains/communication-ai/whatsapp/whatsapp.module";
import { TransExpressAdapter } from "./adapters/transexpress.adapter";
import { CourierFactory } from "./factories/courier.factory";
import { LocationSyncService } from "./services/location-sync.service";
import { ShippingService } from "./services/shipping.service";
import { TrackingService } from "./services/tracking.service";
import { RemittanceService } from "./services/remittance.service";
import { ShippingController } from "./controllers/shipping.controller";
import { ShippingWebhookController } from "./controllers/shipping-webhook.controller";

@Module({
  imports: [WhatsappModule],
  controllers: [ShippingController, ShippingWebhookController],
  providers: [
    TransExpressAdapter,
    CourierFactory,
    LocationSyncService,
    ShippingService,
    TrackingService,
    RemittanceService,
  ],
  exports: [
    ShippingService,
    TrackingService,
    LocationSyncService,
    RemittanceService,
    CourierFactory,
  ],
})
export class ShippingModule {}
