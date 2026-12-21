import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { THINKING_EFFORTS } from '../../src/modules/llm-core/thinking/thinking-vocabulary';

/**
 * 目录 lint：类型卡的每个模型条目必须显式声明思考能力 + compat 值域合法
 *
 * 「能力与档位分离」之后：supportsThinking 表达能不能思考，thinkingEfforts
 * 只表达档位。任何漏声明的条目都会静默变成"不能思考"——只能靠 lint 拦住。
 *
 * 规则：
 * - 非 embedding 条目必须声明 supportsThinking（布尔）
 * - 类型卡不得再出现 provider 级 thinking.defaultEfforts（那是"白送档位"的兜底）
 * - config.features 不得再出现 thinking（档位声明只属于 supportsThinking 的模型）
 * - compat.thinkingFormat 必须在 11 值词表内（legacy style 值视为未声明即失败）
 * - legacy thinking.style 不得再出现（已由 compat.thinkingFormat 取代）
 * - supportsThinking: false 与档位数组不得并存（语义冲突）
 * - on 菜单 × openrouter format = 违规（on 会被当作 effort 值发出）
 */
const CARDS_DIR = path.join(__dirname, '..', '..', 'bundled-providers');

const VALID_FORMATS = new Set([
  'openai',
  'deepseek',
  'zai',
  'qwen',
  'openrouter',
  'together',
  'baseten',
  'ant-ling',
  'string-thinking',
  'qwen-chat-template',
  'chat-template',
]);

interface CardModel {
  modelName?: string;
  modelType?: string;
  supportsThinking?: unknown;
  thinkingEfforts?: unknown;
  thinkingEffortsMap?: unknown;
  thinking?: { style?: unknown };
  compat?: { thinkingFormat?: unknown };
  config?: {
    inputCapabilities?: unknown;
    outputCapabilities?: unknown;
    features?: string[];
    contextWindow?: number;
    maxOutputTokens?: number;
  };
}

interface Card {
  type?: string;
  thinking?: { defaultEfforts?: unknown; style?: unknown };
  compat?: { thinkingFormat?: unknown };
  models?: CardModel[];
}

const cardFiles = fs
  .readdirSync(CARDS_DIR)
  .filter((f) => f.endsWith('.yaml'));

const isEmbedding = (m: CardModel) =>
  m.modelType === 'embedding' || /embedding|embed/i.test(m.modelName || '');

/** on 菜单只对有真开关字段的 format 有意义；openrouter 会把 'on' 当 effort 值发出 */
const SWITCH_FORMATS = new Set([
  'deepseek',
  'zai',
  'qwen',
  'together',
  'baseten',
  'string-thinking',
  'qwen-chat-template',
  'chat-template',
]);

const menuOf = (m: CardModel): string[] | undefined => {
  const menu = new Set<string>();
  if (Array.isArray(m.thinkingEfforts)) {
    for (const effort of m.thinkingEfforts) menu.add(String(effort));
  }
  if (m.thinkingEffortsMap && typeof m.thinkingEffortsMap === 'object') {
    for (const [key, value] of Object.entries(
      m.thinkingEffortsMap as Record<string, unknown>,
    )) {
      if (typeof value === 'string' && value) menu.add(key);
    }
  }
  return menu.size > 0 ? [...menu] : undefined;
};

