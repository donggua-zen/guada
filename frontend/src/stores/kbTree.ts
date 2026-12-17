import { defineStore } from "pinia";
import { computed, ref } from "vue";
import { apiService } from "@/services/ApiService";
import type { KBFile } from "@/stores/knowledgeBase";

/**
 * 知识库目录树（左树右预览的数据层）
 *
 * ## 为什么要有它
 *
 * 改造前目录是"钻取式"：`KBFileTree` 只持有一个 `currentRelativePath` + 该目录的一份
 * 平铺列表，靠面包屑逐级进入。树上要同时呈现**多层**内容，那份状态表达不了。
 *
 * ## 三个刻意的设计
 *
 * 1. **key = 条目 id**（不是 relativePath）。重命名/移动只改路径不改 id，树不会因为
 *    路径变化而错位；`relativePath` 仍挂在节点上，供上传目标与检索定位使用。
 * 2. **按目录懒加载**。每层一次 `by-parent` 请求，上限 `KB_TREE_DIR_LIMIT` 条（超出
 *    打 truncated 标记，由 UI 提示"更多内容请用检索"）。全库一次性拉取在万级条目下
 *    是 MB 级 payload，不做。
 * 3. **处理状态轮询与"当前目录"无关**。集合 = 所有**已加载节点**里处于 pending/processing
 *    的文件，3s 批量刷新。旧实现把集合绑在"当前目录"上，进入一个没有处理中文件的目录
 *    会把整个集合清空，正在处理的文件从此停止更新——这是本 store 要修掉的缺陷。
 */

/** 单目录最多加载条目数（对齐工作区的 MAX_TREE_ENTRIES_PER_DIR；超出部分靠检索兜底） */
export const KB_TREE_DIR_LIMIT = 2000;

/** 处理状态轮询间隔（与旧实现一致） */
export const KB_TREE_POLL_INTERVAL = 3000;

export interface KbTreeNode {
  /** 条目 id（树 key；重命名/移动不变） */
  id: string;
  /** 原始条目行（列表接口/状态接口的行，直接渲染用） */
  file: KBFile;
  children: KbTreeNode[];
  /** children 是否已拉取过（懒加载幂等） */
  loaded: boolean;
  /** 该目录条目数可能超过上限（拉到的条数 == LIMIT） */
  truncated: boolean;
}

/** 扁平行（交给 TreeView 渲染）：`kind` 用于区分目录/文件之外的两类提示行 */
export interface KbTreeRow {
  key: string;
  depth: number;
  isDir: boolean;
  isGroup?: boolean;
  kind?: "empty" | "truncated";
  name: string;
  path: string | null;
  node?: KbTreeNode;
  /** 仅 truncated 行：该目录实际显示的上限 */
  limit?: number;
}

/** 后端行：前端未对列表/状态接口建模（两者字段集不同），统一按宽松记录读，逐个窄化 */
type RawRow = Record<string, unknown>;

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function asNullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** 补齐 KBFile 的必填字段，避免页面上到处 `?? ''`；只取已知字段，不把后端行的杂项透传进类型 */
function toKbFile(raw: unknown): KBFile {
  // 入参既可能是后端原始行（未建模），也可能是已经成型的 KBFile（上传任务转换而来），
  // 统一按宽松记录读，缺什么补什么。
  const row = raw as RawRow;
  const id = asString(row.id);
  return {
    id,
    knowledgeBaseId: asString(row.knowledgeBaseId),
    fileName: asString(row.fileName, asString(row.displayName, id)),
    displayName: asString(row.displayName, asString(row.fileName, id)),
    fileSize: asNumber(row.fileSize),
    fileType: asString(row.fileType),
    fileExtension: asString(row.fileExtension),
    contentHash: asString(row.contentHash),
    relativePath: asNullableString(row.relativePath),
    parentFolderId: asNullableString(row.parentFolderId),
    isDirectory: row.isDirectory === true,
    processingStatus: asString(row.processingStatus, "completed") as KBFile["processingStatus"],
    progressPercentage: asNumber(row.progressPercentage),
    currentStep: asNullableString(row.currentStep),
    errorMessage: asNullableString(row.errorMessage),
    totalChunks: asNumber(row.totalChunks),
    totalTokens: asNumber(row.totalTokens),
    uploadedAt: asString(row.uploadedAt),
    processedAt: asNullableString(row.processedAt),
    ...(typeof row.chunkStrategy === "string" || row.chunkStrategy === null
      ? { chunkStrategy: row.chunkStrategy as string | null }
      : {}),
    ...(typeof row.chunkStrategyOutdated === "boolean"
      ? { chunkStrategyOutdated: row.chunkStrategyOutdated }
      : {}),
  };
}

