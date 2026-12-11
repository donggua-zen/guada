import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { Message, ContentBlock } from '../../common/types/conversation.types';
import {
  TransformContext,
  kbRefProjectionStep,
  imageProjectionStep,
  imagePathAnnotationStep,
  filePathBridgeStep,
  reasoningPolicyStep,
  emptyContentCompatStep,
  isFullReasoningRelayModel,
  createDefaultMessageTransformPipeline,
} from './message-transform.pipeline';
import { fileBlockToText } from '../llm-core/utils/attachment.util';

function makeMsg(
  role: Message['role'],
  content: ContentBlock[],
  overrides: Partial<Message> & { turnId?: string | null } = {},
): Message {
  const { turnId, ...rest } = overrides;
  const msg = {
    id: rest.id ?? `m-${Math.random().toString(36).slice(2, 8)}`,
    role,
    kind: role === 'user' ? 'user' : 'model',
    source: rest.source ?? { kind: 'user' },
    metadata: rest.metadata ?? {},
    content,
  };
  // turnId 是 store 折叠视图（MessageNode）的归属标签，不属于 Message 本体
  return (turnId !== undefined ? { ...msg, turnId } : msg) as Message;
}

const text = (t: string): ContentBlock => ({
  type: 'text',
  text: t,
});

const image = (id: string): ContentBlock => ({
  type: 'image',
  attachment: {
    attachmentId: id,
    mediaType: 'image/png',
    bytes: 100,
    url: `uploads/images/${id}.png`,
  },
} as ContentBlock);

const kbRef = (id: string, name: string): ContentBlock =>
  ({
    type: 'kb-ref',
    kbRefs: [{ id, name }],
  }) as ContentBlock;

const reasoning = (summary: string): ContentBlock => ({
  type: 'reasoning',
  summary,
});

const baseCtx: TransformContext = {
  supportsImageInput: true,
  thinkingMode: false,
  reasoningCapable: false,
  providerId: 'p',
  providerProtocol: 'openai',
  modelName: 'm1',
};

// 桥接依赖 UPLOAD_ROOT_DIR（与运行时 Electron/standalone 注入同源），测试内指向临时目录
let uploadRoot = '';
beforeAll(async () => {
  uploadRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'pipeline-img-'));
  process.env.UPLOAD_ROOT_DIR = uploadRoot;
});
afterAll(async () => {
  delete process.env.UPLOAD_ROOT_DIR;
  await fs.rm(uploadRoot, { recursive: true, force: true });
});

describe('kb-ref-projection step', () => {
  it('kb-ref 块 → 引用清单文本（name/id 形状，含 description；原文块在前保留）', () => {
    const msgs = [
      makeMsg('user', [
        text('查资料'),
        {
          type: 'kb-ref',
          kbRefs: [
            { id: 'kb1', name: '产品手册', description: 'v2 说明' },
            { id: 'kb2', name: 'FAQ' },
          ],
        } as ContentBlock,
      ]),
    ];
    const out = kbRefProjectionStep.apply(msgs, baseCtx);

    expect(out).not.toBe(msgs);
    const blocks = out[0].content;
    expect(blocks).toHaveLength(2);
    expect(blocks[0].type).toBe('text'); // 用户原文不受影响
    expect(blocks[1].type).toBe('text'); // kb-ref 投影为文本
    const listing = (blocks[1] as { text: string }).text;
    expect(listing).toContain('[referenced knowledge bases]');
    expect(listing).toContain('- name: 产品手册, id: kb1, description: v2 说明');
    expect(listing).toContain('- name: FAQ, id: kb2');
    // 存储层原样保留（副本变换），前端 chips 仍可读 kbRefs
    expect(msgs[0].content[1].type).toBe('kb-ref');
  });

  it('空 kbRefs 兜底为 (none) 清单（与 token-meter/摘要口径一致）', () => {
    const msgs = [makeMsg('user', [{ type: 'kb-ref', kbRefs: [] } as ContentBlock])];
    const out = kbRefProjectionStep.apply(msgs, baseCtx);
    expect((out[0].content[0] as { text: string }).text).toContain('(none)');
  });

  it('无 kb-ref 的消息原样返回（消息对象同一引用，零拷贝；map 仅重建数组壳）', () => {
    const msgs = [makeMsg('user', [text('q')])];
    const out = kbRefProjectionStep.apply(msgs, baseCtx);
    expect(out[0]).toBe(msgs[0]);
  });
});

