<template>
  <!-- 会话级全局统一交互卡（sessionId 唯一锚点，不挂回合）。
       审批（kind=approval，ask 特例）/ 询问（kind=ask）
       共用一张卡：多问题分页（右上箭头翻页）、选项按钮 + 常驻自定义输入行、
       单击选项仅"选中"（不提交、不自动翻页），双击选项或点「提交」才提交（防误触）；
       「忽略」= 不回答并停止当前轮（后端仅有"用户停止"能终结一次待答）。
       提交后按 requestId 凭证回传匹配等待者，无超时。 -->
  <div class="session-cards w-full flex flex-col gap-2">
    <!-- :duration 显式给时长：transitionend 不可靠时（后台标签页 rAF 冻结、元素曾处于
         不可见容器等）Vue 也会按定时器移除节点，避免卡片卡在过渡里以 opacity:0 残留并占住布局 -->
    <Transition name="card-slide" :duration="200">
      <div v-if="askCtx"
        :key="askCtx.requestId"
        class="ask-card w-full bg-(--gd-color-surface) border border-(--gd-color-surface-border) rounded-(--gd-size-dialog-rounded-radius) px-4 py-3 shadow-sm"
        @keydown="onOptionsKeydown">
        <!-- 头部：kind 分支标题 + 卡片标题 + 工具名 + 右端分页器（全部一行，省垂直空间；
             工具名原先单占一行，现并进同行，超长时截断并悬停看全称。
             计划审批不显示工具名——标题已说明来意，submit_plan 对用户是噪音） -->
        <div class="flex shrink-0 min-w-0 items-center gap-2">
          <span
            class="shrink-0 inline-flex items-center rounded px-1.5 py-0.5 text-xs font-medium"
            :class="kindBadgeClass">
            {{ kindTitle }}
          </span>
          <span v-if="askCtx.title" class="min-w-0 truncate text-sm font-medium text-(--gd-color-text)">
            {{ askCtx.title }}
          </span>
          <span v-if="askCtx.toolName && !isPlanApproval"
            class="shrink-0 max-w-40 truncate rounded px-1.5 py-0.5 bg-orange-100 dark:bg-orange-900/40 text-orange-700 dark:text-orange-300 text-xs font-mono"
            :title="askCtx.toolName">
            {{ askCtx.toolName }}
          </span>
          <span class="flex-1"></span>
          <!-- 并发待答计数：同会话还有多少个在排队（后端无超时，漏答会卡住回合） -->
          <span v-if="waitingCount > 0"
            class="shrink-0 inline-flex items-center rounded px-1.5 py-0.5 text-xs font-medium bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300"
            v-tooltip="t('chat.ask.queueTooltip')">
            {{ t('chat.ask.queueMore', { n: waitingCount }) }}
          </span>
          <!-- 分页器：翻页只走箭头，选完不自动翻；单页为禁用态 -->
          <span class="shrink-0 flex items-center gap-1 text-xs text-gray-400">
            <button class="ask-page-btn" :disabled="pageIdx === 0" @click="prevPage">
              
                <ChevronLeft20Regular class="w-3 h-3"  />
              
            </button>
            <span class="tabular-nums">{{ pageIdx + 1 }}/{{ total }}</span>
            <button class="ask-page-btn" :disabled="isLast" @click="nextPage">
              
                <ChevronRight20Regular class="w-3 h-3"  />
              
            </button>
          </span>
        </div>

        <!-- 当前问题 -->
        <div v-if="question" class="mt-2 flex min-h-0 flex-1 flex-col">
          <div class="shrink-0 text-sm text-(--gd-color-text)">{{ question.question }}</div>
          <!-- 计划审批（submit_plan）的 detail 是计划全文，刻意不在弹窗内渲染：
               计划本体在流内计划卡（随消息滚动），完整文档从那里打开工作区计划面板；
               此处仅按 isPlanApproval 门控，避免全文落进下方纯文本分支铺开 -->
          <div v-if="question.detail && !isPlanApproval"
            class="ask-detail mt-1 text-xs text-gray-500 dark:text-gray-400 whitespace-pre-wrap break-all">
            {{ question.detail }}
          </div>

          <!-- 选项 + 常驻自定义输入行：单击/上下键 = 移动选取（移动即选），
               双击/回车/「提交」= 提交；键盘处理挂在整卡上（见 onOptionsKeydown） -->
          <div ref="optionsEl" class="mt-2 shrink-0 flex flex-col gap-1.5">
            <button v-for="(opt, i) in question.options" :key="opt.label"
              class="ask-option"
              :class="{ 'ask-option-active': isSelected(opt.label) }"
              :data-ask-option="i"
              @click="selectOption(opt.label)"
              @dblclick="submitOption(opt.label)">
              <span class="font-mono text-xs opacity-60">{{ i + 1 }}.</span>
              <span class="flex-1 text-left text-sm">{{ opt.label }}</span>
              <span v-if="opt.description" class="text-xs opacity-60">{{ opt.description }}</span>
            </button>

            <!-- 自定义回复：常驻输入行，直接输入即作答（单选与选项互斥，多选为附加）。
                 sudo 密码卡用 password 掩码输入；密码不 trim（可能含首尾空格）。 -->
            <div class="ask-option ask-option-input" :class="{ 'ask-option-active': currentCustom }"
              @click="focusCustomInput">
              <span class="font-mono text-xs opacity-60">{{ question.options.length + 1 }}.</span>
              <input ref="customInputEl" v-model="customText" class="ask-custom-input"
                :type="question.inputType === 'password' ? 'password' : 'text'"
                :autocomplete="question.inputType === 'password' ? 'new-password' : 'off'"
                autocapitalize="off" spellcheck="false"
                :placeholder="question.inputPlaceholder || t('chat.ask.customReply')"
                @input="handleCustomInput" />
            </div>
            <!-- 「本轮内不再询问」：仅 sudo 密码卡提供；密码仍只在内存 -->
            <label v-if="question.rememberLabel"
              class="mt-0.5 flex items-center gap-2 text-xs opacity-70 cursor-pointer select-none">
              <input type="checkbox" v-model="rememberForCurrent" class="h-3.5 w-3.5" />
              <span>{{ question.rememberLabel }}</span>
            </label>
          </div>

          <!-- 页脚：键盘提示 + 忽略/主操作（常驻显示；未作答时主按钮禁用，翻页仍走右上箭头） -->
          <div class="mt-2 shrink-0 flex flex-wrap items-center justify-between gap-2">
            <span class="ask-hint">{{ t('chat.ask.keyboardHint') }}</span>
            <div class="flex items-center gap-2">
              <GdButton size="small" :disabled="busy" v-tooltip="t('chat.ask.ignoreTip')" @click="ignoreAsk">
                {{ t('chat.ask.ignore') }}
              </GdButton>
              <GdButton type="primary" size="small" :loading="busy" :disabled="busy || !hasAnswer"
                @click="primaryAction">
                {{ isLast ? t('chat.ask.submit') : t('chat.ask.next') }}
              </GdButton>
            </div>
          </div>
        </div>
      </div>
    </Transition>
  </div>
