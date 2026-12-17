/// <reference types="jest" />

/**
 * 分块「单块 token 上界」性质测试
 *
 * ## 为什么单独一个 spec
 *
 * `chunking.service.spec.ts` 测的是接口契约、`chunking-structure.spec.ts` 测的是
 * 结构保真。这里测的是**一条不变式**：
 *
 *     metadata.tokenCount ≤ chunkSize + overlapSize
 *
 * 它的价值不在于"某个例子对不对"，而在于**所有**输入都不能突破它。破坏它的后果
 * 不是"分块难看"，而是单块超过嵌入模型的输入上限 → 400 不可重试 → **整个文件处理失败**。
 *
 * 历史缺陷（本 spec 的存在理由）：四个切分器都只在"找得到自然切点"时工作，
 * 于是无句末标点的长段落、压缩成一行的代码/JSON、单个超宽单元格会原样产出
 * 2~3 万 token 的单块。实测（chunkSize=1000）：
 *
 * | 输入 | 修复前 |
 * |---|---|
 * | 2000 行 xlsx 产出的 Markdown 表（被判为 prose） | 1 块 / 27,018 token |
 * | 3 万字符无句号中文段落 | 1 块 / 20,000 token |
 * | 单行压缩 JS | 1 块 / 30,000 token |
 *
 * 断言口径说明：重叠前缀会让最终内容超过 chunkSize，所以上界是
 * `chunkSize + overlapSize`；正文部分（去掉重叠）由 `hardSplit` 保证 ≤ chunkSize。
 *
 * ## 关于测试输入的长度
 *
 * tiktoken 对**单条无分隔的同质串**（`'x'.repeat(100_000)`）是二次复杂度：实测
 * 80k 字符单次编码约 3s、120k 约 7s。用它做用例会让本 spec 变成分钟级，所以：
 * - 大输入用「无切点但字符多样」的串（覆盖同一条代码路径，编码是线性的）；
 * - 同质长串只保留一个 1 万字符的小用例（≈50ms），专门覆盖"单一 pretoken"最坏形态。
 */

import { ChunkingService, ChunkResult } from '../../src/modules/knowledge-base/chunking.service';
import type { TokenizerService } from '../../src/common/utils/tokenizer.service';
import type { ChunkKind } from '../../src/modules/knowledge-base/chunking-kind.util';

const CHUNK_SIZE = 1000;
const OVERLAP = 100;
const MIN_SIZE = 50;

jest.setTimeout(180_000);

let enc: any;
let service: ChunkingService;

beforeAll(async () => {
  const tiktoken = await import('tiktoken');
  enc = tiktoken.get_encoding('cl100k_base');

  // 用真实 tiktoken（与生产同一套口径）：这里要断言的正是"token 计数与切分是否对齐"，
  // 用假 tokenizer 只能测出逻辑自洽，测不出真实上界。
  const tokenizer = {
    countTextTokens: async (_model: string, text: string) =>
      text ? enc.encode(text).length : 0,
    encode: async (_model: string, text: string) =>
      text ? Array.from(enc.encode(text)) : [],
    decode: async (_model: string, ids: number[]) =>
      ids.length === 0 ? '' : new TextDecoder().decode(enc.decode(new Uint32Array(ids))),
  };
  service = new ChunkingService(tokenizer as unknown as TokenizerService);
});

afterAll(() => {
  enc?.free();
});

const tokensOf = (text: string): number => enc.encode(text).length;

/** 统一断言：上界、非空、序号连续、无 U+FFFD */
function assertInvariants(
  chunks: ChunkResult[],
  chunkSize: number,
  overlapSize: number,
): void {
  expect(chunks.length).toBeGreaterThan(0);
  chunks.forEach((chunk, index) => {
    expect(chunk.chunkIndex).toBe(index);
    expect(chunk.content.trim().length).toBeGreaterThan(0);
    expect(chunk.content).not.toContain('\uFFFD');
    // 文档化的不变式（用真实编码器复核，不只看服务自己报的数）
    expect(tokensOf(chunk.content)).toBeLessThanOrEqual(chunkSize + overlapSize);
    expect(chunk.metadata.tokenCount).toBeLessThanOrEqual(chunkSize + overlapSize);
  });
}

