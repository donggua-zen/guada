import {
  Controller,
  Get,
  Post,
  Param,
  Query,
  HttpException,
  HttpStatus,
} from "@nestjs/common";
import { WorkRegistryService } from "./work-registry.service";
import type { WorkReadOptions } from "./work.types";

/**
 * 前端 work 快照/输出端点。
 *
 * UI 读取终态输出不置 observed（看日志不应吞掉模型完成通知）。
 */
@Controller()
export class WorkController {
  constructor(private readonly registry: WorkRegistryService) {}

  @Get("sessions/:id/work")
  async listWork(@Param("id") id: string) {
    return this.registry.snapshot(id);
  }

  @Post("sessions/:id/work/:target/stop")
  stopWork(
    @Param("id") id: string,
    @Param("target") target: string,
    @Query("reason") reason?: string,
  ) {
    try {
      const outcome = this.registry.kill(target, id, reason);
      const work = this.registry.get(target, id);
      if (!work) {
        throw new HttpException("Work not found", HttpStatus.NOT_FOUND);
      }
      return {
        success: true,
        outcome,
        status: work.status,
      };
    } catch (error: any) {
      throw this.toHttpException(error, "Work not found");
    }
  }

  @Get("sessions/:id/work/:target/output")
  async readWorkOutput(
    @Param("id") id: string,
    @Param("target") target: string,
    @Query("offset") offset?: string,
    @Query("maxBytes") maxBytes?: string,
  ) {
    const options: WorkReadOptions = {};
    if (offset !== undefined && offset !== "") {
      const value = Number(offset);
      if (!Number.isFinite(value)) {
        throw new HttpException("offset must be a number", HttpStatus.BAD_REQUEST);
      }
      options.offset = value;
    }
    if (maxBytes !== undefined && maxBytes !== "") {
      const value = Number(maxBytes);
      if (!Number.isFinite(value)) {
        throw new HttpException(
          "maxBytes must be a number",
          HttpStatus.BAD_REQUEST,
        );
      }
      options.maxBytes = value;
    }

    try {
      // viewer 读日志：不认领 work，也不能让执行器把终态标成已观察；
      // observe:false 会透传给 shell executor，避免吞掉模型完成通知。
      options.observe = false;
      const result = await this.registry.read(target, id, options);
      return {
        ...result.output,
        address: target,
        runId: result.work.runId,
        status: result.work.status,
        exitCode: result.work.exitCode ?? null,
        logFilePath: result.work.logFilePath ?? result.output.logFilePath,
        nextCursor: result.output.nextCursor ?? null,
        droppedBytes: result.output.droppedBytes ?? 0,
      };
    } catch (error: any) {
      throw this.toHttpException(error, "Failed to read work output");
    }
  }

  private toHttpException(error: unknown, fallback: string): HttpException {
    if (error instanceof HttpException) return error;
    const message =
      error instanceof Error && error.message
        ? error.message
        : String(error ?? fallback);
    return new HttpException(
      message || fallback,
      isWorkNotFoundMessage(message)
        ? HttpStatus.NOT_FOUND
        : HttpStatus.INTERNAL_SERVER_ERROR,
    );
  }
}

function isWorkNotFoundMessage(message: string): boolean {
  return /^unknown job /.test(message) || /belongs to another session/.test(message);
}
