/// <reference types="jest" />

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import sharp from "sharp";
import { AgentEngine } from "../../src/modules/chat/agent-engine.service";
import { SessionImageStore } from "../../src/common/services/session-image.store";
import type { Message } from "../../src/common/types/conversation.types";
import type { ToolCallResponse } from "../../src/modules/tools/interfaces/tool-provider.interface";
import { getSessionDir } from "../../src/common/utils/session-path.util";
import { createMockSessionContext } from "./helpers/mock-factories";

/**
 * 工具产出图片的物化与内嵌（executeToolsAndBuildParts 图片分支）。
 *
 * 持久化契约：
 * - 快照/事件日志只存 FileRef 路径指针，不存 base64（jsonl-persistence-design §3.3）；
 * - 图片不拆分落库：物化结果内嵌在 tool-result.images，与 name/toolCallId 同块，
 *   归属可直接追溯；请求侧再派生为隐藏 user 消息（tool-image-expansion）。
 *
 * 本套件钉住：
 * - imageRefs（磁盘引用）→ 会话目录外转码落副本、会话目录内零复制转正；
 * - images（base64，MCP 等兜底）→ 解码物化；
 * - 物化失败不内联 data: URL，追加文本告知，回合不失败；
 * - 任何 tool-result 都不出现 data: URL（持久化只存路径指针）；
 * - 不再生成隐藏 user 消息。
 */

const SESSION_ID = "test-session-001";

/**
 * 手工拼一张 8bpp + BI_RLE8 压缩的 BMP。
 * sharp 0.34.x 的 libvips 构建不支持 RLE 压缩的 BMP（metadata() 即抛
 * "Input buffer contains unsupported image format"），用于复现事故文件形态。
 */
function makeRle8Bmp(width: number, height: number): Buffer {
  const paletteColors = 256;
  const dataOffset = 14 + 40 + paletteColors * 4;
  const body = Buffer.alloc(width * height * 2 + 4, 0);
  let p = 0;
  for (let y = 0; y < height; y++) {
    let x = 0;
    while (x < width) {
      const run = Math.min(254, width - x);
      body[p++] = run;
      body[p++] = 0; // 调色板索引 0
      x += run;
    }
    body[p++] = 0;
    body[p++] = 0; // 行结束标记
  }
  body[p++] = 0;
  body[p++] = 1; // RLE EOF
  const data = body.subarray(0, p);

  const buf = Buffer.alloc(dataOffset + data.length);
  buf.write("BM");
  buf.writeUInt32LE(buf.length, 2);
  buf.writeUInt32LE(dataOffset, 10);
  buf.writeUInt32LE(40, 14); // BITMAPINFOHEADER
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(height, 22);
  buf.writeUInt16LE(8, 28); // 8bpp
  buf.writeUInt32LE(1, 30); // BI_RLE8
  buf.writeUInt32LE(data.length, 34);
  data.copy(buf, dataOffset);
  return buf;
}