describe('image-projection step', () => {
  it('支持图片输入时原样透传', () => {
    const msgs = [makeMsg('user', [text('看图'), image('img1')])];
    expect(imageProjectionStep.apply(msgs, baseCtx)).toBe(msgs);
  });

  it('不支持图片输入时 image 块 → 含桥接绝对路径的英文占位文本', () => {
    const msgs = [makeMsg('user', [text('看图'), image('img1')])];
    const out = imageProjectionStep.apply(msgs, {
      ...baseCtx,
      supportsImageInput: false,
    });

    expect(out).not.toBe(msgs);
    const blocks = out[0].content;
    expect(blocks).toHaveLength(2);
    expect(blocks[1].type).toBe('text');
    const placeholder = (blocks[1] as { text: string }).text;
    expect(placeholder).toContain('Image omitted');
    // 存储引用被请求时桥接为 UPLOAD_ROOT_DIR下的绝对路径，不再出现相对引用
    expect(placeholder).toContain(
      `Image file path: ${path.join(path.resolve(uploadRoot), 'images/img1.png')}`,
    );
    expect(placeholder).not.toContain('uploads/images/img1.png');
    expect(placeholder).not.toContain('image_id');
    // 原消息对象不被修改（副本变换）
    expect(msgs[0].content[1].type).toBe('image');
  });

  it('data: 内联图无法桥接 → 占位文本明确告知无可用文件路径', () => {
    const msgs = [
      makeMsg('user', [
        {
          type: 'image',
          attachment: { attachmentId: 'x', mediaType: 'image/png', bytes: 1, url: 'data:image/png;base64,QUJD' },
        } as ContentBlock,
      ]),
    ];
    const out = imageProjectionStep.apply(msgs, {
      ...baseCtx,
      supportsImageInput: false,
    });
    const t = (out[0].content[0] as { text: string }).text;
    expect(t).toContain('No readable file path is available');
  });

  it('不支持图片输入时：占位文本里的 Image file path 用 originalPath（原件路径）', () => {
    const original = path.join(os.tmpdir(), 'originals', 'photo.png');
    const msgs = [
      makeMsg('user', [
        {
          type: 'image',
          attachment: {
            mediaType: 'image/jpeg',
            bytes: 1,
            url: 'sessions/s1/images/20260921/photo_2204_ab12cd.jpg',
            refType: 'session',
            originalPath: original,
          },
        } as ContentBlock,
      ]),
    ];
    const out = imageProjectionStep.apply(msgs, { ...baseCtx, supportsImageInput: false });
    const t = (out[0].content[0] as { text: string }).text;
    expect(t).toContain(`Image file path: ${path.normalize(original)}`);
    expect(t).not.toContain('sessions/s1/images');
  });

  it('不支持图片输入时 tool-result.images → 追加占位文本并从视图副本移除', () => {
    const msgs = [
      makeMsg('tool', [
        {
          type: 'tool-result',
          toolCallId: 'c1',
          name: 'image_view',
          content: 'loaded',
          images: [
            {
              mediaType: 'image/png',
              bytes: 100,
              url: 'uploads/images/tool.png',
            },
          ],
        } as ContentBlock,
      ]),
    ];

    const out = imageProjectionStep.apply(msgs, {
      ...baseCtx,
      supportsImageInput: false,
    });

    expect(out).not.toBe(msgs);
    const block = out[0].content[0] as {
      type: string;
      content: string;
      images?: unknown[];
    };
    expect(block.type).toBe('tool-result');
    // 视图副本移除 images（adapter 只读 content；保留会触发 fail-loud 断言误判）
    expect(block.images).toBeUndefined();
    expect(block.content).toContain('loaded');
    expect(block.content).toContain('Image omitted');
    expect(block.content).toContain(
      `Image file path: ${path.join(path.resolve(uploadRoot), 'images/tool.png')}`,
    );
    // 存储层对象不被修改（副本变换）
    expect((msgs[0].content[0] as { images?: unknown[] }).images).toHaveLength(1);
  });
});

