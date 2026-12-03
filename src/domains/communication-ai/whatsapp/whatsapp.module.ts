import { Module } from "@nestjs/common";
import {
  WhatsappController,
  WhatsappConfigController,
} from "./whatsapp.controller";
import { WhatsappService } from "./whatsapp.service";
import { AiAgentModule } from "../ai-agent/ai-agent.module";

@Module({
  imports: [AiAgentModule],
  controllers: [WhatsappController, WhatsappConfigController],
  providers: [WhatsappService],
  exports: [WhatsappService],
})
export class WhatsappModule {}
