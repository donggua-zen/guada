/**
 * 统一标签（文件 / 浏览器 / Git 审阅 / 终端 / 进程日志 / 子会话/辅助对话面板）
 */
export interface UnifiedTab {
    /**
     * 'newtab' 仅作遗留兼容：起始页不占用标签栏（openNewTab 只清空 activeTabKey），
     * 此处保留类型以便缓存恢复时过滤旧数据。
     */
    type: 'file' | 'browser' | 'git' | 'terminal' | 'processlog' | 'subagent' | 'subagentlist' | 'workflow' | 'diff' | 'plan' | 'trajectory' | 'sidechat' | 'newtab';
    key: string;       // 'file:<path>' / 'browser:<windowId>' / 'git' / 'terminal:<sessionId>:<id>' / 'processlog:<sessionId>:<jobId>' / 'subagent:<subSessionId>' / 'subagentlist:<sessionId>' / 'workflow:<sessionId>' / 'diff:<turnId>:<path>' / 'plan:<sessionId>' / 'trajectory:<sessionId>' / 'sidechat:<childSessionId>' / 'newtab:<id>'
    // file
    path?: string;
    name?: string;
    extension?: string;
    size?: number;
    lastAccessedAt?: number;  // 最后访问时间戳（LRU 淘汰依据）
    isPreview?: boolean;       // 临时标签标记（单击打开为临时，双击打开为持久）
    /**
     * 文件在工作区外（markdown 里的 file:// 绝对路径指向别处）。
     * 面板据此跳过工作区接口（必然 403），改为提示 + 用系统程序打开。
     */
    outsideWorkspace?: boolean;
    /**
     * 目录树显隐（每个文件标签独立记忆，随标签缓存持久化）。
     * undefined = 从未手动设置 → 按标签状态推导：空白标签展开（便于选文件）、
     * 已打开文件的标签自动收起；手动设置后固定用该值，打开新文件不覆盖。
     */
    treeVisible?: boolean;
    // browser
    windowId?: string;
    title?: string;
    favicon?: string;
    url?: string;
    // terminal
    cwd?: string;
    terminalId?: string;
    // processlog（后台作业日志）
    jobId?: string;       // 稳定 job id（job-...）
    command?: string;     // 执行器 label/命令（标签标题与日志面板头部展示）
    // trajectory（调用轨迹标签）：展示哪个会话的轨迹；缺省 = 侧边栏当前会话，
    // 子代理跳转时携带子会话 id（面板数据随该会话的日志投影）
    targetSessionId?: string;
    // diff（编辑记录标签：仅存骨架，FileChangeEntry 由 tabStore 运行时 Map 持有，不持久化）
    turnId?: string;      // 所属回合 ID（标签 key 的一部分）
    // sidechat（辅助对话标签：子会话可写面板）
    parentSessionId?: string; // 派生该辅助对话的主会话
    ordinal?: number;         // 同一主会话下的显示序号（辅助对话 N）
}

/**
 * 单个主会话的工作区标签快照。
 */
export interface SessionPreviewCache {
    /** 当前激活的标签统一标识（如 'file:src/index.ts' 或 'browser:win_123'），无则为 null */
    activeTabKey: string | null
    /** 完整标签列表（含浏览器元数据，保留顺序） */
    tabs: UnifiedTab[]
    /**
     * @deprecated 旧版缓存字段（isPreviewMode/gitMode 双布尔），仅用于一次性迁移读取
     */
    isPreviewMode?: boolean
    gitMode?: boolean
}

/**
 * 内存态标签快照的外层上限：最多保留 100 个主会话。
 *
 * 注意：这是"主会话条目数"，不是"每个会话的 tab 数"。单个会话的 tabs 没有数量上限；
 * 超出时由 prunePreviewTabCache 先修剪可丢弃 tab（文件/只读面板/已结束子会话），
 * 浏览器与终端等持有真实资源的标签不淘汰。
 */
export const WORKSPACE_TAB_MEMORY_MAX_SESSIONS = 100;

/**
 * 内存态标签快照。
 *
 * 刻意不写 localStorage：标签只是元数据，页面内容/浏览器 webview/终端 PTY 都不在这里；
 * 写盘反而要处理配额、跨刷新恢复与 LRU 静默淘汰。刷新后丢失布局是可接受的取舍。
 */
const sessionMemory = new Map<string, SessionPreviewCache>();
/** 主会话使用顺序（LRU），index 0 = 最近使用 */
const lruOrder: string[] = [];

// 旧版本把标签快照持久化在 localStorage；新版本改为内存态后清掉历史键，释放配额。
try {
    if (typeof localStorage !== 'undefined') {
        localStorage.removeItem('previewTabsCache');
        localStorage.removeItem('previewTabsLRU');
    }
} catch {
    // 隐私模式/受限环境：忽略
}

function removeFromLru(sessionId: string): void {
    const idx = lruOrder.indexOf(sessionId);
    if (idx !== -1) lruOrder.splice(idx, 1);
}

function touchSession(sessionId: string): void {
    removeFromLru(sessionId);
    lruOrder.unshift(sessionId);
}

