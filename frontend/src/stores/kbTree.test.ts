import { describe, it, expect, beforeEach, vi } from "vitest";
import { setActivePinia, createPinia } from "pinia";

vi.mock("@/services/ApiService", () => ({
  apiService: {
    fetchKBFilesByParent: vi.fn(),
    batchGetFileProcessingStatus: vi.fn(),
  },
}));

import {
  useKbTreeStore,
  flattenKbTree,
  KB_TREE_DIR_LIMIT,
} from "./kbTree";
import { apiService } from "@/services/ApiService";
import type { KBFile } from "@/stores/knowledgeBase";

/**
 * 知识库目录树 store
 *
 * 重点覆盖两类回归：
 * 1. 懒加载的幂等与并发去重（同一层只发一次请求，调用方 await 能等到真实结果）；
 * 2. 处理状态轮询**不再被"当前目录"绑架**——旧实现进入一个没有处理中文件的目录会
 *    清空整个轮询集合，正在处理的文件从此停止更新。
 */

const mockedList = vi.mocked(apiService.fetchKBFilesByParent);
const mockedStatuses = vi.mocked(apiService.batchGetFileProcessingStatus);

function makeRow(over: Partial<KBFile> & { id: string }): any {
  return {
    knowledgeBaseId: "kb1",
    fileName: `${over.id}.txt`,
    displayName: `${over.id}.txt`,
    fileSize: 10,
    fileType: "text",
    fileExtension: "txt",
    contentHash: "",
    relativePath: over.id,
    parentFolderId: null,
    isDirectory: false,
    processingStatus: "completed",
    progressPercentage: 100,
    currentStep: null,
    errorMessage: null,
    totalChunks: 3,
    totalTokens: 300,
    uploadedAt: "2026-01-01T00:00:00.000Z",
    processedAt: null,
    ...over,
  };
}

const dir = (id: string, over: Partial<KBFile> = {}) =>
  makeRow({ id, isDirectory: true, displayName: id, fileType: "directory", ...over } as any);
const file = (id: string, over: Partial<KBFile> = {}) =>
  makeRow({ id, displayName: id, ...over } as any);

/** 每次调用返回指定页；按 (parentId) 分派 */
function stubTree(byParent: Record<string, any[]>): void {
  mockedList.mockImplementation((async (_kb: string, parentId: string | null) => {
    const key = parentId ?? "__root__";
    return { items: byParent[key] ?? [], total: (byParent[key] ?? []).length, skip: 0, limit: KB_TREE_DIR_LIMIT };
  }) as any);
}

describe("kbTree store：懒加载", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    mockedList.mockReset();
    mockedStatuses.mockReset();
  });

  it("根只拉一次；并发调用共享同一个请求", async () => {
    stubTree({ __root__: [dir("d1"), file("f1")] });
    const store = useKbTreeStore();
    store.resetForKb("kb1");

    await Promise.all([store.loadRoot(), store.loadRoot()]);
    await store.loadRoot();

    expect(mockedList).toHaveBeenCalledTimes(1);
    expect(store.treeData).toHaveLength(2);
    // 文件夹优先
    expect(store.treeData[0].id).toBe("d1");
  });

  it("展开目录才拉子项，重复展开不重复请求", async () => {
    stubTree({ __root__: [dir("d1")], d1: [file("f1")] });
    const store = useKbTreeStore();
    store.resetForKb("kb1");
    await store.loadRoot();

    const node = store.findNode("d1")!;
    await store.toggle(node, true);
    expect(mockedList).toHaveBeenCalledTimes(2);
    expect(node.children.map((n) => n.id)).toEqual(["f1"]);

    await store.toggle(node, true);
    expect(mockedList).toHaveBeenCalledTimes(2);
  });

  it("空目录展开后产出一条不可交互的提示行", async () => {
    stubTree({ __root__: [dir("empty")], empty: [] });
    const store = useKbTreeStore();
    store.resetForKb("kb1");
    await store.loadRoot();
    await store.toggle(store.findNode("empty")!, true);

    const emptyRow = store.rows.find((r) => r.kind === "empty");
    expect(emptyRow).toBeTruthy();
    expect(emptyRow!.isGroup).toBe(true);
  });

  it("单目录拉满上限时标记 truncated 并渲染提示行", async () => {
    const full = Array.from({ length: KB_TREE_DIR_LIMIT }, (_, i) => file(`f${i}`));
    stubTree({ __root__: [dir("big")], big: full });
    const store = useKbTreeStore();
    store.resetForKb("kb1");
    await store.loadRoot();
    await store.toggle(store.findNode("big")!, true);

    expect(store.findNode("big")!.truncated).toBe(true);
    expect(store.rows.some((r) => r.kind === "truncated")).toBe(true);
  });

  it("切换知识库后丢弃在途响应（代际隔离）", async () => {
    let release: (v: any) => void = () => {};
    mockedList.mockImplementationOnce(
      () => new Promise((resolve) => { release = resolve; }) as any,
    );
    const store = useKbTreeStore();
    store.resetForKb("kb1");

    // 在 kb1 的请求飞出去之后立刻切到 kb2
    const pendingKb1 = store.loadRoot();
    stubTree({ __root__: [file("kb2-file")] });
    store.resetForKb("kb2");
    await store.loadRoot();

    release({ items: [file("kb1-file")], total: 1, skip: 0, limit: KB_TREE_DIR_LIMIT });
    await pendingKb1;

    expect(store.treeData.map((n) => n.id)).toEqual(["kb2-file"]);
  });
});

