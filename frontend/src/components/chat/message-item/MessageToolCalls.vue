<template>
  <div class="process-section tool-calls-section space-y-2">
    <div class="" v-for="(tool, toolIndex) in toolCalls" :key="toolIndex">
      <!-- 循环展示每个工具调用 -->
      <!-- 通用工具头部：状态图标 + 状态文案 + 参数摘要 + 折叠开关。
           独立渲染行（计划卡等）不渲染——整行只有卡片，状态由卡片头部徽标表达。 -->
      <div v-if="!standaloneRows[toolIndex]"
        class="tool-call-row group flex items-center text-sm text-(--gd-color-text-subtle) cursor-pointer min-w-0"
        :class="{ 'gd-run-shimmer': isToolExecuting(tool, toolIndex) }"
        @click.stop="toggleExpand(toolIndex)">
        <component v-if="tool.outcome === 'error' || tool.outcome === 'rejected'" :is="getToolIcon(tool)"
          class="tool-call-icon w-3.5 h-3.5 shrink-0" style="color: var(--gd-color-danger);" />
        <component v-else-if="tool.outcome === 'aborted' || tool.outcome === 'skipped'" :is="getToolIcon(tool)"
          class="tool-call-icon w-3.5 h-3.5 shrink-0" style="color: var(--gd-color-text-subtlest);" />
        <component v-else :is="getToolIcon(tool)" class="tool-call-icon w-3.5 h-3.5 shrink-0 text-(--gd-color-text-subtle)" />
        <div class="ml-1.5 min-w-0 flex-1 flex items-center overflow-hidden">
          <span class="shrink-0"
            :class="tool.outcome === 'aborted' ? 'text-(--gd-color-text-subtlest)' : ''">{{
              getActionText(tool, toolIndex) }}</span>
          <!-- 文件类工具：三段式行头——文件名 chip（扩展名图标 + basename，
               优先显示、hover 看全路径）+ 目录串（带尾斜杠，次要色，优先被截断） -->
          <template v-if="rowDisplays[toolIndex].file">
            <span v-if="rowDisplays[toolIndex].remoteName" class="shrink-0 ml-1.5 text-sm">{{ t('chat.toolCalls.remote') }}·</span>
            <span class="tool-file-chip inline-flex min-w-0 max-w-full items-center gap-1 ml-1.5"
              :class="{ 'is-openable': canOpenToolFile(toolIndex) }"
              v-tooltip="rowDisplays[toolIndex].file!.fullPath"
              @click="openToolFile(toolIndex, $event)">
              <img :src="rowDisplays[toolIndex].fileIcon" class="w-3.5 h-3.5 shrink-0" alt="" />
              <span class="tool-file-chip__name min-w-0 truncate text-(--gd-color-text)">{{ rowDisplays[toolIndex].file!.fileName }}</span>
            </span>
            <span v-if="rowDisplays[toolIndex].file!.dirPath" class="min-w-0 truncate ml-1.5 text-sm shrink-[2] text-(--gd-color-text-subtlest)"
              v-tooltip="rowDisplays[toolIndex].file!.fullPath">{{ rowDisplays[toolIndex].file!.dirPath }}</span>
          </template>
          <!-- 其余工具：单行参数摘要（原样/计数，可截断） -->
          <span v-else-if="rowDisplays[toolIndex].argsText" class="text-sm ml-1.5 truncate">{{ rowDisplays[toolIndex].argsText }}</span>
          <!-- 工具产出图片数量徽标（缩略图在展开区；此处让闭合状态也能看出有图） -->
          <span v-if="toolImages[toolIndex].length" class="tool-image-count shrink-0"
            v-tooltip="t('chat.toolCalls.imageCount', { count: toolImages[toolIndex].length })">
            <Image24Regular class="w-[13px] h-[13px]" />
            {{ toolImages[toolIndex].length }}
          </span>
          <!-- diff 类工具的增删行数徽章 -->
          <span v-if="rendererStat(toolIndex)" class="ml-1.5 shrink-0 font-mono text-xs flex items-center gap-1.5">
            <span v-if="rendererStat(toolIndex)!.added" class="keep-color" style="color: var(--gd-color-diff-added)">+{{ rendererStat(toolIndex)!.added }}</span>
            <span v-if="rendererStat(toolIndex)!.removed" class="keep-color" style="color: var(--gd-color-diff-removed)">−{{ rendererStat(toolIndex)!.removed }}</span>
          </span>
        </div>
        <!-- 子代理工具：打开对应子代理会话的面板（点击不触发行展开；
             无 provide 的宿主如 Bot 会话面板下不渲染） -->
        <span v-if="canOpenSubAgentPanel && subAgentLinks[toolIndex]" v-tooltip="t('chat.toolCalls.openSubAgentPanel')" class="open-subagent-btn shrink-0 opacity-0 group-hover:opacity-100 transition-opacity duration-200" @click.stop="openSubAgentPanel(toolIndex)">
            <PanelRightExpand20Filled class="w-3.5 h-3.5" />
          </span>
        <!-- 展开箭头：右端对齐（ml-auto），闭合朝右、展开朝下；hover 时显示，展开后持续显示。
             已跳过的工具没有可展开内容（参数原文不渲染），不显示箭头。 -->
        <ChevronDown12Regular v-if="tool.outcome !== 'skipped'" class="w-4 h-4 shrink-0 ml-auto text-(--gd-color-text-subtlest) transition-all duration-200"
          :class="isExpanded(toolIndex) ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 -rotate-90'" />
      </div>

      <!-- 内联结果区（默认闭合，点击展开；图片产出在展开后以缩略图展示，
           行头的图片数量徽标用于闭合状态提示有图）。
           独立渲染工具行（计划卡等）不套这层外框——卡片自带边框，避免双边框；
           同时整行只有卡片（见 .is-plain 清掉的 22px 左缩进）。 -->
      <div v-if="isExpanded(toolIndex)" class="tool-result-inline"
        :class="{ 'is-plain': standaloneRows[toolIndex] }">
        <!-- 远程工作区：单行只显示「远程」标识，展开后在此显示具体连接名（来自 workspace 参数） -->
        <div v-if="rowDisplays[toolIndex].remoteName" class="tool-workspace-line">
          {{ t('chat.toolCalls.remoteWorkspace', { name: rowDisplays[toolIndex].remoteName }) }}
        </div>
        <!-- 仅失败时显示状态提示（成功/无响应不显示状态文案，直接展示结果或留空）；
             独立渲染行不显示——其失败/拒绝状态由卡片头部徽标承担 -->
        <div v-if="!standaloneRows[toolIndex] && (tool.outcome === 'error' || tool.outcome === 'rejected')"
          class="flex items-center text-xs text-gray-500 dark:text-gray-400 mb-1.5">
          <ErrorCircle16Regular class="w-3.5 h-3.5" style="color: var(--gd-color-danger)" />
          <span class="ml-1.5">{{ t('chat.toolCalls.resultFailed') }}</span>
        </div>

        <!-- 定制渲染：按 renderer 声明（后端 display.renderer / 内置映射）优先展示参数 -->
        <ToolCustomView v-if="rendererInfos[toolIndex]" :info="rendererInfos[toolIndex]!"
          :response="getToolResponses(toolIndex)" :is-error="tool.outcome === 'error'"
          :executing="isToolExecuting(tool, toolIndex)" :session-id="props.sessionId"
          :pending-approval="isPendingApproval(tool)" :status="planCardStatus(toolIndex)" />

        <!-- 子代理派生行：整行只有专用行组件（图标 + 子智能体 + 名称 + 任务摘要），
             点击名称/任务摘要打开子代理面板。无 renderer，不走走 kind → ToolCustomView 管线。 -->
        <SubAgentToolRow v-else-if="subAgentSpawnRows[toolIndex]" :tool="tool"
          :link="subAgentLinks[toolIndex] || null" :response="getToolResponses(toolIndex)"
          :executing="isToolExecuting(tool, toolIndex)"
          :failed="tool.outcome === 'error' || tool.outcome === 'rejected'"
          :clickable="canOpenSubAgentPanel && !!subAgentLinks[toolIndex]"
          @open="openSubAgentPanel(toolIndex)" />

        <!-- 工作流运行行：workflow_run 在调用处原地渲染进度卡（run 行 + 成员树 + 日志 +
             返回值折叠）。整行由卡片承担，不走通用 IO 区——返回值由卡片内的折叠承载，
             避免长达 30k 字符的返回值被无折叠地摊进对话流。 -->
        <WorkflowRunInlineCard v-else-if="workflowRunRows[toolIndex]" :tool="tool"
          :response="getToolResponses(toolIndex)" :executing="isToolExecuting(tool, toolIndex)"
          :session-id="props.sessionId" />

        <!-- TODO 工具行：独立成组（不并入过程步骤），卡片自身默认折叠，
             显示状态图标 + 当前事项 + 完成数，点击展开完整待办列表。 -->
        <TodoToolRow v-else-if="todoRows[toolIndex]" :tool="tool"
          :response="getToolResponses(toolIndex)" :executing="isToolExecuting(tool, toolIndex)"
          :failed="tool.outcome === 'error' || tool.outcome === 'rejected'" />

        <!-- 通用展示（无 renderer 声明）：输入 / 输出 两段式。
             工具产出图片属于输出，放在"输出"段内、文本结果之前。 -->
        <div v-else class="io-layout">
          <div class="io-section">
            <span class="io-label">{{ t('chat.toolCalls.inputLabel') }}</span>
            <pre class="io-content">{{ formatToolArgs(tool) }}</pre>
          </div>
          <template v-if="getToolResponses(toolIndex) && (responseTexts[toolIndex] || toolImages[toolIndex].length)">
            <div class="io-divider" role="separator"></div>
            <div class="io-section io-section--output">
              <span class="io-label">{{ t('chat.toolCalls.outputLabel') }}</span>
              <div class="io-output">
                <ToolImageGrid :images="toolImages[toolIndex]" />
                <pre v-if="responseTexts[toolIndex]" class="io-content">{{ responseTexts[toolIndex] }}</pre>
              </div>
            </div>
          </template>
        </div>

        <!-- 定制卡片/子代理/工作流行的图片：放在卡片之后（这些分支没有通用"输出"段） -->
        <ToolImageGrid v-if="!genericIoRows[toolIndex]" :images="toolImages[toolIndex]" after />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, inject } from 'vue';
