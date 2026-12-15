import { Logger, Injectable } from "@nestjs/common";
import { promises as fs } from "fs";
import * as path from "path";
import { PluginBase } from "../base-plugin";
import { PluginContext } from "../types/plugin.types";
import { LLMService } from "../../llm-core/llm.service";
import { ProviderFileStore } from '../../llm-core/provider-file.store';
import { SettingsStorage } from "../../../common/utils/settings-storage.util";
import type { Message } from "../../../common/types/conversation.types";
import { WorkspaceService } from "../../../common/services/workspace.service";
import { SK_MOD_VISUAL } from "../../../constants/settings.constants";
import {
  acceptsImageInput,
  resolveThinkingEffort,
} from "../../llm-core/utils/model-config.helper";
import { toRuntimeProviderConfig } from "../../llm-core/utils/provider-runtime.util";
import { transcodeImage } from "../../../common/utils/image-transcode.util";
import { PluginApi } from "../api/plugin-api";
import {
  beginStep,
  toStepErrorInfo,
  type StepBracketWriter,
  type StepHandle,
} from "../../chat/step-recorder";
import { z } from "zod";
import {
  assertDecodableImage,
  assertViewableImageExtension,
} from "../utils/image-viewable.util";
import langZh from "./image-recognition.lang.zh.json";
import langEn from "./image-recognition.lang.en.json";

const DEFAULT_PROMPT =
  "Describe the content of this image in detail, including but not limited to: the main subject, people, objects, scenes, text (if any), colors, and composition.";

/**
 * 识别路径（模型不能直接收图 → 交视觉助手描述）送给视觉助手的图片最长边上限（px）。
 * transcodeImage 是 fit inside，1024 即不超过 1024×1024 ≈ 100 万像素——
 * 沿用该路径此前对视觉模型的像素上限。
 */
const VISION_INPUT_MAX_EDGE = 1024;

@Injectable()
export class ImageRecognitionPlugin extends PluginBase {
  private readonly logger = new Logger(ImageRecognitionPlugin.name);

  manifest = {
    id: "image_recognition",
    name: "%imageRecognition.name%",
    description: "%imageRecognition.description%",
    version: "1.1.0",
    category: "core" as const,
    icon: "images/plugins/image_recognition.svg",
  };

  constructor(
    private llmService: LLMService,
    private providerStore: ProviderFileStore,
    private settingsStorage: SettingsStorage,
    private workspaceService: WorkspaceService,
  ) {
    super();
  }