</template>

<script setup lang="ts">
import { getErrorMessage } from '@/utils/errorMessage'
import { computed, nextTick, ref, watch } from "vue";

import { ChevronLeft20Regular, ChevronRight20Regular } from "@vicons/fluent";
import { useI18n } from "vue-i18n";
import { apiService } from "@/services/ApiService";
import { useSessionStore } from "@/stores/session";
import { toast } from '@/components/ui/toastService';
import GdButton from '@/components/ui/GdButton.vue';

const props = defineProps<{
  sessionId?: string;
}>();

const emit = defineEmits<{
  /** 忽略：不回答，交由宿主停止当前轮（后端仅有"用户停止"能终结一次待答） */
  ignore: [];
}>();

const sessionStore = useSessionStore();
;
const { t } = useI18n();

// ── 会话级统一交互卡（ask_requested 标记；ask_resolved / turn_end 清除）──

/**
 * 待答队列：一个助手消息里的多个工具调用是**并发**执行的，可能同时产生多个审批/询问。
 * 一次只显示队首（最早到达），其余用「还有 N 个待处理」提示；答完一张，下一张自动成为队首
 * （requestId 变化会触发下面的 watch 重置分页/答案并自动聚焦，无需额外逻辑）。
 */
const askQueue = computed(() => sessionStore.sessionPendingAskQueue(props.sessionId || ""));
const askCtx = computed(() => askQueue.value[0]);
const waitingCount = computed(() => Math.max(0, askQueue.value.length - 1));

