import { Controller, Get } from "@nestjs/common";
import { ApiTags, ApiOperation, ApiBearerAuth } from "@nestjs/swagger";
import { OverviewService } from "./overview.service";

@ApiTags("Commerce")
@ApiBearerAuth()
@Controller("overview")
export class OverviewController {
  constructor(private readonly overviewService: OverviewService) {}

  @Get()
  @ApiOperation({ summary: "Get executive dashboard overview stats & metrics" })
  async getOverview() {
    return this.overviewService.getOverviewStats();
  }
}
