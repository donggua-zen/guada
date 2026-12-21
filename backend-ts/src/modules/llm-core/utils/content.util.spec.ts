import type { Message } from '../../../common/types/conversation.types';
import {
  hasImageBlock,
  assertNoImageContent,
  assertNoUnsupportedMediaContent,
  assertNativeToolResultMedia,
} from './content.util';

function msgWithImage(hasImage: boolean): Message {
  return {
    id: 'm1',
    role: 'user',
    kind: 'user',
    source: { kind: 'user' },
    metadata: {},
    content: hasImage
      ? [
          {
            type: 'image',
            attachment: { attachmentId: 'a1', mediaType: 'image/png', bytes: 1, url: 'u' },
          },
        ]
      : [{ type: 'text', text: 'hi' }],
  } as Message;
}

describe('content.util', () => {
  describe('hasImageBlock', () => {
    it('检测 image 块', () => {
      expect(hasImageBlock([msgWithImage(true)])).toBe(true);
      expect(hasImageBlock([msgWithImage(false)])).toBe(false);
      expect(hasImageBlock([])).toBe(false);
    });

    it('检测 tool-result 内嵌图片（工具图片不拆分落库）', () => {
      const msg: Message = {
        id: 'm2',
        role: 'tool',
        kind: 'model',
        source: { kind: 'tool', toolCallId: 'c1' },
        metadata: {},
        content: [
          {
            type: 'tool-result',
            toolCallId: 'c1',
            name: 'image_view',
            content: 'loaded',
            images: [{ mediaType: 'image/png', bytes: 1, url: 'u' }],
          },
        ],
      };
      expect(hasImageBlock([msg])).toBe(true);
    });
  });

  describe('assertNoImageContent', () => {
    it('能力未知（undefined）时跳过断言（向后兼容）', () => {
      expect(() =>
        assertNoImageContent([msgWithImage(true)], undefined, 'openai', 'gpt-4o'),
      ).not.toThrow();
    });

    it('支持图片时不抛错', () => {
      expect(() =>
        assertNoImageContent([msgWithImage(true)], true, 'openai', 'gpt-4o'),
      ).not.toThrow();
    });

    it('不支持图片且含 image 块 → 抛 UNSUPPORTED_CONTENT（含定位信息）', () => {
      expect(() =>
        assertNoImageContent([msgWithImage(true)], false, 'openai', 'deepseek-chat'),
      ).toThrow(/^UNSUPPORTED_CONTENT:/);
    });

    it('不支持图片但无 image 块 → 不抛错', () => {
      expect(() =>
        assertNoImageContent([msgWithImage(false)], false, 'openai', 'deepseek-chat'),
      ).not.toThrow();
    });

    it('不支持图片且 tool-result 含图片 → 抛 UNSUPPORTED_CONTENT', () => {
      const msg: Message = {
        id: 'm2',
        role: 'tool',
        kind: 'model',
        source: { kind: 'tool', toolCallId: 'c1' },
        metadata: {},
        content: [
          {
            type: 'tool-result',
            toolCallId: 'c1',
            name: 'image_view',
            content: 'loaded',
            images: [{ mediaType: 'image/png', bytes: 1, url: 'u' }],
          },
        ],
      };
      expect(() =>
        assertNoImageContent([msg], false, 'openai', 'deepseek-chat'),
      ).toThrow(/^UNSUPPORTED_CONTENT:/);
    });
  });
});

describe('assertNoUnsupportedMediaContent', () => {
  const fileMsg = (mediaType: string): Message => ({
    id: 'm-file',
    role: 'user',
    kind: 'user',
    source: { kind: 'user' },
    metadata: {},
    content: [
      {
        type: 'file',
        attachment: { mediaType, bytes: 1, name: 'f', url: 'data:x;base64,QQ==' },
      },
    ],
  });

  it('支持对应媒体类型时不抛错', () => {
    expect(() =>
      assertNoUnsupportedMediaContent(
        [fileMsg('application/pdf'), fileMsg('video/mp4'), fileMsg('audio/wav')],
        {
          supportsImageInput: true,
          supportsVideoInput: true,
          supportsAudioInput: true,
          supportsPdfInput: true,
        },
        'openai',
        'gpt-4o',
      ),
    ).not.toThrow();
  });

  it('声明 false 且残留对应 file 块 → 抛 UNSUPPORTED_CONTENT', () => {
    expect(() =>
      assertNoUnsupportedMediaContent(
        [fileMsg('video/mp4')],
        { supportsVideoInput: false },
        'openai-response',
        'gpt-5',
      ),
    ).toThrow(/does not support video input/);
    expect(() =>
      assertNoUnsupportedMediaContent(
        [fileMsg('application/pdf')],
        { supportsPdfInput: false },
        'anthropic',
        'claude',
      ),
    ).toThrow(/does not support pdf input/);
    expect(() =>
      assertNoUnsupportedMediaContent(
        [fileMsg('audio/wav')],
        { supportsAudioInput: false },
        'anthropic',
        'claude',
      ),
    ).toThrow(/does not support audio input/);
  });

  it('未声明（undefined）时跳过该类型检查', () => {
    expect(() =>
      assertNoUnsupportedMediaContent(
        [fileMsg('application/pdf')],
        {},
        'openai',
        'm',
      ),
    ).not.toThrow();
  });
});

describe('assertNativeToolResultMedia', () => {
  const toolMsg = (images?: any[], files?: any[]): Message => ({
    id: 't1',
    role: 'tool',
    kind: 'model',
    source: { kind: 'tool', toolCallId: 'c1' },
    metadata: {},
    content: [
      {
        type: 'tool-result',
        toolCallId: 'c1',
        name: 'read',
        content: 'ok',
        ...(images ? { images } : {}),
        ...(files ? { files } : {}),
      },
    ],
  });

  it('残留媒体全部属于原生声明时通过', () => {
    const img = { mediaType: 'image/png', bytes: 1, url: 'C:/tmp/a.png' };
    const pdf = { mediaType: 'application/pdf', bytes: 1, url: 'C:/tmp/a.pdf' };
    expect(() =>
      assertNativeToolResultMedia(
        [toolMsg([img], [pdf])],
        ['image', 'pdf'],
        'openai-response',
        'gpt-6.3-astra',
      ),
    ).not.toThrow();
  });

  it('残留非原生媒体时 fail-loud', () => {
    const img = { mediaType: 'image/png', bytes: 1, url: 'C:/tmp/a.png' };
    expect(() =>
      assertNativeToolResultMedia([toolMsg([img])], [], 'openai', 'gpt-4o'),
    ).toThrow(/does not allow it/);
    expect(() =>
      assertNativeToolResultMedia(
        [toolMsg([], [img])],
        ['pdf'],
        'anthropic',
        'claude',
      ),
    ).toThrow(/Image/);
  });
});
