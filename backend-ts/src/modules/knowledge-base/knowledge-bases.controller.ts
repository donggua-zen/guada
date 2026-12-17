import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  Query,
} from "@nestjs/common";
import { KnowledgeBaseService } from "./knowledge-base.service";
import { KbEmbeddingBackfillService } from "./kb-embedding-backfill.service";

@Controller("knowledge-bases")
export class KnowledgeBasesController {
  constructor(
    private kbService: KnowledgeBaseService,
    private backfill: KbEmbeddingBackfillService,
  ) {}

  @Get()
  async list(
    @Query("skip") skip = 0,
    @Query("limit") limit = 20,
  ) {
    return await this.kbService.list(Number(skip), Number(limit));
  }

  @Post()
  async create(@Body() data: any) {
    return await this.kbService.create(data);
  }

  @Get(":id")
  async getOne(@Param("id") id: string) {
    return await this.kbService.findOne(id);
  }

  /**
   * 补向量进度（从「仅关键词」启用模型后，后台给历史分块补向量）。
   *
   * 纯内存态：只反映本进程的当前任务；进程重启后归零，但"仍缺向量"这个事实
   * 由库里的行自己表达，重新触发即可继续（幂等）。
   */
  @Get(":id/embedding-backfill")
  async getBackfillStatus(@Param("id") id: string) {
    return this.backfill.status(id);
  }

  @Put(":id")
  async update(
    @Param("id") id: string,
    @Body() data: any,
  ) {
    return await this.kbService.update(id, data);
  }

  @Delete(":id")
  async delete(@Param("id") id: string) {
    return await this.kbService.remove(id);
  }
}