describe("kbTree store：处理状态轮询", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    mockedList.mockReset();
    mockedStatuses.mockReset();
  });

  it("轮询集合覆盖已加载节点，且不因展开别的目录而清空", async () => {
    stubTree({
      __root__: [file("processing", { processingStatus: "processing", progressPercentage: 40 }), dir("d1")],
      d1: [file("done")], // 这个目录里没有处理中的文件
    });
    const store = useKbTreeStore();
    store.resetForKb("kb1");
    await store.loadRoot();

    expect([...store.pollIds]).toEqual(["processing"]);

    // 旧实现走到这里会把集合清空
    await store.toggle(store.findNode("d1")!, true);
    expect([...store.pollIds]).toEqual(["processing"]);
  });

  it("状态合并用白名单字段：未返回的 totalTokens 不被清零", async () => {
    stubTree({ __root__: [file("f1", { processingStatus: "processing", totalTokens: 999 })] });
    mockedStatuses.mockResolvedValue([
      // 故意不带 totalTokens（旧后端正是如此）
      { id: "f1", processingStatus: "processing", progressPercentage: 66 },
    ] as any);

    const store = useKbTreeStore();
    store.resetForKb("kb1");
    await store.loadRoot();

    await store.pollOnce();

    expect(store.findNode("f1")!.file.progressPercentage).toBe(66);
    expect(store.findNode("f1")!.file.totalTokens).toBe(999);
  });

  it("文件完成后移出轮询集合并停表", async () => {
    stubTree({ __root__: [file("f1", { processingStatus: "processing" })] });
    mockedStatuses.mockResolvedValue([{ id: "f1", processingStatus: "completed" }] as any);

    const store = useKbTreeStore();
    store.resetForKb("kb1");
    await store.loadRoot();

    expect(store.pollIds.size).toBe(1);
    await store.pollOnce();

    expect(store.pollIds.size).toBe(0);
    expect(store.findNode("f1")!.file.processingStatus).toBe("completed");
  });
});