import { useI18n } from 'vue-i18n';
import { ErrorCircle16Regular, ChevronDown12Regular, PanelRightExpand20Filled, Image24Regular } from '@vicons/fluent';
import { parse as partialParse } from 'partial-json';
import {
  type ToolCall,
  type ToolRendererInfo,
  type PlanCardStatus,
  getToolConfig, getToolIcon,
  getToolArgs, getArgsDisplay,
  getToolRenderer, getRendererArgs,
  isStandaloneRendererKind, isPlainToolRow,
  resolvePlanCardStatus, resolveToolName,
  TODO_TOOL_NAME,
} from '@/utils/toolDisplay';
import { SUB_AGENT_SPAWN_TOOL } from '@/utils/subAgentTools';
import { WORKFLOW_RUN_TOOL } from '@/utils/workflowTools';
import { countDiffLines } from '@/utils/diff';
import { extractResultContent } from '@/utils/toolResult';
import { formatArgsTextWithRemote, getRemoteWorkspaceName, getToolFileOpenTarget } from '@/utils/toolWorkspace';
import { getFileIcon } from '@/composables/useFileIcon';
import { resolveSubAgentLink, findToolResponse } from '@/utils/subAgentLink';
import type { ToolCallResponseEntry } from '@/types/message';
import type { FileRef } from '@/types/stream/content-block.types';
import ToolCustomView from './tool-renderers/ToolCustomView.vue';
import SubAgentToolRow from './SubAgentToolRow.vue';
import WorkflowRunInlineCard from './WorkflowRunInlineCard.vue';
import TodoToolRow from './TodoToolRow.vue';
import ToolImageGrid from './ToolImageGrid.vue';
import { useSessionStore } from '@/stores/session';
import { perfStart } from '@/utils/perf';
import { getDisclosure, setDisclosure } from '@/utils/disclosureState';

