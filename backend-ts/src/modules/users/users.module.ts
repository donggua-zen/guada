import { Module } from "@nestjs/common";
import { UsersController } from "./users.controller";
import { UserService } from "./user.service";
import { MobileAccessModule } from "../mobile-access/mobile-access.module";

// AccountFileStore / AUTH_PROVIDER_PORT 由全局 AuthModule 提供
@Module({
  imports: [MobileAccessModule],
  controllers: [UsersController],
  providers: [UserService],
})
export class UsersModule {}