describe('image-path-annotation step', () => {
  it('多模态模型：image 块后追加只读绝对路径注解文本块', () => {
    const msgs = [makeMsg('user', [text('看图'), image('img1')])];
    const out = imagePathAnnotationStep.apply(msgs, baseCtx);

    const blocks = out[0].content;
    expect(blocks).toHaveLength(3);
    expect(blocks[1].type).toBe('image'); // image 块原样保留
    expect(blocks[2].type).toBe('text');
    const note = (blocks[2] as { text: string }).text;
    expect(note).toContain('[Image attachment (read-only):');
    expect(note).toContain(path.join(path.resolve(uploadRoot), 'images/img1.png'));
    // 注解只附路径、不暗示调用工具（文案设计约定，见 imagePathAnnotationStep）。
    // 守卫的是**当前**的看图工具名：写死旧名 image_recognize 会让这条断言永远通过
    expect(note).not.toContain('image_view');
  });

  it('带 originalPath 时注解用用户原始路径，而不是会话副本路径', () => {
    const original = path.join(os.tmpdir(), 'originals', 'photo.png');
    const msgs = [
      makeMsg('user', [
        {
          type: 'image',
          attachment: {
            mediaType: 'image/jpeg',
            bytes: 100,
            url: 'sessions/s1/images/20260921/photo_2204_ab12cd.jpg',
            refType: 'session',
            originalPath: original,
          },
        } as ContentBlock,
      ]),
    ];
    const out = imagePathAnnotationStep.apply(msgs, baseCtx);
    const note = (out[0].content[1] as { text: string }).text;
    expect(note).toContain(path.normalize(original));
    expect(note).not.toContain('sessions/s1/images');
  });

  it('data: 内联图无物理路径 → 不追加注解', () => {
    const msgs = [
      makeMsg('user', [
        {
          type: 'image',
          attachment: { attachmentId: 'x', mediaType: 'image/png', bytes: 1, url: 'data:image/png;base64,QUJD' },
        } as ContentBlock,
      ]),
    ];
    const out = imagePathAnnotationStep.apply(msgs, baseCtx);
    expect(out).toBe(msgs);
    expect(out[0].content).toHaveLength(1);
  });

  it('不支持图片输入的模型不做注解（路径由 image-projection 负责）', () => {
    const msgs = [makeMsg('user', [image('img1')])];
    expect(imagePathAnnotationStep.apply(msgs, { ...baseCtx, supportsImageInput: false })).toBe(msgs);
  });

  it('无图片的消息不受影响', () => {
    const msgs = [makeMsg('user', [text('q')])];
    expect(imagePathAnnotationStep.apply(msgs, baseCtx)).toBe(msgs);
  });
});

describe('reasoning-policy step', () => {
  it('无思考能力：剥离 reasoning 块与签名元数据', () => {
    const msgs = [
      makeMsg('assistant', [reasoning('deep thought'), text('hi')], {
        metadata: { signature: 'sig', usage: { promptTokens: 1, completionTokens: 0, totalTokens: 1 } },
      }),
    ];
    const out = reasoningPolicyStep.apply(msgs, {
      ...baseCtx,
      thinkingMode: true,
      reasoningCapable: false,
    });
    expect(out[0].content).toHaveLength(1);
    expect(out[0].content[0].type).toBe('text');
    expect(out[0].metadata.signature).toBeUndefined();
    expect(out[0].metadata.usage).toEqual({ promptTokens: 1, completionTokens: 0, totalTokens: 1 });
  });

  it('有思考能力但用户选 none（thinkingMode=false）：历史仍保留（档位只影响请求参数）', () => {
    const msgs = [
      makeMsg('assistant', [reasoning('kept'), text('hi')], {
        source: { kind: 'model', provider: 'p', model: 'm1' },
        metadata: {
          providerId: 'p',
          providerProtocol: 'openai',
          modelName: 'm1',
        },
      }),
    ];
    const out = reasoningPolicyStep.apply(msgs, {
      ...baseCtx,
      thinkingMode: false,
      reasoningCapable: true,
      modelName: 'm1',
    });
    expect(out[0].content[0]).toMatchObject({ type: 'reasoning', summary: 'kept' });
  });

  it('非 assistant 消息不受影响', () => {
    const msgs = [makeMsg('user', [text('q')])];
    const out = reasoningPolicyStep.apply(msgs, baseCtx);
    expect(out[0].content).toHaveLength(1);
  });
});