/**
 * 解析会话切换时的「迁出会话」。
 *
 * - 本组件实例同步过旧会话（prevSessionId 非空）：以它为准；
 * - 组件因路由守卫卸载后重挂载（prevSessionId 为 null）：用 tabStore 的
 *   boundSessionId 判断 —— 仅当它仍是另一个会话时才算真实切换。
 *
 * @returns 需要保存快照并清空的旧会话 id；null 表示同会话重挂载/首次挂载，保留既有标签。
 */
export function resolveOutgoingSessionId(
    prevSessionId: string | null,
    boundSessionId: string | null,
    newSessionId: string | null,
): string | null {
    const candidate = prevSessionId !== null
        ? prevSessionId
        : (boundSessionId !== null && boundSessionId !== newSessionId ? boundSessionId : null)
    return candidate !== null && candidate !== newSessionId ? candidate : null
}

export interface PrunePreviewTabCacheOptions {
    /** 外层主会话上限；缺省 100 */
    maxSessions?: number;
    /** 当前正在使用的主会话：不修剪它的标签 */
    keepSessionId?: string | null;
    /** 判断某个 tab 是否可丢弃（文件/只读面板/已结束子会话等）；browser/terminal 应返回 false */
    isDiscardableTab: (tab: UnifiedTab, sessionId: string) => boolean;
}

export interface PrunePreviewTabCacheResult {
    /** 被整条删除的会话快照 */
    removedSessions: string[];
    /** 被裁掉的 tab 数量 */
    droppedTabs: number;
}

/**
 * 按 LRU 修剪内存态标签快照。
 *
 * 策略（与产品约定一致）：
 * 1. 先修剪可丢弃 tab（文件/只读面板/已结束子会话），不删除浏览器/终端等真实资源；
 * 2. 某个快照被裁空后才删除该主会话条目；
 * 3. 若所有条目都只剩受保护 tab，停止修剪并允许软超限（不为了凑数杀浏览器）。
 *
 * 只对"非当前主会话"生效；当前会话的标签不受影响。
 */
export function prunePreviewTabCache(
    options: PrunePreviewTabCacheOptions,
): PrunePreviewTabCacheResult {
    const max = Math.max(1, options.maxSessions ?? WORKSPACE_TAB_MEMORY_MAX_SESSIONS);
    const removedSessions: string[] = [];
    let droppedTabs = 0;

    if (lruOrder.length <= max) {
        return { removedSessions, droppedTabs };
    }

    // 从最久未使用的一端（数组尾部）向前修剪；keepSessionId 跳过。
    for (let i = lruOrder.length - 1; i >= 0 && lruOrder.length > max; i -= 1) {
        const sessionId = lruOrder[i];
        if (!sessionId || sessionId === options.keepSessionId) continue;

        const state = sessionMemory.get(sessionId);
        if (!state) {
            lruOrder.splice(i, 1);
            continue;
        }

        const kept = state.tabs.filter(
            (tab) => !options.isDiscardableTab(tab, sessionId),
        );
        if (kept.length !== state.tabs.length) {
            droppedTabs += state.tabs.length - kept.length;
            state.tabs = kept;
            // 激活的是被裁掉的 tab → 回退到第一个保留 tab（否则起始页）
            if (
                state.activeTabKey &&
                !kept.some((tab) => tab.key === state.activeTabKey)
            ) {
                state.activeTabKey = kept[0]?.key ?? null;
            }
        }

        if (kept.length === 0) {
            sessionMemory.delete(sessionId);
            lruOrder.splice(i, 1);
            removedSessions.push(sessionId);
        }
    }

    return { removedSessions, droppedTabs };
}

/** 仅供测试：清空模块级内存状态 */
export function resetPreviewTabCacheForTests(): void {
    sessionMemory.clear();
    lruOrder.length = 0;
}

/**
 * 工作区标签内存缓存（per renderer window，刷新即失）。
 *
 * 只保存标签骨架与少量元数据（路径/标题/URL/id），不保存文件正文、消息、diff 文本、
 * 终端输出或 webview 状态；因此内存占用很小，不需要按数量做激进淘汰。
 */
export function usePreviewTabCache() {
    /** 保存某个主会话的标签状态 */
    function saveSession(sessionId: string, state: SessionPreviewCache): void {
        sessionMemory.set(sessionId, state);
        touchSession(sessionId);
    }

    /** 读取某个主会话的标签状态（读取会刷新 LRU 顺序） */
    function getSession(sessionId: string): SessionPreviewCache | null {
        const state = sessionMemory.get(sessionId);
        if (!state) return null;

        touchSession(sessionId);

        // 旧版 processlog 标签以 OS PID 为 key，新版本统一用稳定 jobId。
        // 前后端一起发布，不迁移旧标签：直接丢弃，避免打开一个永远 404 的面板。
        const migrated = state.tabs.filter(
            (tab) => tab.type !== 'processlog' || !!tab.jobId,
        );
        if (migrated.length !== state.tabs.length) {
            state.tabs = migrated;
            if (
                state.activeTabKey?.startsWith('processlog:') &&
                !migrated.some((tab) => tab.key === state.activeTabKey)
            ) {
                state.activeTabKey = null;
            }
        }

        return state;
    }

    /** 删除某个主会话的标签状态 */
    function removeSession(sessionId: string): void {
        sessionMemory.delete(sessionId);
        removeFromLru(sessionId);
    }

    return {
        saveSession,
        getSession,
        removeSession,
    }
}
