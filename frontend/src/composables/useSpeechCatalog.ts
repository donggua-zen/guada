import { computed, ref } from "vue";
import { apiService } from "@/services/ApiService";
import type {
  SpeechCatalog,
  SpeechEngineOption,
} from "@/services/modules/speech.api";
import type { SpeechGroupSettings } from "@/types/service";

/**
 * 语音能力目录单例。
 *
 * 这是麦克风/朗读按钮显隐的唯一依据：
 * - 默认关闭时 catalog.asr.ready / tts.ready 均为 false，按钮不渲染；
 * - 设置保存后由 update() 直接写入服务端返回的最新 catalog，按钮即时生效。
 *
 * 请求只在首次挂载或显式 refresh 时发出，模块级缓存避免每个回合/按钮各拉一次。
 */
const catalog = ref<SpeechCatalog | null>(null);
const loading = ref(false);
const loadFailed = ref(false);
let pending: Promise<SpeechCatalog | null> | null = null;

async function load(force = false): Promise<SpeechCatalog | null> {
  if (catalog.value && !force) return catalog.value;
  if (pending) return pending;

  loading.value = true;
  loadFailed.value = false;
  pending = apiService
    .fetchSpeechCatalog()
    .then((result) => {
      catalog.value = result;
      return result;
    })
    .catch((error) => {
      console.warn("[speech] 语音能力目录加载失败", error);
      loadFailed.value = true;
      return null;
    })
    .finally(() => {
      loading.value = false;
      pending = null;
    });

  return pending;
}

async function update(patch: Partial<SpeechGroupSettings>): Promise<SpeechCatalog> {
  const next = await apiService.updateSpeechSettings(patch);
  catalog.value = next;
  return next;
}

export function useSpeechCatalog() {
  return {
    catalog,
    loading,
    loadFailed,
    /** 首次使用/挂载时调用（有缓存则不发请求） */
    ensureLoaded: (force = false) => load(force),
    /** 设置保存：服务端直接返回最新 catalog */
    update,
    /** 强制刷新（插件启停等外部变化） */
    refresh: () => load(true),
    /** 语音输入是否可用（已启用 + 所选引擎配置完整） */
    asrReady: computed(() => catalog.value?.asr.ready === true),
    /** 朗读是否可用（已启用 + 浏览器引擎或所选引擎配置完整） */
    ttsReady: computed(() => catalog.value?.tts.ready === true),
    settings: computed(() => catalog.value?.settings ?? null),
    providers: computed(() => catalog.value?.providers ?? []),
    asrEngines: computed<SpeechEngineOption[]>(
      () => catalog.value?.asr.engines ?? [],
    ),
    ttsEngines: computed<SpeechEngineOption[]>(
      () => catalog.value?.tts.engines ?? [],
    ),
    limits: computed(() => catalog.value?.limits ?? null),
  };
}