/** 当前问题页（多问题分页：箭头/「下一步」翻页；单击选项不再自动翻页） */
const pageIdx = ref(0);
const busy = ref(false);
/** 各题答案（按问题 id 收集；selected 为选项 label，custom 为自定义回复，remember 仅 sudo 密码卡） */
const answers = ref<Record<string, { selected: string[]; custom?: string; remember?: boolean }>>({});
/** 自定义输入行内容（常驻输入框；翻页时载入该题已填文本） */
const customText = ref("");
const optionsEl = ref<HTMLElement | null>(null);
const customInputEl = ref<HTMLInputElement | null>(null);

// 新请求到达（requestId 变化）→ 重置分页与答案，并把焦点交给卡片：
// 键处理挂在整卡上（@keydown），焦点若留在 body，Tab/上下键看着"没反应"；
// 焦点本身不绘制（见样式区注释），自动聚焦首选项不会让它像"已选中"。
watch(
  () => askCtx.value?.requestId,
  () => {
    pageIdx.value = 0;
    answers.value = {};
    customText.value = "";
    if (askCtx.value) autoFocusCard();
  },
  { immediate: true },
);

const question = computed(() => askCtx.value?.questions[pageIdx.value]);
const total = computed(() => askCtx.value?.questions.length ?? 0);
const isLast = computed(() => pageIdx.value >= total.value - 1);

// 翻页 → 输入行载入该题的自定义回复（每题的草稿互不串扰）
watch(pageIdx, () => {
  customText.value = answers.value[question.value?.id ?? ""]?.custom ?? "";
});

const kindTitle = computed(() => {
  if (askCtx.value?.kind === "approval") return t("chat.ask.approval");
  return t("chat.ask.input");
});
const kindBadgeClass = computed(() =>
  askCtx.value?.kind === "ask"
    ? "bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300"
    : "bg-orange-100 text-orange-700 dark:bg-orange-900/40 dark:text-orange-300",
);

/** 计划审批：其 detail 是计划全文，弹窗内不渲染（见模板注释）。
 *  新后端带显式 cardKind；旧帧（升级瞬间的在途流）回退到 toolName。 */
const isPlanApproval = computed(() => {
  const ask = askCtx.value
  if (!ask) return false
  return ask.cardKind
    ? ask.cardKind === 'plan-approval'
    : ask.kind === 'approval' && ask.toolName === 'ExitPlanMode'
});

function isSelected(label: string): boolean {
  return answers.value[question.value?.id ?? ""]?.selected.includes(label) ?? false;
}
const currentCustom = computed(
  () => answers.value[question.value?.id ?? ""]?.custom !== undefined,
);
/** 「本轮内后续 sudo 不再询问」（仅 sudo 密码卡）：独立于选项，随答案一起提交 */
const rememberForCurrent = computed({
  get: () => answers.value[question.value?.id ?? ""]?.remember === true,
  set: (value: boolean) => {
    const q = question.value;
    if (!q) return;
    answers.value[q.id] = { ...(answers.value[q.id] || { selected: [] }), remember: value };
  },
});
/** 当前题是否已作答（选中了选项，或填了自定义回复）。
 *  未作答时主按钮禁用：与回车提交（submitCurrent）同一条件，避免"回车空转、按钮却能点"的错位 */
const hasAnswer = computed(() => {
  const a = answers.value[question.value?.id ?? ""];
  return !!a && (a.selected.length > 0 || !!a.custom);
});