describe('reasoning-policy step — 同模型全量 / 跨模型降级', () => {
  const thinkCtx = (overrides: Partial<TransformContext> = {}): TransformContext => ({
    ...baseCtx,
    thinkingMode: true,
    reasoningCapable: true,
    ...overrides,
  });
  const sameModelMsg = (summary: string, turnId: string, model = 'm1') =>
    makeMsg('assistant', [reasoning(summary), text('a')], {
      turnId,
      source: { kind: 'model', provider: 'p', model },
      metadata: {
        providerId: 'p',
        providerProtocol: 'openai',
        modelName: model,
        signature: `sig-${summary}`,
        redactedData: 'redacted',
        usage: { promptTokens: 3, completionTokens: 0, totalTokens: 3 },
      },
    });

  it('同模型：全部轮次保留原样（思考 + 签名元数据）', () => {
    const msgs = [sameModelMsg('old thought', 'T1'), sameModelMsg('fresh thought', 'T2')];
    const out = reasoningPolicyStep.apply(msgs, thinkCtx({ currentTurnId: 'T2', modelName: 'm1' }));
    expect(out[0].content[0]).toMatchObject({ type: 'reasoning', summary: 'old thought' });
    expect(out[0].metadata.signature).toBe('sig-old thought');
    expect(out[1].content[0]).toMatchObject({ type: 'reasoning', summary: 'fresh thought' });
    expect(out[1].metadata.signature).toBe('sig-fresh thought');
  });

  it('跨模型：全部轮次剥离思考文本与签名/redactedData', () => {
    const msgs = [sameModelMsg('old thought', 'T1', 'm0')];
    const out = reasoningPolicyStep.apply(msgs, thinkCtx({ currentTurnId: 'T2', modelName: 'm1' }));
    expect(out[0].content).toEqual([text('a')]);
    expect(out[0].metadata.signature).toBeUndefined();
    expect(out[0].metadata.redactedData).toBeUndefined();
    expect(out[0].metadata.usage).toEqual({ promptTokens: 3, completionTokens: 0, totalTokens: 3 });
  });

  it('来源未知（provider/protocol/model 身份皆空）：按跨模型剥离', () => {
    const msgs = [makeMsg('assistant', [reasoning('unknown'), text('a')], { metadata: { signature: 's' } })];
    const out = reasoningPolicyStep.apply(msgs, thinkCtx({ modelName: 'm1' }));
    expect(out[0].content).toEqual([text('a')]);
    expect(out[0].metadata.signature).toBeUndefined();
  });

  it('完整身份可作为产出模型来源（冷回放路径）', () => {
    const msgs = [makeMsg('assistant', [reasoning('r'), text('a')], {
      metadata: {
        providerId: 'p',
        providerProtocol: 'openai',
        modelName: 'm1',
        signature: 's',
      },
    })];
    const out = reasoningPolicyStep.apply(msgs, thinkCtx({ modelName: 'm1' }));
    expect(out[0].metadata.signature).toBe('s');
  });

  it('无 reasoning 的消息不做填充（空字段回填已下放 adapter）', () => {
    const msgs = [makeMsg('assistant', [text('plain')])];
    const out = reasoningPolicyStep.apply(msgs, thinkCtx({ modelName: 'm1' }));
    expect(out[0].content).toHaveLength(1);
  });
});

describe('reasoning-policy step — replayReasoningHistory=false（仅当前轮）', () => {
  const legacyCtx = (overrides: Partial<TransformContext> = {}): TransformContext => ({
    ...baseCtx,
    thinkingMode: true,
    reasoningCapable: true,
    replayReasoningHistory: false,
    ...overrides,
  });

  it('当前轮保留、历史剥离（含签名元数据）', () => {
    const msgs = [
      makeMsg('assistant', [reasoning('old'), text('a1')], {
        turnId: 'T1',
        source: { kind: 'model', provider: 'p', model: 'm1' },
        metadata: {
          providerId: 'p',
          providerProtocol: 'openai',
          modelName: 'm1',
          signature: 's1',
        },
      }),
      makeMsg('assistant', [reasoning('fresh'), text('a2')], {
        turnId: 'T2',
        source: { kind: 'model', provider: 'p', model: 'm1' },
        metadata: {
          providerId: 'p',
          providerProtocol: 'openai',
          modelName: 'm1',
          signature: 's2',
        },
      }),
    ];
    const out = reasoningPolicyStep.apply(msgs, legacyCtx({ currentTurnId: 'T2', modelName: 'm1' }));
    expect(out[0].content).toHaveLength(1);
    expect(out[0].metadata.signature).toBeUndefined();
    expect(out[1].content[0]).toMatchObject({ type: 'reasoning', summary: 'fresh' });
    expect(out[1].metadata.signature).toBe('s2');
  });

  it('currentTurnId 缺省：全部视为当前轮', () => {
    const msgs = [makeMsg('assistant', [reasoning('kept'), text('a')], {
      metadata: {
        providerId: 'p',
        providerProtocol: 'openai',
        modelName: 'm1',
        signature: 's',
      },
    })];
    const out = reasoningPolicyStep.apply(msgs, legacyCtx());
    expect(out[0].content[0]).toMatchObject({ type: 'reasoning', summary: 'kept' });
    expect(out[0].metadata.signature).toBe('s');
  });
});

