/**
 * HTTP 响应压缩（br / gzip）—— 基于内置 zlib，不引第三方依赖。
 *
 * 背景：事件页（GET /sessions/:id/events）单页 0.7~1.7MB、SPA 产物 ~5.4MB，
 * 后端此前完全没有压缩，低带宽中转（手机经 SSH 反向隧道访问）首屏与上滚加载
 * 都直接卡在超时线上。实测同一份 JSON：gzip 3.9~4.3x、brotli 6~9x。
 *
 * 设计要点：
 * - **流式压缩**：拦截 res.write/res.end，边写边压，不整包缓冲（静态大文件也适用）；
 * - **延迟判定**：Content-Type 往往在第一次写入前才确定，先攒到 minBytes 再决策，
 *   不足阈值就原样发送（小 JSON 压了反而更大）；
 * - **白名单**：只压文本/JSON/JS/CSS/SVG；**显式排除 `text/event-stream`**
 *   （git 提交信息 SSE、插件 HTTP 流式），否则事件会被 zlib 缓冲住、页面不吐字；
 * - **安全阀**：HTTP_COMPRESSION=off 整条旁路；路由可写 `X-No-Compression: 1` 单独跳过；
 * - 任何不确定场景一律不压（Range/HEAD/已有 Content-Encoding/附件下载）。
 */
import * as express from "express";
import * as zlib from "zlib";

export interface HttpCompressionOptions {
  /** false = 完全旁路；缺省读环境变量 HTTP_COMPRESSION（off 时关闭） */
  enabled?: boolean;
  /** 低于该字节数不压（默认 1024） */
  minBytes?: number;
  /** 高于该字节数不压（默认 20MB，防单次压缩的 CPU / 内存尖峰） */
  maxBytes?: number;
}

/** 可压类型白名单；`text/` 里显式排除 event-stream */
const COMPRESSIBLE_TYPE =
  /^(?:text\/(?!event-stream)|application\/(?:json|javascript|xml|manifest\+json|x-ndjson)|image\/svg\+xml)/i;

type Encoding = "br" | "gzip";

/**
 * 解析 Accept-Encoding，返回首选编码。
 *
 * 只认 br / gzip（identity 与 * 不算）；q=0 视为不接受。
 * `*` 按 gzip 处理（宁可用最通用的，也不赌客户端能解 br）。
 */
function pickEncoding(header: string | undefined): Encoding | null {
  if (!header) return null;
  let brQ: number | null = null;
  let gzipQ: number | null = null;
  let starQ: number | null = null;

  for (const raw of header.split(",")) {
    const part = raw.trim();
    if (!part) continue;
    const [nameRaw, ...params] = part.split(";");
    const name = nameRaw.trim().toLowerCase();
    let q = 1;
    for (const param of params) {
      const [key, value] = param.split("=");
      if (key?.trim().toLowerCase() === "q") {
        const parsed = Number(value);
        q = Number.isFinite(parsed) ? parsed : 0;
      }
    }
    if (q <= 0) continue;
    if (name === "br") brQ = q;
    else if (name === "gzip" || name === "x-gzip") gzipQ = q;
    else if (name === "*") starQ = q;
  }

  if (brQ !== null && (gzipQ === null || brQ >= gzipQ)) return "br";
  if (gzipQ !== null) return "gzip";
  if (starQ !== null) return "gzip";
  return null;
}

/** 把 res.write/end 的入参统一成 Buffer；无法识别时返回 null 交回原生实现 */
function toBuffer(chunk: unknown, encoding?: unknown): Buffer | null {
  if (typeof chunk === "string") {
    return Buffer.from(chunk, typeof encoding === "string" ? (encoding as BufferEncoding) : "utf8");
  }
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof Uint8Array) {
    return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  return null;
}