describe("AgentEngine - tool image materialization", () => {
  let tmpRoot: string;

  /** 组装一次带单工具调用的 assistant 消息，驱动私有 executeToolsAndBuildParts */
  async function runWithResponse(
    response: Partial<ToolCallResponse>,
  ): Promise<{ toolParts: Message[]; toolEvent: any }> {
    const assistantMessage: Message = {
      id: "a1",
      role: "assistant",
      kind: "model",
      source: { kind: "model", provider: "p1", model: "test-model" },
      metadata: {},
      content: [
        {
          type: "tool-call",
          toolCallId: "call_1",
          name: "image_view",
          arguments: "{}",
        },
      ],
    };
    const toolExecutor = {
      executeBatch: jest.fn().mockResolvedValue([response]),
    };
    const engine = new AgentEngine(toolExecutor as any, {} as any, {} as any);
    const sessionContext = createMockSessionContext();
    const { toolParts, toolEvent } = await (
      engine as any
    ).executeToolsAndBuildParts(assistantMessage, "turn-1", sessionContext);
    return { toolParts: toolParts as Message[], toolEvent };
  }

  /** 取工具结果消息（图片直接内嵌在这里，不再有隐藏 user 消息） */
  function toolResultMessage(toolParts: Message[]): Message {
    const msg = toolParts.find((m) => m.role === "tool");
    expect(msg).toBeDefined();
    return msg!;
  }

  /** 取 tool-result 块（含 images） */
  function toolResultBlock(toolParts: Message[]): any {
    const block = toolResultMessage(toolParts).content.find(
      (b: any) => b.type === "tool-result",
    );
    expect(block).toBeDefined();
    return block;
  }

  /** 取 tool-result.images */
  function toolImages(toolParts: Message[]): any[] {
    return toolResultBlock(toolParts).images ?? [];
  }

  beforeAll(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tool-images-"));
    process.env.SESSION_DATA_DIR = tmpRoot;
  });

  afterAll(() => {
    delete process.env.SESSION_DATA_DIR;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  beforeEach(() => {
    // 每个用例独立会话目录：物化落盘互不可见（"零复制"断言不受先前用例影响）
    fs.rmSync(getSessionDir(SESSION_ID), { recursive: true, force: true });
  });

  it("imageRefs（会话目录外）→ 转码落副本，session 引用，tool-result 无 data:", async () => {
    const outsideDir = path.join(tmpRoot, "outside");
    fs.mkdirSync(outsideDir, { recursive: true });
    const imagePath = path.join(outsideDir, "shot.png");
    const png = await sharp({
      create: {
        width: 80,
        height: 60,
        channels: 3,
        background: { r: 200, g: 100, b: 50 },
      },
    })
      .png()
      .toBuffer();
    fs.writeFileSync(imagePath, png);

    const { toolParts } = await runWithResponse({
      content: "Image loaded successfully.",
      imageRefs: [
        {
          url: imagePath,
          refType: "local",
          media_type: "image/png",
          name: "shot.png",
        },
      ],
    });

    const images = toolImages(toolParts);
    expect(images).toHaveLength(1);
    const image = images[0];
    expect(image.refType).toBe("session");
    expect(image.mediaType).toBe("image/jpeg");
    expect(image.bytes).toBeGreaterThan(0);
    expect(image.url).toMatch(
      /^sessions\/test-session-001\/images\/\d{8}\//,
    );
    expect(image.previewUrl).toMatch(/^sessions\//);

    // 物理文件确实落盘（原图 + 缩略图），且 tool-result 整体不含 data: URL
    const physical = path.join(
      getSessionDir(SESSION_ID),
      "images",
      image.url.replace(/^sessions\/[^/]+\/images\//, ""),
    );
    expect(fs.existsSync(physical)).toBe(true);
    expect(fs.statSync(physical).size).toBe(image.bytes);
    const previewPhysical = path.join(
      getSessionDir(SESSION_ID),
      "previews",
      image.previewUrl!.replace(/^sessions\/[^/]+\/previews\//, ""),
    );
    expect(fs.existsSync(previewPhysical)).toBe(true);
    expect(JSON.stringify(toolParts)).not.toMatch(/data:image/);
  });

  it("imageRefs（会话目录内）→ 转正为自包含引用，零复制", async () => {
    // 会话目录内的既有图片（模拟用户上传图）
    const manualDir = path.join(getSessionDir(SESSION_ID), "images", "manual");
    fs.mkdirSync(manualDir, { recursive: true });
    const insidePath = path.join(manualDir, "uploaded.jpg");
    const jpg = await sharp({
      create: {
        width: 40,
        height: 30,
        channels: 3,
        background: { r: 10, g: 200, b: 30 },
      },
    })
      .jpeg()
      .toBuffer();
    fs.writeFileSync(insidePath, jpg);

    const { toolParts } = await runWithResponse({
      content: "ok",
      imageRefs: [
        { url: insidePath, refType: "local", media_type: "image/jpeg" },
      ],
    });

    const image = toolImages(toolParts)[0];
    expect(image.url).toBe(
      "sessions/test-session-001/images/manual/uploaded.jpg",
    );
    expect(image.refType).toBe("session");
    expect(image.bytes).toBe(fs.statSync(insidePath).size);
    // 零复制：images/ 下没有新生成的日期目录副本
    const entries = fs
      .readdirSync(path.join(getSessionDir(SESSION_ID), "images"))
      .filter((n) => /^\d{8}$/.test(n));
    expect(entries).toEqual([]);
  });

  it("imageRefs（会话内 150KB~384KB 的上传尺寸图）→ 仍零复制转正（门槛取两预算较大者）", async () => {
    // 构造一张体积落在工具预算(150KB)与上传预算(384KB)之间的合法 JPEG：
    // 从高质量向下找第一个 ≤384KB 的编码（质量阶梯步进小，首个达标者贴近 384KB）
    let jpg: Buffer | null = null;
    for (const quality of [100, 95, 90, 85, 80, 75, 70, 65, 60, 55, 50, 45, 40]) {
      const candidate = await sharp({
        create: {
          width: 900,
          height: 900,
          channels: 3,
          background: { r: 128, g: 128, b: 128 },
          noise: { type: "gaussian", mean: 128, sigma: 30 },
        },
      })
        .jpeg({ quality })
        .toBuffer();
      if (candidate.byteLength <= 384 * 1024) {
        jpg = candidate;
        break;
      }
    }
    expect(jpg).not.toBeNull();
    expect(jpg!.byteLength).toBeGreaterThan(150 * 1024);

    const bandDir = path.join(getSessionDir(SESSION_ID), "images", "band");
    fs.mkdirSync(bandDir, { recursive: true });
    const insidePath = path.join(bandDir, "uploaded.jpg");
    fs.writeFileSync(insidePath, jpg!);

    const { toolParts } = await runWithResponse({
      content: "ok",
      imageRefs: [
        { url: insidePath, refType: "local", media_type: "image/jpeg" },
      ],
    });

    const image = toolImages(toolParts)[0];
    // 转正为原引用（未被压缩到 150KB 工具预算）
    expect(image.url).toBe(
      "sessions/test-session-001/images/band/uploaded.jpg",
    );
    expect(image.bytes).toBe(jpg!.byteLength);
  });

  it("imageRefs（会话目录内但超体积）→ 不转正，缩放落副本", async () => {
    // 高斯噪声 JPEG 压缩率极差，稳定超过 100KB 预算
    const oversize = await sharp({
      create: {
        width: 1200,
        height: 1200,
        channels: 3,
        background: { r: 128, g: 128, b: 128 },
        noise: { type: "gaussian", mean: 128, sigma: 30 },
      },
    })
      .jpeg({ quality: 100 })
      .toBuffer();
    expect(oversize.byteLength).toBeGreaterThan(100 * 1024);
    const oversizeDir = path.join(getSessionDir(SESSION_ID), "images", "oversize");
    fs.mkdirSync(oversizeDir, { recursive: true });
    const insidePath = path.join(oversizeDir, "big.jpg");
    fs.writeFileSync(insidePath, oversize);

    const { toolParts } = await runWithResponse({
      content: "ok",
      imageRefs: [
        { url: insidePath, refType: "local", media_type: "image/jpeg" },
      ],
    });

    const image = toolImages(toolParts)[0];
    // 走了日期目录副本，而不是原样引用超体积文件
    expect(image.url).toMatch(
      /^sessions\/test-session-001\/images\/\d{8}\//,
    );
    expect(image.url).not.toBe(
      "sessions/test-session-001/images/oversize/big.jpg",
    );
    const physical = path.join(
      getSessionDir(SESSION_ID),
      "images",
      image.url.replace(/^sessions\/[^/]+\/images\//, ""),
    );
    expect(fs.existsSync(physical)).toBe(true);
    // 工具图走独立预算（CHAT_TOOL_IMAGE_TARGET_KB 默认 150KB），不是上传预算 384KB
    expect(fs.statSync(physical).size).toBeLessThanOrEqual(150 * 1024);
    expect(fs.statSync(physical).size).toBeLessThan(oversize.byteLength);
  });

  it("images（base64，MCP 兜底形态）→ 解码物化，session 引用", async () => {
    const png = await sharp({
      create: {
        width: 50,
        height: 50,
        channels: 3,
        background: { r: 0, g: 0, b: 255 },
      },
    })
      .png()
      .toBuffer();

    const { toolParts } = await runWithResponse({
      content: "screenshot ready",
      images: [{ media_type: "image/png", data: png.toString("base64") }],
    });

    const image = toolImages(toolParts)[0];
    expect(image.refType).toBe("session");
    expect(image.url).toMatch(
      /^sessions\/test-session-001\/images\/\d{8}\/tool-image/,
    );
    const physical = path.join(
      getSessionDir(SESSION_ID),
      "images",
      image.url.replace(/^sessions\/[^/]+\/images\//, ""),
    );
    expect(fs.existsSync(physical)).toBe(true);
    expect(JSON.stringify(toolParts)).not.toMatch(/data:image/);
  });

  it("imageRefs 指向失效路径 → 跳过该图并以文本告知模型，回合不失败", async () => {
    const { toolParts } = await runWithResponse({
      content: "view this",
      imageRefs: [
        {
          url: path.join(tmpRoot, "does-not-exist.png"),
          refType: "local",
          media_type: "image/png",
        },
      ],
    });

    const block = toolResultBlock(toolParts);
    expect(block.content).toContain("[image unavailable:");
    expect(block.images).toBeUndefined();
    expect(JSON.stringify(toolParts)).not.toMatch(/data:image/);
  });

  it("imageRefs 指向 sharp 解不了的 BMP（RLE8）→ 不降级内联，以文本告知模型", async () => {
    // 事故回归（网关 400：仅支持 png/jpeg/gif/webp）：
    // 8bpp + RLE8 压缩的 BMP（嵌入式 U-Boot logo 的典型格式）sharp 解不了 → 物化失败。
    // 文件只有几十 KB，修复前会通过 512KB 体积闸门、以 image/bmp 原样内联发给网关。
    const bmpDir = path.join(tmpRoot, "bmp");
    fs.mkdirSync(bmpDir, { recursive: true });
    const bmpPath = path.join(bmpDir, "logo.bmp");
    fs.writeFileSync(bmpPath, makeRle8Bmp(1920, 1080));

    const { toolParts } = await runWithResponse({
      content: "Image loaded successfully.",
      imageRefs: [
        {
          url: bmpPath,
          refType: "local",
          // 与 image_view 插件一致：MIME 按扩展名猜，不看字节
          media_type: "image/bmp",
          name: "logo.bmp",
        },
      ],
    });

    const block = toolResultBlock(toolParts);
    // 关键断言：任何情况下都不能出现 bmp 的 data: URL
    expect(block.images).toBeUndefined();
    expect(JSON.stringify(toolParts)).not.toMatch(/data:image/);
    expect(block.content).toContain("[image unavailable:");
    expect(block.content).toContain("logo.bmp");
    // 回合不失败：能走到这里说明 tool-result 块照常产出（抛错会让整个用例 reject）
    expect(block.isError).toBe(false);
  });

  it("imageRefs 指向合法 JPEG 但物化失败 → 不内联，以文本告知，不产生 data: URL", async () => {
    // 字节合法（魔数可识别）只是物化环节出错 → 允许原样内联，但 MIME 不能照抄声明
    const jpgDir = path.join(tmpRoot, "misdeclared");
    fs.mkdirSync(jpgDir, { recursive: true });
    const jpgPath = path.join(jpgDir, "photo.jpg");
    const jpg = await sharp({
      create: { width: 20, height: 20, channels: 3, background: { r: 9, g: 8, b: 7 } },
    })
      .jpeg()
      .toBuffer();
    fs.writeFileSync(jpgPath, jpg);
    const saveSpy = jest
      .spyOn(SessionImageStore.prototype, "save")
      .mockRejectedValue(new Error("disk full"));

    const { toolParts } = await runWithResponse({
      content: "ok",
      imageRefs: [
        // 扩展名是 .jpg 但声明成了 bmp（模拟插件猜错）：内联 MIME 必须按魔数给 jpeg
        { url: jpgPath, refType: "local", media_type: "image/bmp", name: "photo.jpg" },
      ],
    });
    saveSpy.mockRestore();

    const block = toolResultBlock(toolParts);
    expect(block.images).toBeUndefined();
    expect(block.content).toContain("[image unavailable:");
    expect(block.content).toContain("disk full");
    expect(JSON.stringify(toolParts)).not.toMatch(/data:image/);
  });

  it("images base64 损坏 → 不内联，以文本告知模型，回合不失败", async () => {
    // 非法图片字节：transcode 失败，且字节魔数认不出（不是任何可内联格式）→ 不降级内联。
    // 修复前这里会照抄声明的 image/png 原样内联，把网关不收的字节发出去（400 事故根因）。
    const garbage = Buffer.from("not-an-image-at-all").toString("base64");
    const { toolParts } = await runWithResponse({
      content: "here",
      images: [{ media_type: "image/png", data: garbage }],
    });

    const block = toolResultBlock(toolParts);
    expect(block.content).toContain("[image unavailable:");
    expect(block.content).toContain("tool-image");
    expect(block.images).toBeUndefined();
    expect(JSON.stringify(toolParts)).not.toMatch(/data:image/);
  });

  it("images base64 是合法 PNG 但转码失败 → 不内联，以文本告知，不产生 data: URL", async () => {
    // 字节本身是合法可内联格式、只是转码环节出问题（如落盘失败）→ 允许原样内联。
    // 用 spyOn 让 SessionImageStore.save 抛错来模拟「转码/落盘失败但字节合法」。
    const png = await sharp({
      create: { width: 20, height: 20, channels: 3, background: { r: 1, g: 2, b: 3 } },
    })
      .png()
      .toBuffer();
    const saveSpy = jest
      .spyOn(SessionImageStore.prototype, "save")
      .mockRejectedValue(new Error("disk full"));

    const { toolParts } = await runWithResponse({
      content: "here",
      // 故意声明错 MIME：降级 ref 的 mediaType 必须按魔数纠正，不能照抄声明
      images: [{ media_type: "image/webp", data: png.toString("base64") }],
    });
    saveSpy.mockRestore();

    const block = toolResultBlock(toolParts);
    expect(block.images).toBeUndefined();
    expect(block.content).toContain("[image unavailable:");
    expect(block.content).toContain("disk full");
    expect(JSON.stringify(toolParts)).not.toMatch(/data:image/);
  });

  it("工具返回 data: URL 文件 → 拒绝写入 JSONL，以文本告知模型", async () => {
    const { toolParts } = await runWithResponse({
      content: "ok",
      files: [
        {
          mediaType: "application/pdf",
          bytes: 3,
          name: "inline.pdf",
          url: "data:application/pdf;base64,QUJD",
        },
      ],
    });

    const block = toolResultBlock(toolParts);
    expect(block.files).toBeUndefined();
    expect(block.content).toContain("[file unavailable:");
    expect(block.content).toContain("inline data URL is not supported");
    expect(JSON.stringify(toolParts)).not.toContain("data:application/pdf");
  });

  it("图片内嵌 tool-result，不再生成隐藏 user 消息；SSE 条目同带图片", async () => {
    const png = await sharp({
      create: {
        width: 30,
        height: 30,
        channels: 3,
        background: { r: 255, g: 255, b: 0 },
      },
    })
      .png()
      .toBuffer();
    const { toolParts, toolEvent } = await runWithResponse({
      toolCallId: "call_1",
      name: "image_view",
      content: "loaded",
      images: [{ media_type: "image/png", data: png.toString("base64") }],
    });

    // 只有一条 tool 结果消息，没有隐藏 user 消息
    expect(toolParts).toHaveLength(1);
    expect(toolParts[0].role).toBe("tool");
    expect(toolParts.some((m) => m.role === "user")).toBe(false);

    const block = toolResultBlock(toolParts);
    expect(block.name).toBe("image_view");
    expect(block.toolCallId).toBe("call_1");
    expect(block.images).toHaveLength(1);
    expect(JSON.stringify(toolParts)).not.toMatch(/data:image/);

    // 实时 SSE 条目同样携带图片引用（前端工具结果区据此渲染）
    expect(toolEvent.toolCallsResponse[0].images).toHaveLength(1);
    expect(toolEvent.toolCallsResponse[0].images[0].refType).toBe("session");
  });
});