describe('isFullReasoningRelayModel', () => {
  it.each([
    'deepseek-v4',
    'DeepSeek-V4-Flash',
    'deepseek-ai/DeepSeek-V4-0324',
    // 2026-09 官方改名后的 canonical 名（V4.1 Flash / V4 Pro）
    'deepseek-flash',
    'DeepSeek-Flash',
    'deepseek-ai/DeepSeek-Flash',
    'deepseek-pro',
    'deepseek-ai/DeepSeek-Pro',
  ])('命中：%s', (name) => {
    expect(isFullReasoningRelayModel(name)).toBe(true);
  });

  it.each([
    'provider/deepseek_v4-turbo',
    'deepseek-chat',
    'deepseek-reasoner',
    'deepseek-v3-pro',
    'DeepSeek-V3.2',
    'deepseek-ai/DeepSeek-R1',
    'gpt-4o',
    'claude-sonnet-4',
    '',
  ])('不命中：%s', (name) => {
    expect(isFullReasoningRelayModel(name)).toBe(false);
  });

  it('空值安全', () => {
    expect(isFullReasoningRelayModel(undefined)).toBe(false);
  });
});

describe('empty-content-compat step', () => {
  it('assistant 空 content → 单个换行文本块', () => {
    const msgs = [makeMsg('assistant', [])];
    const out = emptyContentCompatStep.apply(msgs, baseCtx);
    expect(out[0].content).toEqual([{ type: 'text', text: '\n' }]);
  });

  it('user 空 content 同样 → 换行文本块（否则 OpenAI 400 missing messages.content）', () => {
    const msgs = [makeMsg('user', [])];
    const out = emptyContentCompatStep.apply(msgs, baseCtx);
    expect(out[0].content).toEqual([{ type: 'text', text: '\n' }]);
  });

  it('非空 content 不受影响', () => {
    const msgs = [makeMsg('user', [text('q')])];
    const out = emptyContentCompatStep.apply(msgs, baseCtx);
    expect(out[0].content).toHaveLength(1);
  });
});

describe('default pipeline', () => {
  it('按注册顺序执行：KB 引用投影最先，kb-ref 与 image 同存时全部投影为文本', () => {
    const pipeline = createDefaultMessageTransformPipeline();
    const msgs = [
      makeMsg('user', [text('查资料'), kbRef('kb1', '产品手册'), image('img1')]),
      makeMsg('assistant', [reasoning('th'), text('ok')]),
    ];
    const out = pipeline.run(msgs, {
      ...baseCtx,
      supportsImageInput: false,
      thinkingMode: false,
    });

    // user 消息：kb-ref 与 image 均已投影为文本
    expect(out[0].content.every((b) => b.type === 'text')).toBe(true);
    const joined = out[0].content
      .map((b) => (b as { text: string }).text)
      .join('\n');
    expect(joined).toContain('[referenced knowledge bases]');
    expect(joined).toContain('Image omitted');
    // assistant 消息：reasoning 已被剥离
    expect(out[1].content.every((b) => b.type !== 'reasoning')).toBe(true);
  });

  it('按注册顺序执行：图片投影先于 reasoning/空 content', () => {
    const pipeline = createDefaultMessageTransformPipeline();
    const msgs = [
      makeMsg('user', [image('img1'), text('看这张图')]),
      makeMsg('assistant', [reasoning('th'), text('ok')]),
    ];
    const out = pipeline.run(msgs, {
      ...baseCtx,
      supportsImageInput: false,
      thinkingMode: false,
    });

    // user 消息：图片已被投影为文本
    expect(out[0].content.every((b) => b.type === 'text')).toBe(true);
    // assistant 消息：reasoning 已被剥离
    expect(out[1].content.every((b) => b.type !== 'reasoning')).toBe(true);
  });

  it('思考模式历史轮次剥离后空 content 由 empty-content-compat 兜底', () => {
    const pipeline = createDefaultMessageTransformPipeline();
    const msgs = [
      makeMsg('assistant', [reasoning('only thought')], { turnId: 'T1' }),
      makeMsg('user', [text('q')], { turnId: 'T2' }),
    ];
    const out = pipeline.run(msgs, {
      ...baseCtx,
      thinkingMode: true,
      currentTurnId: 'T2',
    });
    expect(out[0].content).toEqual([{ type: 'text', text: '\n' }]);
  });

  it('入参数组不被任何步骤修改', () => {
    const pipeline = createDefaultMessageTransformPipeline();
    const msgs = [makeMsg('user', [image('img1')]), makeMsg('assistant', [])];
    const snapshot = JSON.stringify(msgs);
    pipeline.run(msgs, { ...baseCtx, supportsImageInput: false });
    expect(JSON.stringify(msgs)).toBe(snapshot);
  });
});

