import { Module } from "@nestjs/common";
import {
  WhatsappController,
  WhatsappConfigController,
} from "./whatsapp.controller";
import { WhatsappService } from "./whatsapp.service";
import { AiAgentModule } from "../ai-agent/ai-agent.module";
import { StorageModule } from "@/infrastructure/storage/storage.module";

@Module({
  imports: [AiAgentModule, StorageModule],
  controllers: [WhatsappController, WhatsappConfigController],
  providers: [WhatsappService],
  exports: [WhatsappService],
})
export class WhatsappModule {}