const props = defineProps<{
  toolCalls: ToolCall[];
  toolResponses?: ToolCallResponseEntry[];
  isStreaming?: boolean;
  sessionId?: string;
  /**
   * 行级展开状态的持久键前缀（由 TurnItem 传入 `<turnId>\0<itemId>`）。
   * 有值时展开状态写入模块级 disclosureState，回合被回收重挂后仍保持；
   * 无值时退回组件本地状态（其他宿主行为不变）。
   */
  persistKey?: string;
}>();

const { t } = useI18n();
const sessionStore = useSessionStore();

// ── 待审批锚点：会话级交互卡**队列**里的 toolCallId 命中本行 → 该工具正在等用户批准
//    （并发工具调用可能同时有多个在等，全部高亮；参数已定稿、结果未回）──

const pendingApprovalToolCallIds = computed(
  () =>
    new Set(
      sessionStore
        .peekSessionPendingAskQueue(props.sessionId || '')
        .map((ask) => ask.toolCallId)
        .filter((id): id is string => !!id),
    ),
);
const isPendingApproval = (tool: ToolCall): boolean =>
  !!tool.id && pendingApprovalToolCallIds.value.has(tool.id);

// ── 子代理跳转（工具行 → 侧边栏工作区打开 subagent 标签）──

/** ChatPage provide；无 provide 的宿主（Bot 会话面板等）下为 null → 不渲染入口 */
const openSubAgentSession = inject<((subSessionId: string) => void) | null>(
  'workspace:openSubAgentSession',
  null,
);