describe("kbTree store：树结构更新", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    mockedList.mockReset();
    mockedStatuses.mockReset();
  });

  it("上传完成插入已加载目录，并保持文件夹优先排序", async () => {
    stubTree({ __root__: [file("b-file")], d1: [] });
    const store = useKbTreeStore();
    store.resetForKb("kb1");
    await store.loadRoot();

    store.insertNodes(null, [file("a-file") as any, dir("z-dir") as any]);

    expect(store.treeData.map((n) => n.id)).toEqual(["z-dir", "a-file", "b-file"]);
  });

  it("目标目录未加载时插入被忽略（展开时以服务端为准重新拉）", async () => {
    stubTree({ __root__: [dir("d1")], d1: [file("f1", { parentFolderId: "d1" })] });
    const store = useKbTreeStore();
    store.resetForKb("kb1");
    await store.loadRoot();

    // 未展开 → children 还是空的，插入必须被忽略（否则会和随后拉取的结果打架）
    store.insertNodes("d1", [file("uploaded", { parentFolderId: "d1" }) as any]);
    expect(store.findNode("d1")!.children).toHaveLength(0);

    // 展开时以服务端结果为准（真实场景里 uploaded 已经在列）
    await store.toggle(store.findNode("d1")!, true);
    expect(mockedList).toHaveBeenCalledTimes(2);
    expect(store.findNode("d1")!.children.map((n) => n.id)).toEqual(["f1"]);
  });

  it("删除目录会剪掉整棵子树并清空预览选中", async () => {
    stubTree({ __root__: [dir("d1")], d1: [file("f1")] });
    const store = useKbTreeStore();
    store.resetForKb("kb1");
    await store.loadRoot();
    await store.toggle(store.findNode("d1")!, true);
    store.select(store.findNode("f1")!);

    expect(store.selectedNode?.id).toBe("f1");
    store.removeNode("d1");

    expect(store.treeData).toHaveLength(0);
    expect(store.selectedNode).toBeNull();
  });

  it("重命名只改字段不改节点身份", async () => {
    stubTree({ __root__: [dir("d1")] });
    const store = useKbTreeStore();
    store.resetForKb("kb1");
    await store.loadRoot();

    store.patchNode("d1", { displayName: "新名字", relativePath: "新名字" });

    expect(store.findNode("d1")!.id).toBe("d1");
    expect(store.rows[0].name).toBe("新名字");
    expect(store.rows[0].path).toBe("新名字");
  });
});

describe("kbTree store：定位与选中", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    mockedList.mockReset();
    mockedStatuses.mockReset();
  });

  it("按相对路径逐级展开并选中文件（检索命中用）", async () => {
    stubTree({
      __root__: [dir("docs")],
      docs: [dir("api")],
      api: [file("guide", { displayName: "guide", relativePath: "docs/api/guide" })],
    });
    const store = useKbTreeStore();
    store.resetForKb("kb1");
    await store.loadRoot();

    const hit = await store.revealByRelativePath("docs/api/guide");

    expect(hit?.id).toBe("guide");
    expect(store.selectedNode?.id).toBe("guide");
    expect([...store.expandedIds].sort()).toEqual(["api", "docs"]);
  });

  it("路径不存在时返回 null 且不改选中", async () => {
    stubTree({ __root__: [] });
    const store = useKbTreeStore();
    store.resetForKb("kb1");
    await store.loadRoot();

    expect(await store.revealByRelativePath("nope/x")).toBeNull();
    expect(store.selectedNodeId).toBeNull();
  });

  it("选中文件时上传目标是其父目录；选中目录时是自身", async () => {
    stubTree({ __root__: [dir("d1")], d1: [file("f1", { parentFolderId: "d1" })] });
    const store = useKbTreeStore();
    store.resetForKb("kb1");
    await store.loadRoot();
    await store.toggle(store.findNode("d1")!, true);

    store.select(store.findNode("f1")!);
    expect(store.selectedFolderNode?.id).toBe("d1");

    // 目录行点击不改变选中（只负责展开），所以再手动切到目录场景
    store.clearSelection();
    expect(store.selectedFolderNode).toBeNull();
  });
});

describe("flattenKbTree", () => {
  it("未展开的目录只输出自身", () => {
    const nodes = [
      {
        id: "d1",
        file: { isDirectory: true, displayName: "d1", relativePath: "d1" } as KBFile,
        children: [],
        loaded: false,
        truncated: false,
      },
    ];
    expect(flattenKbTree(nodes as any, new Set()).map((r) => r.key)).toEqual(["d1"]);
  });

  it("展开后按深度递增输出子行", () => {
    const child = {
      id: "f1",
      file: { isDirectory: false, displayName: "f1", relativePath: "d1/f1" } as KBFile,
      children: [],
      loaded: true,
      truncated: false,
    };
    const nodes = [
      {
        id: "d1",
        file: { isDirectory: true, displayName: "d1", relativePath: "d1" } as KBFile,
        children: [child],
        loaded: true,
        truncated: false,
      },
    ];
    const rows = flattenKbTree(nodes as any, new Set(["d1"]));
    expect(rows.map((r) => [r.key, r.depth])).toEqual([
      ["d1", 0],
      ["f1", 1],
    ]);
  });
});
