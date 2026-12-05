import { Module } from '@nestjs/common';
import { TrajectoryController } from './trajectory.controller';
import { TrajectoryService } from './trajectory.service';

/**
 * 轨迹模块（JSONL 即轨迹 + 拉式投影）
 *
 * MESSAGE_STORE_TOKEN 由全局 PersistenceModule 提供。
 */
@Module({
  controllers: [TrajectoryController],
  providers: [TrajectoryService],
  exports: [TrajectoryService],
})
export class TrajectoryModule {}