/** 宿主是否提供子代理面板入口（无入口时子代理行仍渲染，只是不可点） */
const canOpenSubAgentPanel = openSubAgentSession !== null;

/** ChatPage provide；无工作区侧边栏的宿主（Bot 会话面板等）下为 null → 文件名不可点 */
const openWorkspaceFile = inject<((filePath: string) => void) | null>(
  'workspace:openFile',
  null,
);

/** 每行可跳转的子代理会话（null = 该行无唯一目标，不显示入口/不可点）。
 *  与面板入口可用性解耦：行组件需要 link.name 渲染名称，宿主无入口时也要解析。 */
const subAgentLinks = computed(() => {
  // 会话级索引（subagent_link 流帧 + sub_agent/link 事件双写）：不随回合树重建而丢失。
  // 纯读访问器：渲染路径不能走 getSessionState（会创建缓存 → 递归更新）。
  const indexed = sessionStore.peekSubAgentLinks(props.sessionId || '');
  return props.toolCalls.map((tool, index) =>
    resolveSubAgentLink(
      tool,
      findToolResponse(tool, index, props.toolResponses),
      tool.id ? indexed?.[tool.id] : undefined,
    ),
  );
});

const openSubAgentPanel = (index: number): void => {
  const link = subAgentLinks.value[index];
  if (link) openSubAgentSession?.(link.subSessionId);
};

// ── 执行状态 ──

const isToolExecuting = (tool: ToolCall, index: number): boolean => {
  if (tool.outcome) return false;
  if (props.isStreaming === false) return false;
  if (getToolResponses(index)) return false;
  return true;
};

// ── 展示文案 ──

const getActionText = (tool: ToolCall, toolIndex: number): string => {
  const config = getToolConfig(tool);
  const executing = isToolExecuting(tool, toolIndex);
  if (tool.outcome === 'aborted') {
    return `${config.text.completed}（${t('chat.toolCalls.aborted')}）`;
  }
  // 参数在流式传输中被截断：工具未执行，参数原文不渲染（审计日志里可见）
  if (tool.outcome === 'skipped') {
    return `${config.text.completed}（${t('chat.toolCalls.skipped')}）`;
  }
  return executing ? config.text.executing : config.text.completed;
};

// ── 展开/闭合（默认闭合，点击展开）──
// 例外：整行只有卡面的工具（计划卡、子智能体行、待办卡等，isPlainToolRow）默认展开——
// 正文就是内容本身，模型还在写时就要"边写边看"，不该先点一下才可见；用户显式折叠后尊重其选择。
//
// 状态存放：有 persistKey（由 TurnItem 传入 `<turnId>\0<itemId>`）时写入模块级
// disclosureState，这样工具行所在的回合被有界窗口回收、重新挂载后仍保持展开；
// 没有 persistKey 的其他宿主退回组件本地状态，行为不变。
const localExpanded = ref<Set<number>>(new Set());
const localCollapsed = ref<Set<number>>(new Set());