/**
 * file-path-bridge：把 'workspace' 形态的 file 块引用改写成绝对路径副本，
 * 使 adapter 侧的 fileBlockToText（拿不到会话上下文）也能打印真实可读路径。
 */
describe('file-path-bridge step', () => {
  const workspaceRef = (name: string, url = `uploads/20260915/${name}`): ContentBlock =>
    ({
      type: 'file',
      attachment: { name, url, mediaType: 'application/pdf', bytes: 1, refType: 'workspace' },
    }) as ContentBlock;

  const storeRef = (name: string): ContentBlock =>
    ({
      type: 'file',
      attachment: { name, url: `uploads/files/${name}`, mediaType: 'text/plain', bytes: 1 },
    }) as ContentBlock;

  const ctx: TransformContext = { ...baseCtx, workspaceDir: '/ws' };

  it("'workspace' 引用被改写为绝对路径副本，形态标记为 local", () => {
    const out = filePathBridgeStep.apply([makeMsg('user', [workspaceRef('a.pdf')])], ctx);
    const block: any = out[0].content[0];
    expect(block.type).toBe('file');
    expect(block.attachment.refType).toBe('local');
    expect(block.attachment.url).toBe(
      path.join(path.resolve('/ws'), 'uploads/20260915/a.pdf'),
    );
  });

  it("'store' 引用不被改写", () => {
    const msgs = [makeMsg('user', [storeRef('a.txt')])];
    expect(filePathBridgeStep.apply(msgs, ctx)).toBe(msgs);
  });

  it('无 workspaceDir 时整体原样返回（下游退化为只给文件名）', () => {
    const msgs = [makeMsg('user', [workspaceRef('a.pdf')])];
    expect(
      filePathBridgeStep.apply(msgs, { ...baseCtx, workspaceDir: null }),
    ).toBe(msgs);
  });

  it('引用越出工作目录时不改写（不给可疑路径）', () => {
    const msgs = [makeMsg('user', [workspaceRef('a.pdf', '../../../etc/passwd')])];
    expect(filePathBridgeStep.apply(msgs, ctx)).toBe(msgs);
  });

  it('改写的是副本，入参数组保持原状', () => {
    const msgs = [makeMsg('user', [workspaceRef('a.pdf')])];
    const snapshot = JSON.stringify(msgs);
    filePathBridgeStep.apply(msgs, ctx);
    expect(JSON.stringify(msgs)).toBe(snapshot);
  });

  it('接入默认管线后路径文案只由 fileBlockToText 输出一次（不追加文本块）', () => {
    const pipeline = createDefaultMessageTransformPipeline();
    const out = pipeline.run([makeMsg('user', [workspaceRef('a.pdf')])], ctx);
    expect(out[0].content).toHaveLength(1);
    const expectedUrl = path.join(path.resolve('/ws'), 'uploads/20260915/a.pdf');
    expect(fileBlockToText((out[0].content[0] as any).attachment)).toBe(
      `[File: a.pdf (${expectedUrl})] To parse the content, call doc_parse with file_path set to the absolute path above.`,
    );
  });
});
