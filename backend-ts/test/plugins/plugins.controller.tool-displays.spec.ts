/// <reference types="jest" />
import { PluginsController } from "../../src/modules/plugins/plugins.controller";
import { NlsService } from "../../src/modules/plugins/i18n/nls.service";
import { ImageRecognitionPlugin } from "../../src/modules/plugins/builtins/image-recognition.plugin";
import langZh from "../../src/modules/plugins/builtins/image-recognition.lang.zh.json";
import langEn from "../../src/modules/plugins/builtins/image-recognition.lang.en.json";

/**
 * 工具展示注册表（/plugins/tool-displays）里的看图工具条目。
 *
 * 前端按**工具名**查这张表渲染工具行（图标 + 文案），不消费 actionType。
 * image_recognize 并入 image_view 后不再注册，但历史会话的 JSONL 里仍有它的调用块——
 * 注册表必须保留一条 legacy 映射，旧会话才不会退化成通用图标 +「已调用 image_recognize」。
 */

const PLUGIN_ID = "image_recognition";

/**
 * 用插件的**真实**注册信息构造 resolved 条目（display 字段映射与 toolkit.ts 一致），
 * NLS 用真实语言包——这样语言包里少一个 key 或工具引用了不存在的 key 都会在这里暴露。
 */
async function loadImagePlugin() {
  const tools: any[] = [];
  const plugin = new ImageRecognitionPlugin({} as any, {} as any, {} as any, {} as any);
  await (plugin as any).onLoad({
    registerNls: () => undefined,
    registerToolKit: (def: any) => {
      def.onLoad({ registerTool: (tool: any) => tools.push(tool) });
      return {};
    },
  } as any);
  const allTools = tools.map((tool) => ({
    name: tool.name,
    displayText: tool.display.text,
    displayAggregate: tool.display.aggregate,
    argsKey: tool.display.argsKey,
    descriptionKey: tool.descriptionKey,
    argsCountUnit: tool.argsCountUnit,
    icon: tool.display.icon,
    displayRenderer: tool.display.renderer,
  }));
  const nlsService = new NlsService();
  nlsService.registerBundle(PLUGIN_ID, "zh", langZh);
  nlsService.registerBundle(PLUGIN_ID, "en", langEn);
  return { allTools, nlsService };
}

function makeController(allTools: any[], nlsService: NlsService) {
  return new PluginsController(
    { resolvePlugins: async () => [{ plugin: { id: PLUGIN_ID }, allTools }] } as any,
    {} as any,
    nlsService,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  );
}

describe("tool-displays：看图工具条目", () => {
  it("image_view：两个互斥工具包注册同名工具，NLS 文案全部可解析（无残留 %key%）", async () => {
    const { allTools, nlsService } = await loadImagePlugin();

    const result = await makeController(allTools, nlsService).getToolDisplays();

    // 纯文本 / 多模态两个工具包都注册 image_view；image_recognize 不再出现在注册工具里。
    // 展示映射按名覆盖，两份 display 配置相同，结果只有一条。
    expect(allTools.map((t) => t.name)).toEqual(["image_view", "image_view"]);
    expect(result.image_view).toMatchObject({
      icon: "vision",
      argsKey: "image_path",
      text: { executing: "正在查看图片", completed: "已查看图片" },
      aggregate: { executing: "正在查看{n}张图片", completed: "已查看{n}张图片" },
    });
    expect(JSON.stringify(result.image_view)).not.toContain("%");
  });

  it("image_recognize：已不再注册，但历史会话的展示映射仍可解析（中 / 英）", async () => {
    const { allTools, nlsService } = await loadImagePlugin();
    const controller = makeController(allTools, nlsService);

    const zh = await controller.getToolDisplays();
    expect(zh.image_recognize).toMatchObject({
      icon: "vision",
      argsKey: "image_path",
      text: { executing: "正在识别图片", completed: "已识别图片" },
      aggregate: { executing: "正在识别{n}张图片", completed: "已识别{n}张图片" },
    });

    const en = await controller.getToolDisplays("en-US");
    expect(en.image_recognize.text).toEqual({
      executing: "Recognizing image",
      completed: "Recognized image",
    });
    // 两个条目互不覆盖
    expect(en.image_view.text.completed).toBe("Viewed image");
  });

  it("仍在注册时以实际注册为准（回滚 / 过渡期不被 legacy 映射顶掉）", async () => {
    const { allTools, nlsService } = await loadImagePlugin();
    const registered = {
      name: "image_recognize",
      displayText: { executing: "自定义-执行中", completed: "自定义-已完成" },
      displayAggregate: undefined,
      argsKey: "image_path",
      icon: "custom-icon",
    };

    const result = await makeController([...allTools, registered], nlsService).getToolDisplays();

    expect(result.image_recognize.text.completed).toBe("自定义-已完成");
    expect(result.image_recognize.icon).toBe("custom-icon");
  });

  it("两个工具包的名字键已恢复，且保留历史展示要用的 image_recognize.*", async () => {
    const { allTools } = await loadImagePlugin();
    const referencedKeys = JSON.stringify(allTools).match(/%([^%]+)%/g) ?? [];

    // 工具引用的每个 key 都在语言包里（中英都有）
    for (const raw of referencedKeys) {
      const key = raw.slice(1, -1);
      expect(langZh[key]).toBeDefined();
      expect(langEn[key]).toBeDefined();
    }
    // 两个互斥工具包各有名字/描述；image_recognize.* 仅供 legacy 展示映射
    expect(langZh["imageRecognition.toolkitName"]).toBe("图像识别");
    expect(langZh["imageRecognition.toolkitDescription"]).toContain("识别图片内容");
    expect(langZh["image_recognize.completed"]).toBe("已识别图片");
  });
});
