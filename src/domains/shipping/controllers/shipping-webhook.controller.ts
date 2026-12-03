import { Body, Controller, Logger, Param, Post } from "@nestjs/common";
import { ApiOperation, ApiTags } from "@nestjs/swagger";
import { Public } from "@/common/decorators/roles.decorator";

@ApiTags("Shipping Webhooks")
@Controller("webhooks/shipping")
export class ShippingWebhookController {
  private readonly logger = new Logger(ShippingWebhookController.name);

  @Post(":provider")
  @Public()
  @ApiOperation({
    summary:
      "Public webhook endpoint reserved for courier partners supporting push delivery updates",
  })
  async receiveCourierWebhook(
    @Param("provider") provider: string,
    @Body() payload: any
  ) {
    this.logger.log(
      `Inbound shipping webhook received for provider=${provider}: ${JSON.stringify(payload).slice(0, 300)}`
    );
    return {
      received: true,
      provider,
      note: "Webhook endpoint active and ready for webhook-enabled adapters.",
    };
  }
}
