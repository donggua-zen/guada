import { describe, expect, it } from "vitest";
import {
  DEFAULT_SPEECH_SETTINGS,
  isSpeechFieldVisible,
  normalizeVoiceSettings,
} from "./settings";
import type { SpeechEngineConfigField } from "@/services/modules/speech.api";

describe("normalizeVoiceSettings", () => {
  it("缺省即默认关闭，朗读引擎为浏览器", () => {
    const settings = normalizeVoiceSettings({});
    expect(settings.asrEnabled).toBe(false);
    expect(settings.ttsEnabled).toBe(false);
    expect(settings.asrEngineId).toBeNull();
    expect(settings.ttsEngineId).toBe(DEFAULT_SPEECH_SETTINGS.ttsEngineId);
    expect(settings.engineConfigs).toEqual({});
  });

  it("旧的 openai-compatible / provider 直选配置回落，不再指向已删除引擎", () => {
    const settings = normalizeVoiceSettings({
      asrEnabled: true,
      asrEngineId: "openai-compatible",
      asrProviderId: "openai",
      asrModel: "whisper-1",
      ttsEnabled: true,
      ttsEngine: "provider",
      ttsEngineId: "openai-compatible",
      ttsVoice: "alloy",
      engineConfigs: {
        "openai-compatible": { providerId: "openai" },
        "deepseek-speech": { credentialMode: "manual" },
      },
    } as unknown as Parameters<typeof normalizeVoiceSettings>[0]);
    expect(settings.asrEngineId).toBeNull();
    expect(settings.ttsEngineId).toBe("browser");
    expect(settings.engineConfigs["openai-compatible"]).toBeUndefined();
    expect(settings.engineConfigs["deepseek-speech"]).toEqual({
      credentialMode: "manual",
    });
    expect(settings.ttsVoice).toBe("alloy");
  });

  it("夹取非法语速/时长，保留其他引擎配置", () => {
    const settings = normalizeVoiceSettings({
      ttsSpeed: 9,
      asrMaxDurationSeconds: 999,
      engineConfigs: { "deepseek-speech": { providerId: "deepseek" } },
    });
    expect(settings.ttsSpeed).toBe(2);
    expect(settings.asrMaxDurationSeconds).toBe(120);
    expect(settings.engineConfigs["deepseek-speech"]).toEqual({
      providerId: "deepseek",
    });
  });
});

describe("isSpeechFieldVisible", () => {
  const providerField: SpeechEngineConfigField = {
    key: "providerId",
    type: "provider",
    showWhen: { key: "credentialMode", equals: ["provider"] },
    appliesTo: ["asr", "tts"],
  };
  const apiKeyField: SpeechEngineConfigField = {
    key: "apiKey",
    type: "password",
    showWhen: { key: "credentialMode", equals: ["manual"] },
    appliesTo: ["asr", "tts"],
  };

  it("provider 模式显示供应商字段，隐藏手动 Key", () => {
    const config = { credentialMode: "provider" };
    expect(isSpeechFieldVisible(providerField, "asr", config)).toBe(true);
    expect(isSpeechFieldVisible(apiKeyField, "asr", config)).toBe(false);
  });

  it("manual 模式显示手动 Key，隐藏供应商字段", () => {
    const config = { credentialMode: "manual" };
    expect(isSpeechFieldVisible(providerField, "tts", config)).toBe(false);
    expect(isSpeechFieldVisible(apiKeyField, "tts", config)).toBe(true);
  });

  it("appliesTo 不匹配时不可见", () => {
    const asrOnly: SpeechEngineConfigField = {
      key: "asrModel",
      type: "text",
      appliesTo: ["asr"],
    };
    expect(isSpeechFieldVisible(asrOnly, "tts", {})).toBe(false);
    expect(isSpeechFieldVisible(asrOnly, "asr", {})).toBe(true);
  });

  it("无 equals 时按条件字段非空判断", () => {
    const conditional: SpeechEngineConfigField = {
      key: "x",
      type: "text",
      showWhen: { key: "enabled" },
    };
    expect(isSpeechFieldVisible(conditional, "asr", { enabled: "" })).toBe(false);
    expect(isSpeechFieldVisible(conditional, "asr", { enabled: "1" })).toBe(true);
  });
});