  async onLoad(api: PluginApi) {
    api.registerNls("zh", langZh);
    api.registerNls("en", langEn);
    // ── 看图工具：两个互斥工具包，工具名统一为 image_view ──
    // 与 L1 管线同一判据（acceptsImageInput）在 resolvePlugins 阶段二选一：
    //   多模态模型 → image_view 工具包（eager）：只暴露 image_path，返回图片引用直接看图；
    //   纯文本模型 → image_recognition 工具包（eager）：image_path + 可选 prompt，
    //                交独立视觉助手返回文字描述。
    // 两个工具包都注册同名工具 image_view，但 handler 保证同一会话只启用其中一个，
    // 因此 enabledTools / LLM 工具列表里永远只有一份正确 schema 的定义。
    // 原 image_recognize 工具名已退役（retired-tools 保留迁移提示，历史会话展示映射保留）。
    const isVisionModel = (ctx: PluginContext): boolean =>
      acceptsImageInput(ctx?.session?.getModelConfig());

    // 工具包 A：纯文本模型（识别路径）
    api.registerToolKit({
      id: "image_recognition",
      name: "%imageRecognition.toolkitName%",
      description: "%imageRecognition.toolkitDescription%",
      loadMode: "eager",
      activator:
        "Use this toolkit when you need to recognize image content from a user-provided image path and return a detailed description.",
      handler: (ctx) => ({
        loadMode: isVisionModel(ctx) ? ("none" as const) : ("eager" as const),
      }),
      onLoad: (toolkit) => {
        toolkit.registerTool({
          name: "image_view",
          description:
            "View an image file from the file system. A separate vision assistant describes it in text; an optional prompt can guide that description.",
          inputSchema: z.object({
            image_path: z
              .string()
              .describe(
                "Path to the image file. Can be an absolute path, or a path relative to the session workspace",
              ),
            prompt: z
              .string()
              .optional()
              .describe(
                "Custom prompt to guide the image description, e.g. 'What text is shown in this image?' or 'Describe the layout of this UI screenshot.'",
              ),
          }),
          execute: async (args, ctx, abortSignal) => {
            const { physicalPath, bytes } = await this.loadViewableImage(
              args.image_path,
              ctx,
            );
            // 轨迹：识别调用 step 括号留痕（ctx.session 即会话上下文写入面）
            return this.recognizeImageViaVisionModel(
              bytes,
              args.prompt,
              abortSignal,
              ctx?.session,
              physicalPath,
            );
          },
          display: {
            actionType: "view",
            text: { executing: "%image_view.executing%", completed: "%image_view.completed%" },
            aggregate: { executing: "%image_view.aggregate.executing%", completed: "%image_view.aggregate.completed%" },
            argsKey: "image_path",
            icon: "vision",
          },
          readOnly: true,
        });
      },
    });

    // 工具包 B：多模态模型（直接看图路径）
    api.registerToolKit({
      id: "image_view",
      name: "%imageRecognition.imageViewName%",
      description: "%imageRecognition.imageViewDescription%",
      loadMode: "eager",
      activator:
        "Use this toolkit when you need to view or analyze an image from an image path. The image will be returned to you directly for visual analysis.",
      handler: (ctx) => ({
        loadMode: isVisionModel(ctx) ? ("eager" as const) : ("none" as const),
      }),
      onLoad: (toolkit) => {
        toolkit.registerTool({
          name: "image_view",
          description:
            "View an image file from the file system and return it for visual analysis.",
          inputSchema: z.object({
            image_path: z
              .string()
              .describe(
                "Path to the image file. Can be an absolute path, or a path relative to the session workspace",
              ),
          }),
          execute: async (args, ctx) => {
            const { physicalPath, fileName, bytes, probed } =
              await this.loadViewableImage(args.image_path, ctx);
            // 图片已在磁盘上：直接回传引用，由引擎统一物化进会话 images 目录。
            // 不在插件层转 base64——那条往返链曾把 base64 内联进快照 jsonl；
            // 体积/像素归一化由引擎落盘步骤（transcode 体积阶梯）负责。
            // media_type 取**字节探测出的真实格式**，不按扩展名猜：声明错了下游要么
            // 转码失败、要么把错的 MIME 发给模型。
            return {
              content: "Image loaded successfully. It will be injected as a subsequent user message in the current conversation for your visual analysis.",
              imageRefs: [
                {
                  url: physicalPath,
                  refType: "local" as const,
                  media_type: probed.mimeType,
                  bytes: bytes.byteLength,
                  name: fileName,
                },
              ],
            };
          },
          display: {
            actionType: "view",
            text: { executing: "%image_view.executing%", completed: "%image_view.completed%" },
            aggregate: { executing: "%image_view.aggregate.executing%", completed: "%image_view.aggregate.completed%" },
            argsKey: "image_path",
            icon: "vision",
          },
          readOnly: true,
        });
      },
    });
  }

  /**
   * 解析路径并过「可查看性两道关」：扩展名白名单（零 IO）→ 读字节 → 按字节探测。
   *
   * 必须在回传引用/送视觉助手**之前**过：否则解不了的图要到引擎物化时才失败，
   * 而模型已经收到「Image loaded successfully」——文案自相矛盾，模型得自己推断要转格式。
   * 第 1 道零 IO：不在白名单的连文件都不读，避免把大视频、压缩包误当图片调用时
   * 先把整个文件读进内存才拒绝。第 2 道只读头部元数据、不解码像素（大图约 1ms）。
   */
  private async loadViewableImage(
    imagePath: string | undefined,
    ctx: PluginContext | undefined,
  ) {
    const physicalPath = await this.resolveImagePath(imagePath, ctx);
    const fileName = path.basename(physicalPath);
    assertViewableImageExtension(fileName);
    const bytes = await fs.readFile(physicalPath);
    const probed = await assertDecodableImage(fileName, bytes);
    return { physicalPath, fileName, bytes, probed };
  }