describe('类型卡目录 lint', () => {
  it('存在类型卡（防路径写错导致空跑）', () => {
    expect(cardFiles.length).toBeGreaterThan(0);
  });

  for (const file of cardFiles) {
    describe(file, () => {
      const card = yaml.load(
        fs.readFileSync(path.join(CARDS_DIR, file), 'utf8'),
      ) as Card;
      const models = card?.models || [];

      it('不得声明 provider 级 thinking.defaultEfforts（能力必须逐模型声明）', () => {
        expect(card?.thinking?.defaultEfforts).toBeUndefined();
      });

      it('每个非 embedding 条目都显式声明 supportsThinking（能力必须被声明）', () => {
        const missing = models
          .filter((m) => !isEmbedding(m))
          .filter((m) => typeof m.supportsThinking !== 'boolean')
          .map((m) => m.modelName);
        expect(missing).toEqual([]);
      });

      it('supportsThinking: false 与档位数组不得并存（语义冲突）', () => {
        const offenders = models
          .filter((m) => m.supportsThinking === false && Array.isArray(m.thinkingEfforts))
          .map((m) => m.modelName);
        expect(offenders).toEqual([]);
      });

      it('卡片内 modelName 唯一', () => {
        const seen = new Set<string>();
        const duplicates: string[] = [];
        for (const m of models) {
          const name = m.modelName;
          if (!name) continue;
          if (seen.has(name)) duplicates.push(name);
          seen.add(name);
        }
        expect(duplicates).toEqual([]);
      });

      it('thinkingEfforts 必须是合法档位、无重复、按规范序排列', () => {
        const offenders: string[] = [];
        for (const m of models) {
          if (!Array.isArray(m.thinkingEfforts)) continue;
          const raw = m.thinkingEfforts.map(String);
          const normalized = raw.map((v) => (v === 'off' ? 'none' : v));
          const unknown = normalized.filter(
            (v) => !(THINKING_EFFORTS as readonly string[]).includes(v),
          );
          const deduped = Array.from(new Set(normalized));
          const order = normalized.map((v) => THINKING_EFFORTS.indexOf(v as any));
          const sorted = order.every((v, i) => i === 0 || v >= order[i - 1]);
          if (
            unknown.length > 0 ||
            deduped.length !== normalized.length ||
            !sorted
          ) {
            offenders.push(m.modelName || '(unknown)');
          }
        }
        expect(offenders).toEqual([]);
      });

      it('supportsThinking: true 必须有至少一个非 none 档位', () => {
        const offenders = models
          .filter((m) => m.supportsThinking === true)
          .filter((m) => {
            const menu = menuOf(m) ?? [];
            const nonOff = menu.filter((v) => v !== 'none' && v !== 'off');
            return nonOff.length === 0;
          })
          .map((m) => m.modelName);
        expect(offenders).toEqual([]);
      });

      it('thinkingEffortsMap 的键必须合法（不含 on），值必须是非空字符串或 null', () => {
        const offenders: string[] = [];
        for (const m of models) {
          const map = m.thinkingEffortsMap;
          if (!map || typeof map !== 'object') continue;
          for (const [key, value] of Object.entries(map as Record<string, unknown>)) {
            const normalized = key === 'off' ? 'none' : key;
            const keyOk =
              (THINKING_EFFORTS as readonly string[]).includes(normalized) &&
              normalized !== 'on';
            const valueOk =
              value === null ||
              (typeof value === 'string' && value.length > 0);
            if (!keyOk || !valueOk) {
              offenders.push(`${m.modelName}:${key}`);
            }
          }
        }
        expect(offenders).toEqual([]);
      });

      it('maxOutputTokens 不得超过 contextWindow', () => {
        const offenders: string[] = [];
        for (const m of models) {
          const ctx = m.config?.contextWindow;
          const maxOut = m.config?.maxOutputTokens;
          if (
            typeof ctx === 'number' &&
            typeof maxOut === 'number' &&
            maxOut > ctx
          ) {
            offenders.push(`${m.modelName}:${maxOut}>${ctx}`);
          }
        }
        expect(offenders).toEqual([]);
      });

      it('on 菜单 × openrouter format = 违规（on 会被当作 effort 值发出）', () => {
        const cardFormat = card?.compat?.thinkingFormat as string | undefined;
        const offenders: string[] = [];
        for (const m of models) {
          const format = (m.compat?.thinkingFormat as string | undefined) ?? cardFormat;
          const menu = menuOf(m);
          if (format === 'openrouter' && menu?.includes('on')) {
            offenders.push(m.modelName || '(unknown)');
          }
        }
        expect(offenders).toEqual([]);
      });

      it('inputCapabilities 值域合法、含 text、无重复', () => {
        const allowed = new Set(['text', 'image', 'video', 'audio', 'pdf']);
        const offenders: string[] = [];
        for (const m of models) {
          const caps = m.config?.inputCapabilities;
          if (caps === undefined) continue;
          if (!Array.isArray(caps)) {
            offenders.push(`${m.modelName}: not-array`);
            continue;
          }
          const values = caps.map(String);
          if (values.some((v) => !allowed.has(v))) {
            offenders.push(`${m.modelName}: unknown=${values.filter((v) => !allowed.has(v)).join(',')}`);
          }
          if (new Set(values).size !== values.length) {
            offenders.push(`${m.modelName}: duplicate`);
          }
          if (!isEmbedding(m) && !values.includes('text')) {
            offenders.push(`${m.modelName}: missing-text`);
          }
        }
        expect(offenders).toEqual([]);
      });

      it('outputCapabilities 仅允许 text（字段保留）', () => {
        const offenders: string[] = [];
        for (const m of models) {
          if (isEmbedding(m)) continue;
          const out = m.config?.outputCapabilities;
          if (!Array.isArray(out) || out.length !== 1 || out[0] !== 'text') {
            offenders.push(`${m.modelName}: ${JSON.stringify(out)}`);
          }
        }
        expect(offenders).toEqual([]);
      });

      it('features 不再携带 thinking 标记', () => {
        const offenders = models
          .filter((m) => (m.config?.features || []).includes('thinking'))
          .map((m) => m.modelName);
        expect(offenders).toEqual([]);
      });

      it('compat.thinkingFormat 在 11 值词表内（provider 级 + 逐模型）', () => {
        const offenders: string[] = [];
        const cardFormat = card?.compat?.thinkingFormat;
        if (cardFormat !== undefined && !VALID_FORMATS.has(cardFormat as string)) {
          offenders.push(`(provider 级: ${String(cardFormat)})`);
        }
        for (const m of models) {
          const f = m.compat?.thinkingFormat;
          if (f !== undefined && !VALID_FORMATS.has(f as string)) {
            offenders.push(`${m.modelName}: ${String(f)}`);
          }
        }
        expect(offenders).toEqual([]);
      });

      it('不再使用 legacy thinking.style（由 compat.thinkingFormat 取代）', () => {
        const offenders: string[] = [];
        if (card?.thinking?.style !== undefined) {
          offenders.push('(provider 级 thinking.style)');
        }
        for (const m of models) {
          if (m.thinking?.style !== undefined) {
            offenders.push(`${m.modelName}: thinking.style`);
          }
        }
        expect(offenders).toEqual([]);
      });
    });
  }
});