/** 默认展开的行：仅整行只有卡面的工具（计划卡/子智能体/工作流/待办卡）——正文即内容本身。
 *  带图片的工具行不再默认展开：行头的图片数量徽标已能提示有产出，点击行再看缩略图。
 *  ask_user 独立成组但沿用通用行外观，保持默认收起（点开看参数与答案原文）。 */
const isDefaultExpandedRow = (index: number): boolean => {
  const tool = props.toolCalls[index];
  if (!tool) return false;
  return isPlainToolRow(tool);
};

/** 行级持久键：`<persistKey>\0<toolCallId|index>`（同一工具行跨卸载稳定） */
const rowKey = (index: number): string | null => {
  if (!props.persistKey) return null;
  const tool = props.toolCalls[index];
  const id = tool?.id || `i${index}`;
  return `${props.persistKey}\u0000${id}`;
};

const isExpanded = (index: number): boolean => {
  const key = rowKey(index);
  const persisted = key ? getDisclosure(key) : undefined;
  if (persisted !== undefined) return persisted;
  if (!key) {
    if (localExpanded.value.has(index)) return true;
    return isDefaultExpandedRow(index) && !localCollapsed.value.has(index);
  }
  return isDefaultExpandedRow(index);
};

/**
 * 独立渲染行（计划卡、子代理行、排序/工作流卡、待办卡）：整行只有卡片——不渲染通用工具
 * 头部（状态文案/参数摘要/折叠箭头），也不吃结果容器的 22px 左缩进。
 *
 * 判定用 isPlainToolRow 而不是 isStandaloneTool：后者是**分组分段**语义（是否切断过程组），
 * 前者是**画法**语义（只要行内容由专用卡面承担，就不套通用行头）。
 * 两者不等价：ask_user 要独立成段，但沿用通用行外观，只命中前者。
 */
const standaloneRows = computed<boolean[]>(() =>
  props.toolCalls.map((tool) => isPlainToolRow(tool)),
);

/** 子代理派生行（专用行组件渲染，无 renderer，不走定制渲染管线） */
const subAgentSpawnRows = computed<boolean[]>(() =>
  props.toolCalls.map((tool) => resolveToolName(tool) === SUB_AGENT_SPAWN_TOOL),
);

/**
 * 工作流运行行：workflow_run 在调用处原地渲染进度卡（专用行组件，同子代理行范式）。
 *
 * 无「回退通用 IO 行」分支：分组层的独立成块判定（messageUtils.doGrouping 读 isStandaloneTool）
 * 只看工具名、拿不到 run 绑定状态，回退会让老会话的脚本与返回值被无折叠地摊开
 * （独立组 isExpanded 且不可折叠）。历史兼容改由卡片内部承担：绑不到 run 时按工具结果
 * 给出终态头 + 返回值，不再渲染进度树。
 */
const workflowRunRows = computed<boolean[]>(() =>
  props.toolCalls.map((tool) => resolveToolName(tool) === WORKFLOW_RUN_TOOL),
);

/** TODO 工具行（独立成组 + 专用待办卡） */
const todoRows = computed<boolean[]>(() =>
  props.toolCalls.map((tool) => resolveToolName(tool) === TODO_TOOL_NAME),
);

const toggleExpand = (index: number): void => {
  // 已跳过的工具（参数被截断）没有可展开内容：参数原文不渲染，只留状态占位
  if (props.toolCalls[index]?.outcome === 'skipped') return;
  const nowExpanded = isExpanded(index);
  const key = rowKey(index);
  if (key) {
    // 写用户选择：显式值优先于「独立工具行默认展开」的派生结果
    setDisclosure(key, !nowExpanded);
    return;
  }
  const nextExpanded = new Set(localExpanded.value);
  const nextCollapsed = new Set(localCollapsed.value);
  if (nowExpanded) {
    nextExpanded.delete(index);
    nextCollapsed.add(index);
  } else {
    nextExpanded.add(index);
    nextCollapsed.delete(index);
  }
  localExpanded.value = nextExpanded;
  localCollapsed.value = nextCollapsed;
};