  /** Resolve image path to a physical file path (path-based only, no id lookup). */
  private async resolveImagePath(
    imagePath: string | undefined,
    ctx: PluginContext | undefined,
  ): Promise<string> {
    if (!imagePath) {
      throw new Error("image_path must be provided");
    }
    return this.workspaceService.resolveFilePath(
      imagePath,
      ctx?.session.workspacePath,
    );
  }

  /**
   * 调独立视觉助手描述图片（模型不能直接收图时的分支）。
   *
   * @param bytes 已通过可查看性探测的原始字节（调用方读过盘，这里不再读）
   * @param sourcePath 来源路径，仅用于轨迹 requestId（排障），不参与读盘
   */
  private async recognizeImageViaVisionModel(
    bytes: Buffer,
    prompt?: string,
    abortSignal?: AbortSignal,
    /** 轨迹 step 括号写入面（ctx.session；缺省 = 不记录） */
    stepWriter?: StepBracketWriter,
    sourcePath?: string,
  ): Promise<string> {
    let stepHandle: StepHandle | null = null;
    try {
      const visualModelId = await this.settingsStorage.getSettingValue(
        "models",
        SK_MOD_VISUAL,
      );
      if (!visualModelId) {
        throw new Error(
          "Please configure a visual assistant model in system settings (defaultVisualAssistantModelId)",
        );
      }

      const visualModelConfig = this.providerStore.findModel(visualModelId);
      if (!visualModelConfig) {
        throw new Error(
          `The configured visual assistant model (ID: ${visualModelId}) does not exist, please check system settings`,
        );
      }

      const model = visualModelConfig.modelName;
      const thinkingEffort = resolveThinkingEffort(visualModelConfig, "none");

      // 统一转 JPEG 再发：视觉助手网关普遍只收 png/jpeg/gif/webp，而白名单里的
      // tiff / heif / svg 原样发会被拒。复用引擎同款 transcodeImage（EXIF 旋转、
      // 透明拍平、体积阶梯、串行化），两条路径送给模型的字节形态由此一致。
      const { data } = await transcodeImage(bytes, {
        maxEdge: VISION_INPUT_MAX_EDGE,
      });
      const base64Image = data.toString("base64");
      const mimeType = "image/jpeg";

      const userPrompt = prompt?.trim() || DEFAULT_PROMPT;

      const messages: Message[] = [
        {
          id: "image_user",
          role: "user",
          kind: "user",
          source: { kind: "user" },
          metadata: {},
          content: [
            { type: "text", text: userPrompt },
            {
              type: "image",
              attachment: {
                mediaType: mimeType,
                bytes: data.byteLength,
                url: `data:${mimeType};base64,${base64Image}`,
              },
            },
          ],
        },
      ];

      // 轨迹：识别调用留痕（source='image_recognition'）。不记 fullInput——
      // 输入含内联 base64 图片，重复落盘会把几百 KB 数据塞进日志。
      if (stepWriter) {
        stepHandle = await beginStep(stepWriter, {
          turnId: null,
          step: 1,
          source: "image_recognition",
          model,
          provider: visualModelConfig.provider?.id,
          requestId: `image_view-${sourcePath ?? "inline"}`,
        });
      }

      let result = "";
      let finishReason: string | undefined;
      const stream = (await this.llmService.completions({
        model,
        messages,
        stream: true,
        providerConfig: toRuntimeProviderConfig(visualModelConfig.provider),
        thinkingEffort,
        abortSignal,
        purpose: "image_recognition",
      })) as AsyncGenerator<any, void, unknown>;

      for await (const chunk of stream) {
        // 规范词表：正文增量为 text_delta（text 字段）；reasoning_delta 是思考内容，不计入
        if (chunk?.type === "text_delta" && chunk.text) {
          result += chunk.text;
        } else if (chunk?.type === "finish") {
          finishReason = chunk.finishReason;
        }
      }
      await stepHandle?.end({
        ...(finishReason === undefined ? {} : { finishReason }),
      });
      if (!result.trim()) {
        this.logger.warn(
          `Image recognition returned no text (model=${model}, finishReason=${finishReason ?? "unknown"})`,
        );
      }
      return result || "Unable to recognize image content";
    } catch (error: any) {
      await stepHandle?.end({ error: toStepErrorInfo(error) });
      this.logger.error(`Image recognition failed: ${error.message}`);
      throw new Error(`Image recognition failed: ${error.message}`);
    }
  }
}