export function createHttpCompression(
  options: HttpCompressionOptions = {},
): express.RequestHandler {
  const enabled =
    options.enabled ??
    (String(process.env.HTTP_COMPRESSION ?? "").toLowerCase() !== "off");
  const minBytes = options.minBytes ?? 1024;
  const maxBytes = options.maxBytes ?? 20 * 1024 * 1024;

  return function httpCompression(req, res, next) {
    if (!enabled) return next();

    const method = String(req.method ?? "GET").toUpperCase();
    // HEAD 无 body；Range 要精确字节区间（压缩会破坏语义）
    if (method === "HEAD" || req.headers.range) return next();

    const encoding = pickEncoding(req.headers["accept-encoding"] as string | undefined);
    if (!encoding) return next();

    const originalWrite = res.write.bind(res);
    const originalEnd = res.end.bind(res);
    const originalFlushHeaders = res.flushHeaders.bind(res);

    /** pending=还没攒够阈值；compress=已进入压缩流；raw=确定不压 */
    let state: "pending" | "compress" | "raw" = "pending";
    let pending: Buffer[] = [];
    let pendingLength = 0;
    let zip: zlib.Gzip | zlib.BrotliCompress | null = null;
    let zipEnded = false;

    const restoreRaw = (): void => {
      state = "raw";
      res.write = originalWrite as typeof res.write;
      res.end = originalEnd as typeof res.end;
      res.flushHeaders = originalFlushHeaders as typeof res.flushHeaders;
    };

    /** 当前响应是否可压（只在 headers 未发出时才有意义） */
    const isCompressible = (): boolean => {
      if (res.headersSent) return false;
      // 路由主动要求跳过（逃生口；在决策时刻读，路由已经跑完）
      if (res.getHeader("x-no-compression")) return false;
      const status = res.statusCode;
      if (!(status >= 200 && status < 300) || status === 204) return false;
      if (res.getHeader("content-encoding")) return false;
      if (res.getHeader("content-range")) return false;
      if (/^attachment/i.test(String(res.getHeader("content-disposition") ?? ""))) {
        return false;
      }
      if (!COMPRESSIBLE_TYPE.test(String(res.getHeader("content-type") ?? ""))) {
        return false;
      }
      // 已知长度且超上限：整包压缩不划算
      const declared = Number(res.getHeader("content-length"));
      if (Number.isFinite(declared) && declared > maxBytes) return false;
      return true;
    };

    /** Vary 必须带上 Accept-Encoding，否则中间缓存会把压缩版发给不支持的客户端 */
    const appendVary = (): void => {
      const current = res.getHeader("vary");
      const values = Array.isArray(current)
        ? current.map(String)
        : current
          ? [String(current)]
          : [];
      if (!values.some((value) => value.toLowerCase() === "accept-encoding")) {
        values.push("Accept-Encoding");
      }
      res.setHeader("Vary", values.join(", "));
    };

    const startCompression = (): void => {
      state = "compress";
      res.setHeader("Content-Encoding", encoding);
      appendVary();
      // Content-Length 是压缩前的长度，必须去掉改走 chunked
      res.removeHeader("Content-Length");

      zip =
        encoding === "br"
          ? zlib.createBrotliCompress({
              params: {
                // 动态压缩必须显式降质：默认 11 会把主线程按几十~上百毫秒
                [zlib.constants.BROTLI_PARAM_QUALITY]: 5,
              },
            })
          : zlib.createGzip({ level: 6 });

      zip.on("data", (chunk: Buffer) => {
        // 反压回传：socket 忙时暂停 zip，等 res 的 drain 再恢复，
        // 否则大文件会一直往 socket 里堆。
        if (!originalWrite(chunk)) {
          zip!.pause();
          res.once("drain", () => zip?.resume());
        }
      });
      zip.on("end", () => {
        zipEnded = true;
        originalEnd();
      });
      zip.on("error", (error: Error) => {
        // 头已经发出，无法回退为不压缩；直接断开，避免客户端挂在半截响应上
        try {
          res.destroy(error);
        } catch {
          /* 连接已断 */
        }
      });
    };

    /**
     * 写入压缩流并正确传播反压。
     *
     * `pipe()` 依据 res.write 的返回值暂停/恢复源流，并等待 **res 的 'drain'**。
     * 但压缩态下真正的写入发生在 zip 的 'data' 回调里，res 自己不会因为
     * zip 内部缓冲满而发 drain —— 必须由 zip 排空时代发一次，否则大文件
     * （>16KB 的 zip highWaterMark）会在第一次反压后永久挂起。
     */
    const writeCompressed = (buf: Buffer): boolean => {
      const ok = zip!.write(buf);
      if (!ok) {
        zip!.once("drain", () => res.emit("drain"));
      }
      return ok;
    };

    const writeRawBody = (buf: Buffer): boolean => {
      restoreRaw();
      return originalWrite(buf);
    };

    res.flushHeaders = function (this: express.Response) {
      // SSE 等流式路由会在写 body 之前先 flushHeaders：此刻立刻判定，
      // 命中 text/event-stream 就恢复原生实现直接放行（不能压）。
      if (state === "pending") {
        if (isCompressible()) startCompression();
        else restoreRaw();
      }
      return originalFlushHeaders.call(this);
    } as typeof res.flushHeaders;

    res.write = function (
      this: express.Response,
      chunk: unknown,
      encodingOrCallback?: unknown,
      callback?: unknown,
    ) {
      const buffer = toBuffer(chunk, encodingOrCallback);
      if (!buffer) {
        return (originalWrite as (...args: unknown[]) => boolean)(
          chunk,
          encodingOrCallback,
          callback,
        );
      }
      if (state === "raw") {
        return originalWrite(buffer);
      }
      if (state === "compress") {
        return writeCompressed(buffer);
      }

      // pending：攒到阈值再决策
      pending.push(buffer);
      pendingLength += buffer.length;
      if (pendingLength < minBytes) return true;

      if (!isCompressible() || pendingLength > maxBytes) {
        const ok = writeRawBody(Buffer.concat(pending));
        pending = [];
        return ok;
      }

      startCompression();
      let ok = true;
      for (const part of pending) {
        ok = writeCompressed(part) && ok;
      }
      pending = [];
      return ok;
    } as typeof res.write;

    res.end = function (
      this: express.Response,
      chunk?: unknown,
      encodingOrCallback?: unknown,
      callback?: unknown,
    ) {
      const buffer = toBuffer(chunk, encodingOrCallback);
      if (buffer) {
        pending.push(buffer);
        pendingLength += buffer.length;
      }

      if (state === "raw") {
        return (originalEnd as (...args: unknown[]) => express.Response)(
          chunk,
          encodingOrCallback,
          callback,
        );
      }

      if (state === "compress") {
        if (buffer) zip!.write(buffer);
        pending = [];
        zip!.end();
        return this;
      }

      // pending：整包已经结束——够阈值就压，否则原样发
      const body = pending.length === 1 ? pending[0] : Buffer.concat(pending);
      pending = [];
      if (body.length >= minBytes && body.length <= maxBytes && isCompressible()) {
        startCompression();
        zip!.write(body);
        zip!.end();
        return this;
      }

      restoreRaw();
      return (originalEnd as (...args: unknown[]) => express.Response)(body);
    } as typeof res.end;

    res.once("close", () => {
      // 客户端提前断开：释放 zlib 上下文，别等 GC
      if (zip && !zipEnded) {
        try {
          zip.destroy();
        } catch {
          /* ignore */
        }
      }
    });

    next();
  };
}