/** 单击选项：只选中（单选点选即选中该项并清空自定义；多选切换勾选），不提交不翻页 */
function selectOption(label: string) {
  const q = question.value;
  if (!q || busy.value) return;
  const prev = answers.value[q.id] || { selected: [] };
  if (q.multiSelect) {
    const selected = prev.selected.includes(label)
      ? prev.selected.filter((l) => l !== label)
      : [...prev.selected, label];
    answers.value[q.id] = { ...prev, selected };
  } else {
    // 保留 remember（sudo 密码卡的「本轮内」勾选不受选项切换影响）
    answers.value[q.id] = { ...prev, selected: [label], custom: undefined };
    customText.value = "";
  }
}

/** 双击选项：选中该项并直接提交（对齐"单击选中、双击提交"，避免误触直接提交） */
function submitOption(label: string) {
  const q = question.value;
  if (!q || busy.value) return;
  const prev = answers.value[q.id] || { selected: [] };
  if (q.multiSelect) {
    // 双击的两次 click 已把勾选切换回原状：这里显式确保该项被选中
    answers.value[q.id] = {
      ...prev,
      selected: prev.selected.includes(label) ? prev.selected : [...prev.selected, label],
    };
  } else {
    answers.value[q.id] = { ...prev, selected: [label], custom: undefined };
    customText.value = "";
  }
  void submit();
}

/** 自定义输入行：直接输入即作答（单选与选项互斥；多选为附加）；清空则撤销自定义。
 *  password（sudo 密码）保持原样：不 trim，避免破坏首尾空格。 */
function handleCustomInput() {
  const q = question.value;
  if (!q) return;
  const prev = answers.value[q.id] || { selected: [] };
  const raw = customText.value;
  const text = q.inputType === "password" ? raw : raw.trim();
  answers.value[q.id] = {
    ...prev,
    selected: q.multiSelect ? prev.selected : [],
    custom: text.length > 0 ? text : undefined,
  };
}

function focusCustomInput() {
  customInputEl.value?.focus();
}

/** 卡片接管键盘焦点：只在"焦点无主"（body/已失效）或仍停在即将隐藏的输入区时抢占，
 *  避免把用户在别处（如侧栏输入框）的焦点抢走 */
function autoFocusCard() {
  const el = document.activeElement as HTMLElement | null;
  const shouldTake =
    !el || el === document.body || !el.isConnected || !!el.closest(".chat-input-area");
  if (shouldTake) focusFirstOption();
}

/** 焦点落到第一个选项（卡片出现/翻页后），上下键与 Tab 立即可用。
 *  密码卡直接把焦点放进密码框（主操作就是输入密码，不是先选「拒绝」）。 */
function focusFirstOption() {
  void nextTick(() => {
    if (question.value?.inputType === "password") {
      customInputEl.value?.focus();
      return;
    }
    optionsEl.value?.querySelector<HTMLElement>("[data-ask-option]")?.focus();
  });
}

/** 卡片键盘交互（移动"选取"而非"移动焦点"）：
 *  - 上下键 = 移动"选取框"，单选移动即选（移到输入行只落焦点）；
 *  - 回车 = 提交（当前题有选取或自定义输入才提交，都没有时空转，防误触）；
 *  - Tab / 空格 = 按钮原生行为（Tab 移焦点、空格=点击=选取）；
 *  - 「忽略」「提交」按钮自身的回车交给原生激活，不重复触发。 */
function onOptionsKeydown(e: KeyboardEvent) {
  const target = e.target as HTMLElement | null;
  if (!target) return;

  if (e.key === "Enter") {
    // 输入法组合中的回车不当作提交
    if (e.isComposing || e.keyCode === 229) return;
    // 焦点在按钮上时 Enter 是按钮点击，不触发卡片级提交
    if (target.closest("button") || target.closest(".ask-page-btn")) return;
    e.preventDefault();
    submitCurrent();
    return;
  }

  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  const focusables = [
    ...Array.from(optionsEl.value?.querySelectorAll<HTMLElement>("[data-ask-option]") ?? []),
    ...Array.from(optionsEl.value?.querySelectorAll<HTMLElement>(".ask-custom-input") ?? []),
  ];
  if (focusables.length === 0) return;
  e.preventDefault();
  const delta = e.key === "ArrowDown" ? 1 : -1;
  const idx = focusables.indexOf(target);
  const next =
    idx === -1
      ? delta === 1
        ? 0
        : focusables.length - 1
      : Math.min(focusables.length - 1, Math.max(0, idx + delta));
  const el = focusables[next];
  el?.focus();
  // 单选：移动到选项行即选中该行（多选只移动光标，空格再勾选）
  const optIdx = el?.getAttribute("data-ask-option");
  const q = question.value;
  if (optIdx != null && q && !q.multiSelect) {
    const opt = q.options[Number(optIdx)];
    if (opt) selectOption(opt.label);
  }
}