/** 结果取后端返回的工具结果：按 toolCallId 优先匹配（并行调用结果到达顺序不保证与
 *  调用顺序一致，纯下标会错位串结果），id 缺失或未到达时回退下标 */
const getToolResponses = (index: number): ToolCallResponseEntry | undefined => {
  const tool = props.toolCalls[index];
  if (!tool) return undefined;
  return findToolResponse(tool, index, props.toolResponses) as ToolCallResponseEntry | undefined;
};

// ── 工具产出图片（tool-result.images）──

/** 每个工具行产出的图片引用；无图/结果未到时为空数组 */
const toolImages = computed<FileRef[][]>(() =>
  props.toolCalls.map((_, index) => getToolResponses(index)?.images ?? []),
);

/** 通用 IO 区的输出文本（空内容不渲染输出段，纯图片结果不显示 [object Object]） */
const responseTexts = computed<string[]>(() =>
  props.toolCalls.map((_, index) => formatToolResponse(getToolResponses(index))),
);

// ── 远程工作区标识（通用 workspace 参数约定，无工具名白名单）──
// 单行摘要加「远程·」前缀；展开区显示连接名。本地调用两项均为空。
// 文件类工具（argsKey = file_path）拆成「文件名 + 目录」三段式行头：
// 文件名 chip 带扩展名图标、尽量完整显示；目录串（带尾斜杠）次要色、优先被截断。
const rowDisplays = computed(() => {
  const span = perfStart('toolCalls.rowDisplays');
  const rows = props.toolCalls.map((tool) => {
    const remoteName = getRemoteWorkspaceName(tool);
    const display = getArgsDisplay(tool);
    const file = display?.file ?? null;
    return {
      remoteName,
      file,
      fileIcon: file ? getFileIcon(file.fileName) : '',
      argsText: formatArgsTextWithRemote(
        display?.text,
        remoteName,
        t('chat.toolCalls.remote'),
      ),
    };
  });
  span?.end({ calls: props.toolCalls.length });
  return rows;
});

/** 文件类工具：本地且已结束调用的可打开目标；远程/执行中为 null（点击仍展开行） */
const fileOpenTargets = computed(() =>
  props.toolCalls.map((tool, index) =>
    getToolFileOpenTarget(tool, {
      executing: isToolExecuting(tool, index),
      remoteName: rowDisplays.value[index]?.remoteName,
    }),
  ),
);

const canOpenToolFile = (index: number): boolean =>
  !!openWorkspaceFile && !!fileOpenTargets.value[index];

/** 点击文件名：可打开时阻止冒泡并开预览；不可打开时让点击继续触发行展开 */
const openToolFile = (index: number, event: MouseEvent): void => {
  const target = fileOpenTargets.value[index];
  if (!target || !openWorkspaceFile) return;
  event.stopPropagation();
  openWorkspaceFile(target.path);
};

// ── 定制渲染（renderer 声明：后端 display.renderer 优先，内置映射兜底） ──

const rendererInfos = computed<(ToolRendererInfo | null)[]>(() => {
  const span = perfStart('toolCalls.rendererInfos');
  const infos = props.toolCalls.map((tool) => {
    const renderer = getToolRenderer(tool);
    if (!renderer) return null;
    const args = getRendererArgs(tool, renderer);
    if (!args) {
      // 独立渲染行（计划卡）：参数未到也要把整行交给卡片——卡片自带「生成中」占位。
      // 若在这里 return null，头部已移除、正文又未就绪，会留下一整行空白。
      return isStandaloneRendererKind(renderer.kind)
        ? { kind: renderer.kind, args: {} }
        : null;
    }
    // diff 两侧均为空无内容可展示，回退通用渲染
    if (renderer.kind === 'diff' && !args.oldValue && !args.newValue) return null;
    const info: ToolRendererInfo = { kind: renderer.kind, args };
    if (renderer.kind === 'diff') {
      info.stat = countDiffLines(args.oldValue ?? '', args.newValue ?? '');
    }
    return info;
  });
  span?.end({ calls: props.toolCalls.length });
  return infos;
});