function toNode(file: KBFile): KbTreeNode {
  return {
    id: file.id,
    file,
    children: [],
    loaded: !file.isDirectory, // 文件天然"无子项"，视为已加载
    truncated: false,
  };
}

/** 文件夹优先 → 名称 → id（与后端 sortTree 同规则，保证前后端顺序一致） */
function compareNodes(a: KbTreeNode, b: KbTreeNode): number {
  const ad = a.file.isDirectory;
  const bd = b.file.isDirectory;
  if (ad !== bd) return ad ? -1 : 1;
  const byName = (a.file.displayName ?? "").localeCompare(b.file.displayName ?? "");
  return byName !== 0 ? byName : a.id.localeCompare(b.id);
}

/**
 * 状态接口 → KBFile 的**字段白名单补丁**。
 *
 * 只取明确支持的字段：`toStatusView` 里没有的字段（如 totalTokens 在旧后端里缺失）
 * 保持节点原值，绝不写 `|| 0`——那会把列表里正确的数字清零。
 */
function pickStatusPatch(row: RawRow): Partial<KBFile> {
  const patch: Partial<KBFile> = {};
  if (typeof row.processingStatus === "string") {
    patch.processingStatus = row.processingStatus as KBFile["processingStatus"];
  }
  if (typeof row.progressPercentage === "number") patch.progressPercentage = row.progressPercentage;
  if (typeof row.currentStep === "string" || row.currentStep === null) {
    patch.currentStep = row.currentStep as string | null;
  }
  if (typeof row.errorMessage === "string" || row.errorMessage === null) {
    patch.errorMessage = row.errorMessage as string | null;
  }
  if (typeof row.totalChunks === "number") patch.totalChunks = row.totalChunks;
  if (typeof row.totalTokens === "number") patch.totalTokens = row.totalTokens;
  if (typeof row.processedAt === "string" || row.processedAt === null) {
    patch.processedAt = row.processedAt as string | null;
  }
  if (typeof row.chunkStrategy === "string" || row.chunkStrategy === null) {
    patch.chunkStrategy = row.chunkStrategy as string | null;
  }
  if (typeof row.chunkStrategyOutdated === "boolean") {
    patch.chunkStrategyOutdated = row.chunkStrategyOutdated;
  }
  return patch;
}

function isPendingStatus(status: string | undefined): boolean {
  return status === "pending" || status === "processing";
}

/** 嵌套树 → 扁平行（虚拟滚动需要）；空目录与截断各产出一条不可交互的提示行 */
export function flattenKbTree(
  nodes: KbTreeNode[],
  expandedIds: Set<string>,
): KbTreeRow[] {
  const out: KbTreeRow[] = [];

  const walk = (list: KbTreeNode[], depth: number): void => {
    for (const node of list) {
      out.push({
        key: node.id,
        depth,
        isDir: node.file.isDirectory === true,
        name: node.file.displayName,
        path: node.file.relativePath ?? null,
        node,
      });

      if (!node.file.isDirectory || !expandedIds.has(node.id) || !node.loaded) {
        continue;
      }

      if (node.children.length === 0) {
        out.push({
          key: `empty:${node.id}`,
          depth: depth + 1,
          isDir: false,
          isGroup: true,
          kind: "empty",
          name: "",
          path: null,
        });
        continue;
      }

      walk(node.children, depth + 1);

      if (node.truncated) {
        out.push({
          key: `truncated:${node.id}`,
          depth: depth + 1,
          isDir: false,
          isGroup: true,
          kind: "truncated",
          name: "",
          path: null,
          limit: KB_TREE_DIR_LIMIT,
        });
      }
    }
  };

  walk(nodes, 0);
  return out;
}