/** 回车提交：当前题已作答才走主操作（末页提交/中间页下一步），否则空转（与主按钮禁用同条件） */
function submitCurrent() {
  if (busy.value || !hasAnswer.value) return;
  primaryAction();
}

function prevPage() {
  if (pageIdx.value > 0) {
    pageIdx.value -= 1;
    focusFirstOption();
  }
}
function nextPage() {
  if (pageIdx.value < total.value - 1) {
    pageIdx.value += 1;
    focusFirstOption();
  }
}
/** 主按钮：末页提交，未到末页先翻页（多问题时） */
function primaryAction() {
  if (isLast.value) void submit();
  else nextPage();
}
/** 忽略：不回答、停止当前轮（宿主接 abort；卡片由 ask_resolved 帧清除） */
function ignoreAsk() {
  if (!busy.value) emit("ignore");
}

async function submit() {
  if (!askCtx.value || !props.sessionId || busy.value) return;
  busy.value = true;
  try {
    const requestId = askCtx.value.requestId;
    if (!requestId) {
      toast.error(t("chat.ask.staleCredential"));
      return;
    }
    // 按问题单顺序整理答案批：未作答的题以空答案占位（保持逐 id 对应）
    const payload = askCtx.value.questions.map((q) => {
      const a = answers.value[q.id];
      return {
        id: q.id,
        selected: a?.selected ?? [],
        ...(a?.custom ? { custom: a.custom } : {}),
        ...(a?.remember ? { remember: true } : {}),
      };
    });
    await apiService.respond(props.sessionId, requestId, payload);
    // 卡片由 ask_resolved 帧（projector）清除；多窗口同步收卡。
    // 立刻清空本地状态：sudo 密码不在组件里多留一秒
    answers.value = {};
    customText.value = "";
  } catch (e) {
    toast.error(getErrorMessage(e) || t("chat.ask.submitFailed"));
  } finally {
    busy.value = false;
  }
}
</script>

<style scoped>
.ask-option {
  display: flex;
  align-items: baseline;
  gap: 0.5rem;
  width: 100%;
  padding: 0.375rem 0.625rem;
  border-radius: 0.375rem;
  border: 1px solid var(--gd-color-surface-border, rgba(0, 0, 0, 0.08));
  background: transparent;
  color: inherit;
  text-align: left;
  transition: background 0.15s ease, border-color 0.15s ease;
}
.ask-option:hover {
  background: rgba(0, 0, 0, 0.04);
}
.dark .ask-option:hover {
  background: rgba(255, 255, 255, 0.06);
}
.ask-option-active {
  border-color: var(--gd-color-field-option-border-selected, var(--gd-color-primary));
  background: var(--gd-color-field-option-bg-selected, var(--gd-color-primary-100));
  color: var(--gd-color-field-option-text-selected, var(--gd-color-text));
}
.ask-option-active .ask-custom-input::placeholder {
  color: color-mix(in srgb, currentColor 68%, transparent);
}

/* 焦点不描边（2026-10-08 用户报障：卡片出现即自动聚焦首个选项，焦点描边与"已选中"同色，
   无默认选择时也像已选）——主色边框只表示选中（.ask-option-active），焦点一律不绘制。
   键盘可见性不因此丢失：单选上下键移动即选、选中态自带反馈，输入行有光标。
   全局 `* { outline: none !important }` 已禁原生焦点环，此处刻意不再自绘。 */
.ask-page-btn:focus,
.ask-card :deep(button:focus) {
  box-shadow: 0 0 0 1px var(--gd-color-primary);
}