/** 通用 IO 行：没有定制卡片/子代理/工作流分支，图片放在"输出"段内 */
const genericIoRows = computed<boolean[]>(() =>
  props.toolCalls.map(
    (_, index) =>
      !rendererInfos.value[index] &&
      !subAgentSpawnRows.value[index] &&
      !workflowRunRows.value[index] &&
      !todoRows.value[index],
  ),
);

/** 计划卡终态徽标（批准/拒绝/中断/失败）；undefined = 执行中，卡片显示流式提示 */
const planCardStatus = (index: number): PlanCardStatus | undefined => {
  const tool = props.toolCalls[index];
  if (!tool) return undefined;
  const meta = getToolResponses(index)?.meta;
  const approved = typeof meta?.planApproved === 'boolean' ? meta.planApproved : undefined;
  return resolvePlanCardStatus(tool.outcome, approved);
};

const rendererStat = (index: number): ToolRendererInfo['stat'] | undefined => {
  const tool = props.toolCalls[index];
  if (!tool) return undefined;
  // 只有 diff 卡片有增删徽章。非 diff 直接返回，避免在这里求值 rendererInfos——
  // 否则折叠的 write/content 行也会在流式期间反复全量解析带整份文件的 arguments。
  if (getToolRenderer(tool)?.kind !== 'diff') return undefined;
  // 执行中参数还在增长：每来一个 delta 都对全文做一次 diff 代价太高，
  // 徽章等调用结束（outcome 落定）后再出。
  if (props.isStreaming && !tool.outcome) return undefined;
  return rendererInfos.value[index]?.stat;
};

// ── 参数 / 结果格式化 ──

/** 输入段：参数 pretty-print（流式部分 JSON 经 partial-json 容错解析） */
const formatToolArgs = (tool: ToolCall): string => {
  const args = getToolArgs(tool);
  if (args === undefined || args === null) return '';
  if (typeof args === 'string') {
    try {
      return JSON.stringify(partialParse(args), null, 2);
    } catch {
      return args;
    }
  }
  try {
    return JSON.stringify(args, null, 2);
  } catch {
    return String(args);
  }
};

const formatToolResponse = (response?: ToolCallResponseEntry): string => {
  if (!response) return t('chat.toolCalls.noResponse');
  // 纯图片结果（content 为空）：输出段留空，避免把整个响应对象序列化成 [object Object]
  if (!response.content) return '';
  const content = extractResultContent(response);
  if (content) {
    if (typeof content === 'string') return content;
    return JSON.stringify(content, null, 2);
  }
  return String(response);
};
</script>

<style scoped>
/* 打开子代理面板：与展开箭头同节奏显隐（整行 hover 时出现，故预留位置不引起跳动） */
.open-subagent-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  margin-left: 8px;
  color: var(--gd-color-text-gray);
  cursor: pointer;
  transition: color 0.15s ease;
}

.open-subagent-btn:hover {
  color: var(--gd-color-primary);
}

/* 内联结果区：统一卡片容器（边框 + 圆角 + 微透明表面底色）区分展开内容与正文；
   margin-left 20px = 工具图标 14px + 标题间距 6px，让详情块缩进与标题文字对齐、错开图标。
   横向内边距抽成 --tool-card-pad-x：内部各视图的滚动区用等量负边距抵消，
   让滚动条贴住卡片右边框，而不是被内边距顶开、悬空在中间。 */
.tool-result-inline {
  --tool-card-pad-x: 12px;
  margin-top: 4px;
  margin-left: 20px;
  padding: 4px var(--tool-card-pad-x);
  border: 1px solid var(--gd-color-border);
  border-radius: 4px;
  /* 微微透明：透出下方正文一点底色，视觉更轻 */
  background: color-mix(in srgb, var(--gd-color-surface) 80%, transparent);
}

