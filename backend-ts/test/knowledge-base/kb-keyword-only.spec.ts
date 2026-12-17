import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  KbDatabaseService,
  setConfiguredKbRoot,
} from "../../src/modules/knowledge-base/kb-database.service";
import { KbMetaStore } from "../../src/modules/knowledge-base/kb-meta.store";
import { KBFileRepository } from "../../src/modules/knowledge-base/kb-file.repository";
import { KBChunkRepository } from "../../src/modules/knowledge-base/kb-chunk.repository";
import { KbFileService } from "../../src/modules/knowledge-base/kb-file.service";
import { KbSearchService } from "../../src/modules/knowledge-base/kb-search.service";
import { KbEmbeddingBackfillService } from "../../src/modules/knowledge-base/kb-embedding-backfill.service";

/**
 * 仅关键词模式：入库与补向量
 *
 * 三条不变量：
 * 1. **没有嵌入模型时，文件仍然完整入库**（分块 + FTS，向量为 NULL）——
 *    以前这里直接 throw → 文件 failed、FTS 一行都没有，连关键词都搜不到；
 * 2. 向量化**失败**同样不 fail 文件（可降级，后续能补）；
 * 3. 补向量只挑缺向量的行，补齐后 `countMissingEmbeddings` 归零。
 */
describe('仅关键词入库与补向量', () => {
  let root: string;
  let databases: KbDatabaseService;
  let metaStore: KbMetaStore;
  let fileRepo: KBFileRepository;
  let chunkRepo: KBChunkRepository;
  let service: KbFileService;
  let search: KbSearchService;
  const kbId = 'kb_keyword_only';

  /** 可编程的 provider store：findModel 的返回由用例控制 */
  let modelResult: any;
  const providerStore = {
    findModel: () => modelResult,
  } as any;

  /** 正常实现；每个用例在 beforeEach 里 mockReset + 重新装上，避免 once-queue 泄漏 */
  const embedOk = async (texts: string[]) => texts.map(() => [1, 0, 0, 0]);
  const embeddingService = {
    getEmbeddings: jest.fn(embedOk),
    getEmbedding: jest.fn(async () => [1, 0, 0, 0]),
  } as any;

  const parserService = {
    detectFileType: async () => 'text',
    parseFile: async () => ({
      text: '这是一段用于测试的正文内容。它包含两个句子。',
      pages: [{ pageNum: 1, text: '这是一段用于测试的正文内容。它包含两个句子。' }],
    }),
  } as any;

  const chunkingService = {
    chunkPages: async (pages: Array<{ text: string }>) =>
      pages.map((p, i) => ({
        chunkIndex: i,
        content: p.text,
        metadata: { tokenCount: 20, overlapLength: 0, strategy: 'sentence-v2', hardSplit: false },
      })),
  } as any;

  function fakeUpload(name: string, content: string) {
    return {
      originalname: Buffer.from(name, 'utf8').toString('latin1'),
      buffer: Buffer.from(content, 'utf8'),
      size: Buffer.byteLength(content),
      mimetype: 'text/plain',
    } as any;
  }

  /** 等后台处理队列跑完（processFileInBackground 是串行 promise 链） */
  async function drain() {
    await (KbFileService as any).processingSemaphore;
  }

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-keyword-'));
    process.env.KB_DATA_DIR = root;
    setConfiguredKbRoot(null);

    databases = new KbDatabaseService();
    metaStore = new KbMetaStore(databases);
    await metaStore.createKb({ id: kbId, name: '仅关键词库', embeddingModelId: '' });

    fileRepo = new KBFileRepository(databases);
    chunkRepo = new KBChunkRepository(databases);
    search = new KbSearchService(databases);

    service = new KbFileService(
      providerStore,
      metaStore,
      fileRepo,
      chunkRepo,
      databases,
      parserService,
      embeddingService,
      chunkingService,
    );

    modelResult = undefined;
    // mockReset 会清掉实现与 once 队列；随后重新装上正常实现
    embeddingService.getEmbeddings.mockReset();
    embeddingService.getEmbeddings.mockImplementation(embedOk);
    embeddingService.getEmbedding.mockReset();
    embeddingService.getEmbedding.mockImplementation(async () => [1, 0, 0, 0]);
  });

  afterEach(async () => {
    await databases.onModuleDestroy();
    delete process.env.KB_DATA_DIR;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('库没有嵌入模型：文件仍 completed，分块与 FTS 都已写入，向量为 NULL', async () => {
    modelResult = undefined; // 无模型

    const record: any = await service.uploadFile(kbId, fakeUpload('a.txt', 'orig'));
    await drain();

    const item = await fileRepo.findById(kbId, record.id);
    expect(item?.processingStatus).toBe('completed');
    // 关键：不再因为"没模型"而 failed、也不再零分块
    expect(item?.totalChunks).toBeGreaterThan(0);

    const missing = await chunkRepo.countMissingEmbeddings(kbId);
    expect(missing).toBe(item?.totalChunks);

    // 关键词能搜到（这就是"仅关键词模式"的全部意义）
    const keywordHits = await search.keywordSearch(kbId, '测试', 5);
    expect(keywordHits.length).toBeGreaterThan(0);
    // 没有向量 → 语义路径自然没有结果
    const semanticHits = await search.semanticSearch(kbId, [1, 0, 0, 0], 5);
    expect(semanticHits).toHaveLength(0);
    // 嵌入接口一次都没被调用
    expect(embeddingService.getEmbeddings).not.toHaveBeenCalled();
  });

  it('向量化失败：不 fail 文件，仍保留分块供后续补齐', async () => {
    modelResult = { provider: { apiUrl: 'http://x', apiKey: 'k' }, modelName: 'm' };
    // processFile 读的是 kb.json 里的 embeddingModelId（不是 providerStore），必须一起改
    await metaStore.updateKb(kbId, { embeddingModelId: 'p:m' });
    embeddingService.getEmbeddings.mockRejectedValueOnce(new Error('502 bad gateway'));

    const record: any = await service.uploadFile(kbId, fakeUpload('b.txt', 'orig'));
    await drain();

    const item = await fileRepo.findById(kbId, record.id);
    expect(item?.processingStatus).toBe('completed');
    expect(item?.totalChunks).toBeGreaterThan(0);
    expect(await chunkRepo.countMissingEmbeddings(kbId)).toBeGreaterThan(0);
  });

  it('补向量：只挑缺向量的行，补齐后归零，语义可搜', async () => {
    modelResult = undefined;
    const record: any = await service.uploadFile(kbId, fakeUpload('c.txt', 'orig'));
    await drain();
    const before = await chunkRepo.countMissingEmbeddings(kbId);
    expect(before).toBeGreaterThan(0);

    // 配上模型后触发补向量（kb.json 里的 embeddingModelId 也要更新，start() 读的是它）
    modelResult = { provider: { apiUrl: 'http://x', apiKey: 'k' }, modelName: 'm' };
    await metaStore.updateKb(kbId, { embeddingModelId: 'p:m' });
    const backfill = new KbEmbeddingBackfillService(
      metaStore,
      chunkRepo,
      fileRepo,
      embeddingService,
      providerStore,
      undefined,
    );
    const status = await backfill.start(kbId);
    expect(status.state).toBe('running');
    await backfill.waitFor(kbId);

    expect(await chunkRepo.countMissingEmbeddings(kbId)).toBe(0);
    expect(backfill.status(kbId).state).toBe('done');
    expect(backfill.status(kbId).done).toBe(before);

    // 语义路径现在有结果，文件仍是 completed
    const semanticHits = await search.semanticSearch(kbId, [1, 0, 0, 0], 5);
    expect(semanticHits.length).toBeGreaterThan(0);
    expect((await fileRepo.findById(kbId, record.id))?.processingStatus).toBe('completed');
  });

  it('补向量：没有缺向量的分块时直接 done，不调用嵌入接口', async () => {
    modelResult = { provider: { apiUrl: 'http://x', apiKey: 'k' }, modelName: 'm' };
    await metaStore.updateKb(kbId, { embeddingModelId: 'p:m' });
    await service.uploadFile(kbId, fakeUpload('d.txt', 'orig'));
    await drain();
    expect(await chunkRepo.countMissingEmbeddings(kbId)).toBe(0);

    embeddingService.getEmbeddings.mockClear();
    const backfill = new KbEmbeddingBackfillService(
      metaStore,
      chunkRepo,
      fileRepo,
      embeddingService,
      providerStore,
      undefined,
    );
    const status = await backfill.start(kbId);
    await backfill.waitFor(kbId);
    expect(status.total).toBe(0);
    expect(embeddingService.getEmbeddings).not.toHaveBeenCalled();
  });
});