/** 不允许"切得过碎"：块数不该超过理论下界的两倍 */
function assertNotOverFragmented(
  chunks: ChunkResult[],
  totalTokens: number,
  chunkSize: number,
): void {
  const lowerBound = Math.ceil(totalTokens / chunkSize);
  expect(chunks.length).toBeLessThanOrEqual(lowerBound * 2 + 2);
}

const baseOptions = (kind: ChunkKind, fileExtension: string) => ({
  chunkSize: CHUNK_SIZE,
  overlapSize: OVERLAP,
  chunkMinSize: MIN_SIZE,
  kind,
  fileExtension,
});

describe('分块上界：找不到自然切点的输入也必须被切住', () => {
  it('prose：3 万字符、没有任何句末标点的中文段落', async () => {
    const text = '这是一段没有句号的连续文本，'.repeat(1500); // ≈2.5 万 token
    expect(tokensOf(text)).toBeGreaterThan(CHUNK_SIZE * 2);

    const chunks = await service.chunkText(text, baseOptions('prose', 'txt'));

    expect(chunks.length).toBeGreaterThan(1);
    assertInvariants(chunks, CHUNK_SIZE, OVERLAP);
    expect(chunks.some((c) => c.metadata.hardSplit === true)).toBe(true);
    assertNotOverFragmented(chunks, tokensOf(text), CHUNK_SIZE);
  });

  it('prose：12 万字符、无空格无换行的连续串', async () => {
    // 无任何自然切点，但字符多样（编码代价线性）。用 'A'×120k 会因 tiktoken 的
    // 同质串二次复杂度把这条用例变成 30s+；最坏形态由下一个用例单独覆盖。
    const text = 'A1b2C3d4'.repeat(15_000); // 120,000 字符
    const chunks = await service.chunkText(text, baseOptions('prose', 'txt'));

    expect(chunks.length).toBeGreaterThan(1);
    assertInvariants(chunks, CHUNK_SIZE, OVERLAP);
    // 内容不丢（重叠会重复内容，所以只要求不缩水）
    const totalChars = chunks.reduce((sum, c) => sum + c.content.length, 0);
    expect(totalChars).toBeGreaterThanOrEqual(text.length);
  });

  it('prose：1 万字符同质串（单一 pretoken，tiktoken 最坏形态）', async () => {
    const text = 'A'.repeat(10_000);
    const chunks = await service.chunkText(text, baseOptions('prose', 'txt'));

    expect(chunks.length).toBeGreaterThan(1);
    assertInvariants(chunks, CHUNK_SIZE, OVERLAP);
  });

  it('code：压缩成单行的 JS（4000 条语句）', async () => {
    const text = Array.from({ length: 4000 }, (_, i) => `var a${i}=${i};`).join('');
    const chunks = await service.chunkText(text, baseOptions('code', 'js'));

    expect(chunks.length).toBeGreaterThan(1);
    assertInvariants(chunks, CHUNK_SIZE, OVERLAP);
    expect(chunks.some((c) => c.metadata.hardSplit === true)).toBe(true);
  });

  it('code：单行 12 万字符（按行切分的兜底对它无效）', async () => {
    // 单行、无换行 → splitByLines 无从下手；字符多样让编码保持线性
    const text = Array.from({ length: 24_000 }, (_, i) => `a${i % 97}`).join('');
    const chunks = await service.chunkText(text, baseOptions('code', 'js'));

    expect(text).not.toContain('\n');
    expect(chunks.length).toBeGreaterThan(1);
    assertInvariants(chunks, CHUNK_SIZE, OVERLAP);
  });

  it('table：单个单元格 12 万字符（单行超限）', async () => {
    const text = ['name,value', `huge,${'z1y2x3w4'.repeat(10_000)}`].join('\n');
    const chunks = await service.chunkText(text, baseOptions('table', 'csv'));

    expect(chunks.length).toBeGreaterThan(1);
    assertInvariants(chunks, CHUNK_SIZE, OVERLAP);
    // 表头仍要被重复，否则后续分块只剩裸数据
    const withHeader = chunks.filter((c) => c.content.startsWith('name,value'));
    expect(withHeader.length).toBeGreaterThan(0);
  });

  it('table：表头本身就超限（极宽表）', async () => {
    const header = Array.from({ length: 4000 }, (_, i) => `col${i}`).join(',');
    const text = [header, '1,2,3', '4,5,6'].join('\n');
    const chunks = await service.chunkText(text, baseOptions('table', 'csv'));

    assertInvariants(chunks, CHUNK_SIZE, OVERLAP);
  });

  it('markdown：标题下是一个没有空行、没有句号的超长段落', async () => {
    const text = `# 长段落\n\n${'正文内容，'.repeat(4000)}`;
    const chunks = await service.chunkText(text, baseOptions('markdown', 'md'));

    expect(chunks.length).toBeGreaterThan(1);
    assertInvariants(chunks, CHUNK_SIZE, OVERLAP);
  });

  it('markdown：5000 行代码围栏（原有按行切路径仍生效）', async () => {
    const text = [
      '# 大文件',
      '',
      '```js',
      ...Array.from({ length: 5000 }, (_, i) => `const v${i} = ${i}; // 行${i}`),
      '```',
    ].join('\n');
    const chunks = await service.chunkText(text, baseOptions('markdown', 'md'));

    expect(chunks.length).toBeGreaterThan(1);
    assertInvariants(chunks, CHUNK_SIZE, OVERLAP);
  });

  it('markdown：xlsx 解析器产出的形态（## Sheet + 2000 行表）', async () => {
    // 这是 file-parser 的 convertSheetToMarkdown 输出形态；此前被扩展名判成 prose，
    // 换行被压平后整张表塌成 1 块 2.7 万 token。
    const rows = ['| A | B | C |', '| --- | --- | --- |'];
    for (let i = 0; i < 2000; i++) rows.push(`| 行${i} | 值${i} | 备注${i} |`);
    const text = `## Sheet: 数据\n\n${rows.join('\n')}`;

    const chunks = await service.chunkText(text, baseOptions('markdown', 'xlsx'));

    expect(chunks.length).toBeGreaterThan(1);
    assertInvariants(chunks, CHUNK_SIZE, OVERLAP);
    expect(chunks[0].metadata.strategy).toBe('md-heading-v2');
    // 表格的行结构必须保住（不能塌成一行）
    expect(chunks[0].content).toContain('| 行0 | 值0 | 备注0 |');
  });

  it.each<ChunkKind>(['prose', 'code', 'table', 'markdown'])(
    '极小块（chunkSize=50）：%s 也不空转、不无限增长',
    async (kind) => {
      const ext = { prose: 'txt', code: 'ts', table: 'csv', markdown: 'md' }[kind];
      const text =
        kind === 'table'
          ? ['a,b', ...Array.from({ length: 200 }, (_, i) => `${i},${'v'.repeat(30)}`)].join('\n')
          : `${'没有标点的超长内容'.repeat(50)}${'\n\n段落\n\n'}`;

      const chunks = await service.chunkText(text, {
        chunkSize: 50,
        overlapSize: 0,
        chunkMinSize: 10,
        kind,
        fileExtension: ext,
      });

      assertInvariants(chunks, 50, 0);
    },
  );
});