/* 自定义输入行：与选项行同构，输入框常驻、可直接输入 */
.ask-option-input {
  align-items: center;
  cursor: text;
}
.ask-custom-input {
  flex: 1;
  min-width: 0;
  padding: 0;
  border: none;
  outline: none;
  background: transparent;
  font: inherit;
  color: inherit;
}
.ask-custom-input::placeholder {
  color: var(--gd-color-text-gray, #9ca3af);
}

/* 翻页箭头（问题 >1 页可点，单页为禁用态） */
.ask-page-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: none;
  border-radius: 4px;
  background: none;
  color: inherit;
  cursor: pointer;
}
.ask-page-btn:disabled {
  opacity: 0.35;
  cursor: default;
}

/* 页脚键盘提示（上下键移动选取、回车提交；Tab 仍在但不写进提示——它只移焦点，与上下键语义不同） */
.ask-hint {
  font-size: 0.6875rem;
  /* 整数行高：11px 继承 1.5 会得到 16.5px 半像素行盒 */
  line-height: 16px;
  color: var(--gd-color-text-gray, #9ca3af);
}

.card-slide-enter-active,
.card-slide-leave-active {
  transition: all 0.2s ease;
}
.card-slide-enter-from,
.card-slide-leave-to {
  opacity: 0;
  transform: translateY(6px);
}

/* 卡片离场退流（2026-10-09 用户报障："提交后输入框与审批卡同时出现、页面跳动"）。
   成因是互换的两侧只有卡片这侧有动画：卡片被清 → 输入区 v-show 瞬时 display:block 回来，
   而卡片还要留在流内淡出 200ms。这 200ms 里"卡片高度 + 输入区高度"一起计入 scrollHeight，
   输入区又是 sticky bottom-0 → 内容变高就把上方消息顶跳，同时看到两者同屏
   （实测：输入区高度 240 → 368 → 136，顶边 476 → 348 → 580）。
   处理方式对齐 .composer-status-row 的浮层思路：离场期间退出文档流，卡片高度不再参与布局。

   锚点 bottom:0，包含块取输入区内的 .chat-column（ChatPanel 里已 relative），理由两条：
   1. 它的底边就是输入区内容底边，而卡片在流内时是它的最后一个在流子元素（卡片待答期间
      输入框与工作目录条都被 hasPendingAsk 隐藏）——于是 bottom:0 复现的正是卡片的原位置；
   2. 刻意不给本组件根节点 .session-cards 加 position:relative：那样包含块会塌成 0 高度并
      整体下移一个卡片高度，卡片跟着上跳 128px（实测过）。
   因此卡片是原地交叉淡出：z-index 盖过同级的输入框（z-auto）。正常态本就是"卡片覆盖输入框"，
   淡出期间同样覆盖才连续；否则卡片会被输入框切掉一半、只剩顶部一条在闪。
   z-index 留在 .chat-column（z-index:1）这个层叠上下文内，不会抬到右侧 aside（20）之上。 */
.card-slide-leave-active {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 2;
}

/* 卡片限高：外壳固定（头部/问题/选项/页脚常驻），只有详情区内部滚动——
   2026-12-24 用户反馈：整卡滚动会把选项与「忽略/提交」顶出可视区（长命令审批卡尤甚）。
   弹性收缩优先压详情区（min-height 兜底 2.5rem），极端小窗口仍放不下才退回整卡滚动。 */
.ask-card {
  display: flex;
  flex-direction: column;
  max-height: min(70dvh, 40rem);
  overflow-y: auto;
}

/* 详情区（命令原文 / 补充理由）：限高 + 内部滚动，不再靠整卡滚动。
   overscroll-behavior: contain 防止滚到头把滚动传给消息区；
   极浅底 + 圆角让可滚动边界可见。不给 tabindex：上下键已被整卡选取逻辑占用。 */
.ask-detail {
  flex: 1 1 auto;
  min-height: 2.5rem;
  max-height: min(30vh, 12rem);
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 0.25rem 0.5rem;
  border-radius: 0.375rem;
  background: var(--gd-color-surface-subtle);
}
</style>
