import { Module } from "@nestjs/common";
import { ChatModule } from "../chat/chat.module";
import { GitController } from "./git.controller";
import { GitService } from "./git.service";

@Module({
  imports: [ChatModule],
  controllers: [GitController],
  providers: [GitService],
})
export class GitModule {}
