/**
 * Mock API 服务
 * 提供开发环境下的 Mock 模式支持
 */

import type { FileRef } from "@/types/stream/content-block.types";
import type { StreamEvent } from "@/types/service";
import type { MockConfig } from "../mockStreamService";

/**
 * 创建 Mock 模式的方法集合（延迟加载配置）
 */
export function createMockMethods() {
  // 缓存配置，避免重复加载
  let cachedConfig: MockConfig | null = null;
  let configPromise: Promise<MockConfig> | null = null;

  // 异步加载配置的函数
  async function loadMockConfig(): Promise<MockConfig> {
    if (cachedConfig) return cachedConfig;
    if (configPromise) return configPromise;

    configPromise = (async () => {
      let defaultConfig: MockConfig = {};
      const scenarioName =
        localStorage.getItem("VITE_MOCK_SCENARIO") ||
        import.meta.env.VITE_MOCK_SCENARIO;

      if (scenarioName) {
        try {
          const { getScenarioConfig } = await import("../mockStreamService");
          defaultConfig = getScenarioConfig(scenarioName);
        } catch (e) {
          console.warn("[Mock] 场景配置加载失败:", e);
        }
      }

      // 支持自定义配置覆盖
      const customConfigStr =
        localStorage.getItem("VITE_MOCK_CUSTOM_CONFIG") ||
        import.meta.env.VITE_MOCK_CUSTOM_CONFIG;
      if (customConfigStr) {
        try {
          defaultConfig = { ...defaultConfig, ...JSON.parse(customConfigStr) };
        } catch (e) {
          console.warn("[Mock] 自定义配置解析失败:", e);
        }
      }

      cachedConfig = defaultConfig;
      console.log("[Mock] 配置已加载", defaultConfig);
      return defaultConfig;
    })();

    return configPromise;
  }

  // Mock 的 chat 方法
  const mockChat = async function* (
    params: {
      sessionId: string;
      regenerationMode?: string | null;
      assistantMessageId?: string | null;
      resumeData?: unknown;
      userMessage?: {
        id?: string;
        content?: string;
        files?: string[];
        replaceTurnId?: string;
        knowledgeBaseIds?: string[];
      };
    }
  ): AsyncGenerator<StreamEvent, void, unknown> {
    // 首次调用时加载配置
    const config = await loadMockConfig();

    const {
      sessionId,
      regenerationMode,
      assistantMessageId,
      userMessage,
    } = params;

    console.log(`[Mock] 拦截 chat 请求:`, {
      sessionId,
      regenerationMode,
      assistantMessageId,
      content: userMessage?.content ? userMessage.content.substring(0, 50) + (userMessage.content.length > 50 ? "..." : "") : undefined,
    });

    // enableReasoning 已废弃，移除相关逻辑

    // 动态导入 Mock 服务
    const { mockChatStream } = await import("../mockStreamService");

    try {
      yield* mockChatStream(
        sessionId,
        config,
        assistantMessageId,
        regenerationMode,
      );
    } catch (error) {
      console.error("[Mock] 模拟错误:", error);
      throw error;
    }
  };

  // Mock 的 createMessage 方法
  const mockCreateMessage = async (
    sessionId: string,
    content: string,
    files: FileRef[] = [],
    replaceTurnId: string | null = null,
    knowledgeBaseIds?: string[],
  ): Promise<unknown> => {
    console.log(`[Mock] 拦截 createMessage 请求:`, {
      sessionId,
      content: content.substring(0, 50) + (content.length > 50 ? "..." : ""),
      filesCount: files.length,
      replaceTurnId,
      knowledgeBaseIds,
    });

    // 模拟延迟
    await new Promise((resolve) => setTimeout(resolve, 100));

    // 生成模拟的消息 ID
    const mockMessageId = `mock_msg_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    const now = new Date().toISOString();

    // 返回模拟的用户消息
    return {
      id: mockMessageId,
      sessionId,
      role: "user",
      content,
      files: files || [],
      parentId: replaceTurnId,
      currentVersionId: null,
      state: {
        isStreaming: false,
        isThinking: false,
      },
      createdAt: now,
      updatedAt: now,
      contents: [
        {
          content: content,
          additionalKwargs: {},
        },
      ],
    };
  };

  return {
    chat: mockChat,
    createMessage: mockCreateMessage,
  };
}

/**
 * 读取 mock 开关的本地覆盖值；没有可用 storage 时返回 null（视为未设置）。
 *
 * 不能直接读 `localStorage.getItem`：这行在模块加载期（ApiService 单例构造）执行，
 * 而「没有 storage」的环境不止一种——Node 测试环境/SSR 里可能只有实验性的全局
 * `localStorage` 却没有 `getItem`，浏览器禁用存储时连**访问** `localStorage` 都会抛
 * SecurityError。两种情况都必须退化为「未设置」，让下面的环境变量分支接管。
 */
function readMockFlagFromStorage(): string | null {
  try {
    const storage = globalThis.localStorage;
    return typeof storage?.getItem === "function"
      ? storage.getItem("VITE_ENABLE_MOCK")
      : null;
  } catch {
    return null;
  }
}

/**
 * 检查是否应该启用 Mock
 */
export function shouldEnableMock(): boolean {
  // 生产环境强制禁用
  if (import.meta.env.PROD) {
    return false;
  }

  // 优先从 localStorage 读取
  const localStorageEnabled = readMockFlagFromStorage();
  if (localStorageEnabled !== null) {
    return localStorageEnabled === "true";
  }

  // 降级到环境变量
  return import.meta.env.VITE_ENABLE_MOCK === "true";
}
