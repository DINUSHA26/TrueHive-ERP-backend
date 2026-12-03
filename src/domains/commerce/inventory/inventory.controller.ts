import { Controller, Get, Post, Delete, Body, Query } from "@nestjs/common";
import { ApiTags, ApiOperation, ApiBearerAuth } from "@nestjs/swagger";
import { InventoryService } from "./inventory.service";

@ApiTags("Commerce")
@ApiBearerAuth()
@Controller("inventory")
export class InventoryController {
  constructor(private readonly inventoryService: InventoryService) {}

  @Get()
  @ApiOperation({ summary: "Get full inventory: products, BOM ingredients, suppliers, categories" })
  async getInventory() {
    return this.inventoryService.getInventoryData();
  }

  @Post()
  @ApiOperation({ summary: "Handle inventory actions (BOM, Ingredients, Restock, Wastage, Products)" })
  async handleInventoryAction(@Body() body: any) {
    return this.inventoryService.handleAction(body);
  }

  @Delete()
  @ApiOperation({ summary: "Delete ingredient or inventory item" })
  async deleteItem(@Query("id") id: string) {
    return this.inventoryService.handleAction({ action: "DELETE_INGREDIENT", id });
  }
}