/* 独立渲染工具行（计划卡等）：不套第二层外框与底色——卡片自带边框（"不再套一层通用工具卡"）。--tool-card-pad-x 归零，避免内部视图的负边距把内容
   顶出卡片（该变量本是用来抵消本层横向内边距的）。
   margin 也归零：没有工具头部后，20px 左缩进（= 图标 14px + 间距 6px）失去对齐对象，
   卡片左缘与助手正文左缘对齐；4px 顶距同理（它本是头部与结果之间的间隔）。 */
.tool-result-inline.is-plain {
  --tool-card-pad-x: 0px;
  margin-top: 0;
  margin-left: 0;
  padding: 0;
  border: none;
  border-radius: 0;
  background: none;
}

/* 展开区的远程工作区信息行：单行只标「远程」，具体连接名在这里可见 */
.tool-workspace-line {
  margin-bottom: 4px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--gd-color-text-gray);
  word-break: break-all;
}

/* 通用展示：输入 / 输出 两段式 */
.io-layout {
  max-height: 240px;
  overflow-y: auto;
  overflow-x: hidden;
  /* 满铺到卡片内缘：滚动条贴右边框（正文留白改由 .io-content 承担） */
  margin-right: calc(-1 * var(--tool-card-pad-x));
}

.io-section {
  display: flex;
  align-items: baseline;
  gap: 12px;
  padding: 5px 0;
}

.io-label {
  flex-shrink: 0;
  width: 3em;
  font-size: 12px;
  color: var(--gd-color-text-gray);
  user-select: none;
}

.io-divider {
  border-top: 1px solid var(--gd-color-border);
  /* 与 .io-content 的右侧留白对齐，分割线不顶到卡片边框 */
  margin-right: var(--tool-card-pad-x);
}

.io-content {
  flex: 1;
  min-width: 0;
  margin: 0;
  /* 滚动区已满铺，右侧留白收在正文上（保证换行位置与改动前一致） */
  padding-right: var(--tool-card-pad-x);
  font-size: 12px;
  color: var(--gd-color-text);
}

.tool-result-inline pre {
  white-space: pre-wrap;
  word-break: break-word;
  font-family: 'Consolas', 'Monaco', 'Courier New', monospace;
  margin: 0;
  line-height: 1.5;
}

/* 输出段：图片从顶部开始排列，标签与内容顶部对齐（baseline 会让标签被图片底边拉低） */
.io-section--output {
  align-items: flex-start;
}

/* 输出段容器：图片与文本结果纵向排列（图片在上，文本在下）。
   右侧留白收在容器上，图片和文本都不会压到滚动条；内部 .io-content 不再重复留白 */
.io-output {
  flex: 1;
  min-width: 0;
  padding-right: var(--tool-card-pad-x);
}

.io-output .io-content {
  padding-right: 0;
}

/* 工具行头部的图片数量徽标 */
.tool-image-count {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  margin-left: 6px;
  font-size: 12px;
  color: var(--gd-color-text-gray);
}
/* 文件类工具行：仅本地、已结束调用的文件名可点；hover 用主题色 + 下划线提示打开 */
.tool-file-chip.is-openable {
  cursor: pointer;
}

.tool-file-chip.is-openable:hover .tool-file-chip__name {
  color: var(--gd-color-primary);
  text-decoration: underline;
  text-underline-offset: 2px;
}

/* 图标按块级参与 flex 居中：避免行内基线的 1px 下沉 */
.tool-call-icon {
  display: block;
}

/* 只过渡文字色：过渡 background-color 会在扫光类移除时把整行背景从实色淡出
   （background-clip 已恢复默认，背景不再裁进文字），表现为一次黑底闪烁。 */
.tool-call-row {
  transition: color 0.2s ease;
}

/* 行悬停高亮：整行文字提亮（-webkit-text-fill-color 会继承到子文本）。
   水波纹文案自身声明了 transparent 填充，优先于继承值，波纹不受影响；
   .keep-color 保住 diff 增删色不被提亮覆盖。 */
.tool-call-row:not(.gd-run-shimmer):hover {
  -webkit-text-fill-color: var(--gd-color-text);
}

.tool-call-row:hover .keep-color {
  -webkit-text-fill-color: currentColor;
}

.tool-call-row:hover .tool-call-icon {
  color: var(--gd-color-text);
}

</style>