describe('分块上界：内容不丢（首尾哨兵）', () => {
  const HEAD = '《HEAD-SENTINEL-7f3a》';
  const TAIL = '《TAIL-SENTINEL-7f3a》';

  it('prose 硬切后首块含头哨兵、末块含尾哨兵', async () => {
    const text = `${HEAD}${'没有句号的填充文本，'.repeat(2000)}${TAIL}`;
    const chunks = await service.chunkText(text, baseOptions('prose', 'txt'));

    assertInvariants(chunks, CHUNK_SIZE, OVERLAP);
    expect(chunks[0].content).toContain(HEAD);
    expect(chunks[chunks.length - 1].content).toContain(TAIL);
  });

  it('code 硬切后首块含头哨兵、末块含尾哨兵', async () => {
    const text = `${HEAD}${'q1w2e3r4'.repeat(8000)}${TAIL}`;
    const chunks = await service.chunkText(text, baseOptions('code', 'js'));

    assertInvariants(chunks, CHUNK_SIZE, OVERLAP);
    expect(chunks[0].content).toContain(HEAD);
    expect(chunks[chunks.length - 1].content).toContain(TAIL);
  });
});

describe('分块上界：固定种子随机语料（fuzz）', () => {
  /** 线性同余，种子写死：失败可原样复现 */
  function makeRng(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
      state = (state * 1664525 + 1013904223) >>> 0;
      return state / 0x1_0000_0000;
    };
  }

  const CJK = '知识库分块检索向量嵌入边界长度';
  const PUNCT = '，。！？；：、,.!?;:';
  const WORDS = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta'];

  function buildText(rng: () => number, kind: ChunkKind, length: number): string {
    const parts: string[] = [];
    let produced = 0;
    while (produced < length) {
      const roll = rng();
      let piece: string;
      if (roll < 0.15) {
        // 病态片段：长串"无切点"内容，保证每轮都会撞上硬闸
        piece =
          kind === 'code'
            ? 'q'.repeat(1200 + Math.floor(rng() * 1200))
            : '无切点'.repeat(300 + Math.floor(rng() * 300));
      } else if (roll < 0.45) {
        piece = CJK[Math.floor(rng() * CJK.length)];
      } else if (roll < 0.6) {
        piece = WORDS[Math.floor(rng() * WORDS.length)];
      } else if (roll < 0.7) {
        piece = '\n';
      } else if (roll < 0.78) {
        piece = kind === 'table' ? '\n' : ' ';
      } else if (roll < 0.86) {
        piece = kind === 'table' ? ',' : '\n\n';
      } else {
        piece = PUNCT[Math.floor(rng() * PUNCT.length)];
      }
      parts.push(piece);
      produced += piece.length;
    }
    const body = parts.join('');
    // 表格类必须至少有一行"表头"
    return kind === 'table' ? `a,b,c\n${body}` : body;
  }

  it.each([20261217, 42, 987654321])('种子 %i：12 轮随机语料都不突破上界', async (seed) => {
    const rng = makeRng(seed);
    const kinds: ChunkKind[] = ['prose', 'code', 'table', 'markdown'];
    const exts: Record<ChunkKind, string> = {
      prose: 'txt',
      code: 'ts',
      table: 'csv',
      markdown: 'md',
    };

    for (let round = 0; round < 12; round++) {
      const kind = kinds[Math.floor(rng() * kinds.length)];
      const chunkSize = 50 + Math.floor(rng() * 451); // 50..500
      const overlapSize = Math.floor(rng() * 51); // 0..50
      const text = buildText(rng, kind, 400 + Math.floor(rng() * 6000));

      const chunks = await service.chunkText(text, {
        chunkSize,
        overlapSize,
        chunkMinSize: 10,
        kind,
        fileExtension: exts[kind],
      });

      // 纯空白输入会返回空数组，属正常
      if (chunks.length === 0) continue;

      const label = `seed=${seed} round=${round} kind=${kind} chunkSize=${chunkSize} overlap=${overlapSize}`;
      chunks.forEach((chunk, index) => {
        const actual = tokensOf(chunk.content);
        if (actual > chunkSize + overlapSize) {
          throw new Error(
            `${label}: 第 ${index} 块 ${actual} token 超过上界 ${chunkSize + overlapSize}`,
          );
        }
        if (chunk.content.trim().length === 0) {
          throw new Error(`${label}: 出现空块 #${index}`);
        }
      });
    }
  });
});
