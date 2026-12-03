import { Controller, Post, Body } from "@nestjs/common";
import { ApiTags, ApiOperation, ApiBearerAuth } from "@nestjs/swagger";
import { PosService, PosCheckoutDto } from "./pos.service";

@ApiTags("Commerce")
@ApiBearerAuth()
@Controller("pos")
export class PosController {
  constructor(private readonly posService: PosService) {}

  @Post("checkout")
  @ApiOperation({ summary: "POS Atomic Billing, Receipt Generation & Real-time Stock Deduction" })
  async checkout(@Body() dto: PosCheckoutDto) {
    return this.posService.checkout(dto);
  }
}