export const useKbTreeStore = defineStore("kbTree", () => {
  // ========== state ==========
  const kbId = ref<string | null>(null);
  const treeData = ref<KbTreeNode[]>([]);
  const rootLoaded = ref(false);
  const rootLoading = ref(false);
  const expandedIds = ref<Set<string>>(new Set());
  const loadingIds = ref<Set<string>>(new Set());
  const selectedNodeId = ref<string | null>(null);
  /** 需要轮询状态的条目 id（跨目录、与"当前选中"无关） */
  const pollIds = ref<Set<string>>(new Set());

  /** 单调递增的加载代际：切换知识库后丢弃在途响应 */
  let loadGeneration = 0;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  /** 在途加载（按目录 key 去重）：并发调用共享同一个 Promise */
  const inflight = new Map<string, Promise<void>>();

  // ========== 派生 ==========
  /** id → 节点索引（每次树变化重算；万级节点也只是几毫秒） */
  const nodeIndex = computed(() => {
    const map = new Map<string, KbTreeNode>();
    const walk = (list: KbTreeNode[]): void => {
      for (const node of list) {
        map.set(node.id, node);
        if (node.loaded) walk(node.children);
      }
    };
    walk(treeData.value);
    return map;
  });

  const selectedNode = computed<KbTreeNode | null>(() => {
    const id = selectedNodeId.value;
    return id ? nodeIndex.value.get(id) ?? null : null;
  });

  /** 当前预览的文件（选中目录时为 null：目录不是预览对象） */
  const selectedFileNode = computed<KbTreeNode | null>(() => {
    const node = selectedNode.value;
    return node && !node.file.isDirectory ? node : null;
  });

  /** 上传/新建文件夹的目标目录：选中目录→自身；选中文件→其父目录；未选中→根(null) */
  const selectedFolderNode = computed<KbTreeNode | null>(() => {
    const node = selectedNode.value;
    if (!node) return null;
    if (node.file.isDirectory) return node;
    const parentId = node.file.parentFolderId ?? null;
    return parentId ? nodeIndex.value.get(parentId) ?? null : null;
  });

  const rows = computed<KbTreeRow[]>(() =>
    flattenKbTree(treeData.value, expandedIds.value),
  );

  const isEmpty = computed(() => rootLoaded.value && treeData.value.length === 0);

  // ========== 内部工具 ==========
  function setExpanded(next: Set<string>): void {
    expandedIds.value = next;
  }

  function markLoading(id: string, loading: boolean): void {
    const next = new Set(loadingIds.value);
    if (loading) next.add(id);
    else next.delete(id);
    loadingIds.value = next;
  }

  /** 收集所有已加载节点中的"未完成"文件 */
  function collectPollIds(): Set<string> {
    const out = new Set<string>();
    const walk = (list: KbTreeNode[]): void => {
      for (const node of list) {
        if (node.file.isDirectory) {
          if (node.loaded) walk(node.children);
        } else if (isPendingStatus(node.file.processingStatus)) {
          out.add(node.id);
        }
      }
    };
    walk(treeData.value);
    return out;
  }

  /**
   * 重新计算轮询集合。**只会因为"没有未完成文件"而清空**——不像旧实现，
   * 切到/展开别的目录不会把无关文件的轮询停掉。
   */
  function syncPollIds(): void {
    pollIds.value = collectPollIds();
    if (pollIds.value.size > 0) startPolling();
    else stopPolling();
  }

  // ========== 加载 ==========
  async function loadLevel(parent: KbTreeNode | null, force = false): Promise<void> {
    const id = kbId.value;
    if (!id) return;
    if (parent) {
      if (parent.loaded && !force) return;
    } else if (rootLoaded.value && !force) {
      return;
    }

    const parentId = parent?.id ?? null;
    const loadingKey = parentId ?? "__root__";

    // 并发去重：同一层同时只有一个请求，其余调用共享它（否则调用方 await 会提前返回）
    const existing = inflight.get(loadingKey);
    if (existing) return existing;

    const generation = loadGeneration;

    const task = (async () => {
      markLoading(loadingKey, true);
      if (!parent) rootLoading.value = true;
      try {
        const response = (await apiService.fetchKBFilesByParent(
          id,
          parentId,
          0,
          KB_TREE_DIR_LIMIT,
        )) as unknown as { items?: RawRow[] } | null;
        if (generation !== loadGeneration) return; // 已切换知识库，丢弃

        const items = response?.items ?? [];
        const nodes = items.map((item) => toNode(toKbFile(item)));

        if (parent) {
          parent.children = nodes;
          parent.loaded = true;
          parent.truncated = nodes.length >= KB_TREE_DIR_LIMIT;
        } else {
          treeData.value = nodes;
          rootLoaded.value = true;
        }
        syncPollIds();
      } finally {
        markLoading(loadingKey, false);
        if (!parent) rootLoading.value = false;
      }
    })().finally(() => {
      inflight.delete(loadingKey);
    });

    inflight.set(loadingKey, task);
    return task;
  }

  async function loadRoot(force = false): Promise<void> {
    await loadLevel(null, force);
  }

  async function loadChildren(node: KbTreeNode, force = false): Promise<void> {
    if (!node.file.isDirectory) return;
    await loadLevel(node, force);
  }

  /** 展开/折叠（目录行点击走这里） */
  async function toggle(node: KbTreeNode, expanded: boolean): Promise<void> {
    const next = new Set(expandedIds.value);
    if (expanded) next.add(node.id);
    else next.delete(node.id);
    setExpanded(next);
    if (expanded) await loadChildren(node);
  }

  /** 只刷新某一层（不重载整棵树）；不传则刷新根 */
  async function refreshLevel(node: KbTreeNode | null = null): Promise<void> {
    await loadLevel(node, true);
  }

  async function refreshAll(): Promise<void> {
    // 重载根 + 所有已展开层，保持展开态
    await loadLevel(null, true);
    const expanded = [...expandedIds.value];
    for (const id of expanded) {
      const node = nodeIndex.value.get(id);
      if (node?.file.isDirectory) await loadLevel(node, true);
    }
  }

  // ========== 选中与定位 ==========
  /** 选中节点（文件或目录都算：目录选中只影响"上传/新建文件夹落点"） */
  function select(node: KbTreeNode): void {
    selectedNodeId.value = node.id;
  }

  /** 选中某个目录（右键"上传到此处"用：让上传落点明确到这一层） */
  function selectFolder(id: string): void {
    const node = nodeIndex.value.get(id);
    if (node?.file.isDirectory) selectedNodeId.value = id;
  }

  /** 按 id 选中文件（检索命中直达用；目录 id 会被忽略） */
  function selectFileById(id: string): void {
    const node = nodeIndex.value.get(id);
    if (node && !node.file.isDirectory) selectedNodeId.value = id;
  }

  function clearSelection(): void {
    selectedNodeId.value = null;
  }

  /**
   * 按相对路径展开并选中（检索命中 → 树定位用）。
   * 逐级 `loadChildren`（幂等），返回命中的文件节点。
   */
  async function revealByRelativePath(path: string | null): Promise<KbTreeNode | null> {
    if (!path) return null;
    await loadRoot();

    const segments = path.split("/").filter(Boolean);
    if (segments.length === 0) return null;

    let level = treeData.value;
    let found: KbTreeNode | null = null;

    for (let i = 0; i < segments.length; i++) {
      const name = segments[i];
      const isLast = i === segments.length - 1;
      const node = level.find(
        (n) =>
          n.file.displayName === name && (isLast ? !n.file.isDirectory : n.file.isDirectory),
      );
      if (!node) return null;

      if (!isLast) {
        const next = new Set(expandedIds.value);
        next.add(node.id);
        setExpanded(next);
        await loadChildren(node);
        level = node.children;
      }
      found = node;
    }

    if (found && !found.file.isDirectory) selectedNodeId.value = found.id;
    return found;
  }

  // ========== 树结构更新 ==========
  /** 在某个目录下插入/替换条目（上传完成、新建文件夹）；目标未加载则忽略（展开时会拉） */
  function insertNodes(parentId: string | null, files: KBFile[]): void {
    if (files.length === 0) return;

    let list: KbTreeNode[];
    if (parentId) {
      const parent = nodeIndex.value.get(parentId);
      if (!parent || !parent.loaded) return;
      list = parent.children;
    } else {
      if (!rootLoaded.value) return;
      list = treeData.value;
    }

    for (const file of files) {
      const node = toNode(toKbFile(file));
      const at = list.findIndex((n) => n.id === node.id);
      if (at >= 0) list.splice(at, 1, node);
      else list.push(node);
    }
    list.sort(compareNodes);
    syncPollIds();
  }

  /** 删除节点（含整棵子树）；若删掉的正是当前预览文件则清空选中 */
  function removeNode(id: string): void {
    const parent = findParentList(id);
    if (!parent) return;
    const at = parent.findIndex((n) => n.id === id);
    if (at < 0) return;

    const target = parent[at];
    if (target.file.isDirectory) {
      const walk = (list: KbTreeNode[]): void => {
        for (const n of list) {
          if (n.id === selectedNodeId.value) selectedNodeId.value = null;
          if (n.loaded) walk(n.children);
        }
      };
      walk(target.children);
      const nextExpanded = new Set(expandedIds.value);
      nextExpanded.delete(target.id);
      setExpanded(nextExpanded);
    }
    if (target.id === selectedNodeId.value) selectedNodeId.value = null;

    parent.splice(at, 1);
    syncPollIds();
  }

  /** 就地更新节点（重命名/移动/重新处理后的字段修正） */
  function patchNode(id: string, patch: Partial<KBFile>): void {
    const node = nodeIndex.value.get(id);
    if (!node) return;
    node.file = { ...node.file, ...patch };
  }

  /** 重新处理：置为 pending 并把该文件纳入轮询（页面调完 retry 接口后调用） */
  function markPending(id: string): void {
    const node = nodeIndex.value.get(id);
    if (!node) return;
    node.file = {
      ...node.file,
      processingStatus: "pending",
      progressPercentage: 0,
      errorMessage: null,
    };
    syncPollIds();
  }

  function findParentList(id: string): KbTreeNode[] | null {
    const walk = (list: KbTreeNode[]): KbTreeNode[] | null => {
      for (const node of list) {
        if (node.id === id) return list;
        if (node.loaded) {
          const hit = walk(node.children);
          if (hit) return hit;
        }
      }
      return null;
    };
    return walk(treeData.value);
  }

  function findNode(id: string): KbTreeNode | null {
    return nodeIndex.value.get(id) ?? null;
  }

  // ========== 状态轮询 ==========
  function startPolling(): void {
    if (pollTimer !== null) return;
    pollTimer = setInterval(() => {
      void pollOnce();
    }, KB_TREE_POLL_INTERVAL);
  }

  function stopPolling(): void {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  async function pollOnce(): Promise<void> {
    const id = kbId.value;
    if (!id || pollIds.value.size === 0) {
      stopPolling();
      return;
    }
    try {
      const rows = await apiService.batchGetFileProcessingStatus(id, [
        ...pollIds.value,
      ]);
      if (kbId.value !== id) return; // 期间切换了库
      applyStatuses(rows);
    } catch {
      /* 单次轮询失败不打断：下一轮继续 */
    }
  }

  /** 合并批量状态（白名单字段，不清零未返回的字段） */
  function applyStatuses(rows: unknown): void {
    if (!Array.isArray(rows) || rows.length === 0) return;
    const index = nodeIndex.value;
    const nextPoll = new Set(pollIds.value);

    for (const raw of rows) {
      if (!raw || typeof raw !== "object") continue;
      const row = raw as RawRow;
      const node = index.get(asString(row.id));
      if (!node) continue;
      node.file = { ...node.file, ...pickStatusPatch(row) };
      if (!isPendingStatus(node.file.processingStatus)) nextPoll.delete(node.id);
    }

    pollIds.value = nextPoll;
    if (nextPoll.size === 0) stopPolling();
  }

  // ========== 生命周期 ==========
  /** 切换/进入知识库：清空并重载根。同库重复调用不会重复拉（除非 force） */
  function resetForKb(id: string | null, force = false): void {
    if (kbId.value === id && !force) return;
    stopPolling();
    loadGeneration += 1;
    inflight.clear();
    kbId.value = id;
    treeData.value = [];
    rootLoaded.value = false;
    rootLoading.value = false;
    expandedIds.value = new Set();
    loadingIds.value = new Set();
    selectedNodeId.value = null;
    pollIds.value = new Set();
    if (id) void loadRoot();
  }

  /** 页面卸载/离开详情视图：停轮询并清空选中（树数据可留待下次复用） */
  function suspend(): void {
    stopPolling();
    selectedNodeId.value = null;
  }

  /**
   * 重新进入详情视图时恢复轮询。
   *
   * `suspend()` 会停表，而根数据还在（同库重进不会重拉），所以必须显式按当前树重算一次
   * 集合——否则"离开页面时还在处理中的文件"回来后就再也不刷新了。
   */
  function resumePolling(): void {
    syncPollIds();
  }

  /** 当前节点所在目录的条目统计（预览空态用；只统计已加载部分） */
  function countChildren(node: KbTreeNode | null): { folders: number; files: number } {
    const list = node ? node.children : treeData.value;
    let folders = 0;
    let files = 0;
    for (const n of list) {
      if (n.file.isDirectory) folders += 1;
      else files += 1;
    }
    return { folders, files };
  }

  return {
    // state
    kbId,
    treeData,
    rootLoaded,
    rootLoading,
    expandedIds,
    loadingIds,
    selectedNodeId,
    pollIds,
    // derived
    nodeIndex,
    selectedNode,
    selectedFileNode,
    selectedFolderNode,
    rows,
    isEmpty,
    // actions
    loadRoot,
    loadChildren,
    toggle,
    refreshLevel,
    refreshAll,
    select,
    selectFolder,
    selectFileById,
    clearSelection,
    revealByRelativePath,
    insertNodes,
    removeNode,
    patchNode,
    markPending,
    findNode,
    applyStatuses,
    pollOnce,
    startPolling,
    stopPolling,
    resetForKb,
    suspend,
    resumePolling,
    countChildren,
  };
});
