import { Module } from "@nestjs/common";
import { CrmController } from "./crm.controller";
import { CrmService } from "./crm.service";
import { WhatsappModule } from "../communication-ai/whatsapp/whatsapp.module";
import { StorageModule } from "@/infrastructure/storage/storage.module";

@Module({
  imports: [WhatsappModule, StorageModule],
  controllers: [CrmController],
  providers: [CrmService],
  exports: [CrmService],
})
export class CrmModule {}
