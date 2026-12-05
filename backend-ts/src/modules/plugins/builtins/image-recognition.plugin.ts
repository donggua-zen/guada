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
import { resolveThinkingEffort } from "../../llm-core/utils/model-config.helper";
import { toRuntimeProviderConfig } from "../../llm-core/utils/provider-runtime.util";
import { PluginApi, ImageContent } from "../api/plugin-api";
import {
  beginStep,
  toStepErrorInfo,
  type StepBracketWriter,
  type StepHandle,
} from "../../chat/step-recorder";
import { z } from "zod";
import {
  supportsMultimodal,
  ensureWithinPixelLimit,
} from "../utils/vision-utils";
import { assertViewableImageFile } from "../utils/image-viewable.util";
import langZh from "./image-recognition.lang.zh.json";
import langEn from "./image-recognition.lang.en.json";

const DEFAULT_PROMPT =
  "Describe the content of this image in detail, including but not limited to: the main subject, people, objects, scenes, text (if any), colors, and composition.";

const MIME_TYPES: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  tiff: "image/tiff",
};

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
    // ── Toolkit 1: image_recognize (text-only models) ──
    // Loads only when the current model does NOT support multimodal input.
    // Calls a separate vision model to produce a text description.
    api.registerToolKit({
      id: "image_recognition",
      name: "%imageRecognition.toolkitName%",
      description: "%imageRecognition.toolkitDescription%",
      loadMode: "eager",
      activator:
        "Use this toolkit when you need to recognize image content from a user-provided image path and return a detailed description.",
      handler: (ctx) => ({
        loadMode: supportsMultimodal(ctx)
          ? ("none" as const)
          : ("eager" as const),
      }),
      onLoad: (toolkit) => {
        toolkit.registerTool({
          name: "image_recognize",
          description:
            "Recognize image content and return a detailed text description. Pass image_path for the image file (absolute path, or a path relative to the session workspace).",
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
                "Custom prompt to guide the image recognition, e.g. 'What text is shown in this image?' or 'Describe the layout of this UI screenshot.' If not provided, a default detailed-description prompt is used.",
              ),
          }),
          execute: async (args, ctx, abortSignal) => {
            const { image_path, prompt } = args;
            const physicalPath = await this.resolveImagePath(
              image_path,
              ctx,
            );
            return this.recognizeImageViaVisionModel(
              physicalPath,
              prompt,
              abortSignal,
              // 轨迹：识别调用 step 括号留痕（ctx.session 即会话上下文写入面）
              ctx?.session,
            );
          },
          display: {
            actionType: "recognize",
            text: { executing: "%image_recognize.executing%", completed: "%image_recognize.completed%" },
            aggregate: { executing: "%image_recognize.aggregate.executing%", completed: "%image_recognize.aggregate.completed%" },
            argsKey: "image_path",
            icon: "vision",
          },
          readOnly: true,
        });
      },
    });

    // ── Toolkit 2: image_view (multimodal models) ──
    // Loads only when the current model supports multimodal input.
    // Returns the image as a disk reference (imageRefs) via the structured
    // ToolResult protocol — the engine materializes it into the session images
    // directory and injects it, letting the LLM see the image directly without
    // a separate vision model call.
    api.registerToolKit({
      id: "image_view",
      name: "%imageRecognition.imageViewName%",
      description: "%imageRecognition.imageViewDescription%",
      loadMode: "eager",
      activator:
        "Use this toolkit when you need to view or analyze an image from a image path. The image will be returned to you directly for visual analysis.",
      handler: (ctx) => ({
        loadMode: supportsMultimodal(ctx)
          ? ("eager" as const)
          : ("none" as const),
      }),
      onLoad: (toolkit) => {
        toolkit.registerTool({
          name: "image_view",
          description:
            'View an image file from the file system and return it for visual analysis.',
          inputSchema: z.object({
            image_path: z
              .string()
              .describe(
                "Path to the image file. Can be an absolute path, or a path relative to the session workspace",
              ),
          }),
          execute: async (args, ctx) => {
            const { image_path } = args;
            const physicalPath = this.workspaceService.resolveFilePath(
              image_path,
              ctx?.session.workspacePath,
            );

            // 读字节并判定可查看性（扩展名白名单 + sharp 探测）。
            // 必须在回传引用之前做：否则解不了的图要到引擎物化时才失败，而模型已经
            // 收到「Image loaded successfully」——文案自相矛盾，模型得自己推断要转格式。
            // 这里直接失败，模型立刻知道图不可用以及该怎么办。探测只读头部元数据，
            // 不解码像素（大图约 1ms），开销可忽略。
            const bytes = await fs.readFile(physicalPath);
            const probed = await assertViewableImageFile(physicalPath, bytes);

            // 图片已在磁盘上：直接回传引用，由引擎统一物化进会话 images 目录。
            // 不在插件层转 base64——那条往返链曾把 base64 内联进快照 jsonl；
            // 体积/像素归一化由引擎落盘步骤（transcode 体积阶梯）负责。
            // media_type 取**字节探测出的真实格式**，不按扩展名猜：扩展名会说谎
            //（.png 里装 JPEG、.jpg 实为 WebP），声明错了下游要么转码失败、
            // 要么把错的 MIME 发给模型。
            return {
              content: "Image loaded successfully. It will be injected as a subsequent user message in the current conversation for your visual analysis.",
              imageRefs: [
                {
                  url: physicalPath,
                  refType: "local" as const,
                  media_type: probed.mimeType,
                  bytes: bytes.byteLength,
                  name: path.basename(physicalPath),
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

  /** Call a separate vision model to recognize the image (text-only model path). */
  private async recognizeImageViaVisionModel(
    physicalPath: string,
    prompt?: string,
    abortSignal?: AbortSignal,
    /** 轨迹 step 括号写入面（ctx.session；缺省 = 不记录） */
    stepWriter?: StepBracketWriter,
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

      let imageBuffer: Buffer = await fs.readFile(physicalPath);
      imageBuffer = await ensureWithinPixelLimit(imageBuffer);
      const base64Image = imageBuffer.toString("base64");
      const ext = path.extname(physicalPath).toLowerCase().replace(".", "");
      const mimeType = MIME_TYPES[ext] ?? `image/${ext}`;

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
                bytes: 0,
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
          requestId: `image_recognize-${physicalPath}`,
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
