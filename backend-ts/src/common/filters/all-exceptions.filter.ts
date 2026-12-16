import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
  Logger,
} from "@nestjs/common";
import { Request, Response } from "express";

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger("ExceptionFilter");

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    const status =
      exception instanceof HttpException
        ? exception.getStatus()
        : HttpStatus.INTERNAL_SERVER_ERROR;

    const rawResponse =
      exception instanceof HttpException
        ? exception.getResponse()
        : "Internal server error";

    // 记录详细错误信息到控制台
    if (status === HttpStatus.INTERNAL_SERVER_ERROR) {
      this.logger.error(
        `Internal Server Error: ${request.method} ${request.url}`,
        exception instanceof Error ? exception.stack : String(exception),
      );
    } else {
      this.logger.warn(
        `HTTP Error ${status}: ${request.method} ${request.url}`,
        rawResponse,
      );
    }

    // HttpException.getResponse() 可能是字符串，也可能是 { statusCode, message, error }
    // 或自定义 { error, code }。直接展开到顶层，避免把整个对象再塞进 message 字段
    // （否则前端只能看到 error 字段的 "Bad Request"，拿不到真正的原因）。
    const payload =
      typeof rawResponse === "string"
        ? { message: rawResponse }
        : rawResponse && typeof rawResponse === "object"
          ? (rawResponse as Record<string, unknown>)
          : { message: "Internal server error" };

    response.status(status).json({
      ...payload,
      statusCode: status,
      timestamp: new Date().toISOString(),
      path: request.url,
    });
  }
}
