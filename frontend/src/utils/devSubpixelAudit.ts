/**
 * 亚像素自检（仅开发环境）
 *
 * 用途：布局稳定后扫描 DOM，报告哪些元素的几何量（left/top/width/height）带小数。
 * 小数几何是"文字发虚 / 图标跳一个设备像素"的根因，肉眼在 100% 缩放下经常看不出来
 * （尤其在 125% / 150% 系统缩放会放大成 1px 抖动与模糊），所以用一次性扫描代替肉眼排查。
 *
 * 用法：dev 启动后，控制台执行 `__subpixelAudit()`（或 `__subpixelAudit({ all: true })`）。
 * 扫描会跳过动画中/带 transform 的元素（它们的中间态本来就是小数，不算问题），
 * 以及 display:none / visibility:hidden / 零尺寸的元素。
 *
 * 注意：getBoundingClientRect 的返回值本身有浮点噪声（例如 743.9999999999999），
 * 判定阈值取 1e-3，避免把整数误报成小数。
 */

/** 允许的浮点噪声 */
const EPS = 1e-3;

export interface SubpixelOffender {
  /** 最近的 Vue 组件名（dev 构建下从 __vueParentComponent 取） */
  component: string;
  /** 元素标签 + class，便于定位 */
  where: string;
  /** 带小数的量及其小数部分（如 top: 0.5） */
  fracs: string[];
  rect: { left: number; top: number; width: number; height: number };
}

export interface SubpixelAuditOptions {
  /** 扫描根，默认 #app */
  root?: HTMLElement | null;
  /** 是否连动画中/带 transform 的元素一起报告（默认 false） */
  all?: boolean;
  /** 报告上限（默认 60），超出只统计不逐个打印 */
  limit?: number;
}

function componentNameOf(el: Element): string {
  let node: Element | null = el;
  while (node) {
    const inst = (node as unknown as { __vueParentComponent?: { type?: Record<string, unknown> } })
      .__vueParentComponent;
    const type = inst?.type;
    const name = (type?.__name ?? type?.name) as string | undefined;
    if (name) return name;
    node = node.parentElement;
  }
  return "(未知组件)";
}

/** 矩阵的 2D 线性部分是否为恒等（即"只平移不缩放/旋转/斜切"） */
function isTranslationOnly(transform: string): boolean {
  if (transform === "none") return true;
  const nums = transform.match(/-?[\d.]+(?:e[-+]?\d+)?/g);
  if (!nums) return false;
  const v = nums.map(Number);
  if (transform.startsWith("matrix(")) {
    const [a, b, c, d] = v;
    return a === 1 && b === 0 && c === 0 && d === 1;
  }
  if (transform.startsWith("matrix3d(")) {
    const [a, b, c, d] = v;
    return a === 1 && b === 0 && c === 0 && d === 1;
  }
  return false;
}

/** 纯合成层提升（translateZ(0)）算成恒等矩阵，不代表几何位移 */
const IDENTITY_TRANSFORMS = new Set([
  "matrix(1, 0, 0, 1, 0, 0)",
  "matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1)",
]);

/** 单次扫描内的"是否在动"缓存：祖先链逐层回查会退化成 O(n·depth)，对话流有上万节点 */
type MovingCache = WeakMap<Element, boolean>;

/**
 * 元素自身或祖先在动（跑动画/过渡）或带缩放/旋转类 transform → 中间态小数不算问题。
 * 三个实测踩过的点：
 * - 只豁免纯平移：对话滚动容器挂着 translateZ(0)（计算值 matrix(1,0,0,1,0,0)，不是 matrix3d），
 *   若按"有 transform 就跳过"会整片跳过对话流；
 * - 平移（如确定性吸附写的 translateX(0.5px)）不能跳过整棵子树：子元素量到的
 *   rect 已含该平移，其小数是"吸附后仍存在"的真实小数，必须报；
 * - 必须缓存：上万节点逐个回查祖先链会慢到让扫描超时。
 */
function isMoving(el: Element, root: HTMLElement | null, cache: MovingCache): boolean {
  const cached = cache.get(el);
  if (cached !== undefined) return cached;

  const self =
    (typeof (el as HTMLElement).getAnimations === "function"
      && (el as HTMLElement).getAnimations({ subtree: false }).length > 0)
    || (() => {
      const transform = getComputedStyle(el).transform;
      return !IDENTITY_TRANSFORMS.has(transform) && !isTranslationOnly(transform);
    })();

  const parent = el.parentElement;
  const result = self || (parent && parent !== root && parent !== document.body
    ? isMoving(parent, root, cache)
    : false);

  cache.set(el, result);
  return result;
}

/**
 * SVG 子元素（g / path / rect…）的盒是"图形包围盒"，坐标由图标缩放（viewBox → 显示尺寸）
 * 算出来，天生带小数，属正常矢量渲染，不是布局亚像素问题。
 * 只跳过 svg 的后代，svg 根元素本身要留着——它的尺寸就是图标尺寸（奇数图标盒正在此暴露）。
 */
function isSvgInternal(el: Element): boolean {
  return el.tagName.toLowerCase() !== "svg" && el.closest("svg") !== null;
}

function fracOf(value: number): number | null {
  const frac = value - Math.floor(value);
  if (frac < EPS || frac > 1 - EPS) return null;
  return frac;
}

/** 扫描并返回带小数几何的元素清单 */
export function scanSubpixel(opts: SubpixelAuditOptions = {}): SubpixelOffender[] {
  const root = opts.root ?? (document.querySelector("#app") as HTMLElement | null);
  if (!root) {
    console.warn("[subpixel] 找不到扫描根");
    return [];
  }

  const out: SubpixelOffender[] = [];
  const nodes = root.querySelectorAll<HTMLElement>("*");
  const movingCache: MovingCache = new WeakMap();

  for (const el of nodes) {
    if (el.getClientRects().length === 0) continue; // display:none / 无盒
    const style = getComputedStyle(el);
    if (style.visibility === "hidden" || style.display === "contents") continue;
    if (isSvgInternal(el)) continue;
    if (!opts.all && isMoving(el, root, movingCache)) continue;

    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;

    const fracs: string[] = [];
    (["left", "top", "width", "height"] as const).forEach((key) => {
      const frac = fracOf(rect[key]);
      if (frac !== null) fracs.push(`${key}=${rect[key].toFixed(2)}(+${frac.toFixed(2)})`);
    });
    if (fracs.length === 0) continue;

    const classes = typeof el.className === "string" ? el.className.trim().split(/\s+/).slice(0, 3).join(".") : "";
    out.push({
      component: componentNameOf(el),
      where: `${el.tagName.toLowerCase()}${classes ? `.${classes}` : ""}`,
      fracs,
      rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
    });
  }

  return out;
}

/** 按组件分组打印扫描结果 */
export function reportSubpixel(opts: SubpixelAuditOptions = {}): SubpixelOffender[] {
  const limit = opts.limit ?? 60;
  const list = scanSubpixel(opts);
  if (list.length === 0) {
    console.log(
      `%c[subpixel] 未发现小数几何${opts.all ? "" : "（动画中/带 transform 的元素已跳过，加 { all: true } 可一并查看）"}`,
      "color:#10b981",
    );
    return list;
  }

  console.group(
    `%c[subpixel] ${list.length} 处小数几何${list.length > limit ? `（只打印前 ${limit} 条）` : ""}`,
    "color:#f59e0b;font-weight:600",
  );
  console.table(
    list.slice(0, limit).map((item) => ({
      组件: item.component,
      元素: item.where,
      小数: item.fracs.join(" "),
    })),
  );
  const byComponent = new Map<string, number>();
  list.forEach((item) => byComponent.set(item.component, (byComponent.get(item.component) ?? 0) + 1));
  console.log(
    "按组件汇总：",
    Object.fromEntries([...byComponent.entries()].sort((a, b) => b[1] - a[1])),
  );
  console.groupEnd();
  return list;
}

/**
 * 滚动残差：滚到极限时「内容底边」与「滚动容器底」的差距（px）。
 *
 * 为什么单独查这一项（scanSubpixel 查不出它）：
 * - 小数几何只在"落点"上暴露，而**滚动容器的 scrollable overflow 会再取整一次**：
 *   内容盒高 1714.1px 时，浏览器允许滚到内容底边距容器底 0.3px 的位置；
 * - 于是 sticky 元素有两个几何位置——贴底时落在内容末端的**静态位**，离底后吸附到
 *   **容器底**，两者相差正好等于这个残差；
 * - 残差 0.3 CSS px @125% = 0.375 设备像素，足以让内部图标/文字跨过设备像素边界
 *   整像素重栅格化（实测：贴底 vs 上滚 1px，图标区域 93 像素不同，按 1 设备像素
 *   对齐后完全一致）。这类"贴底/离底跳一下"的 bug，根因就是这个残差 != 0。
 */
export interface ScrollResidueOffender {
  /** 最近的 Vue 组件名 */
  component: string;
  /** 容器标签 + class */
  where: string;
  /** 残差 px（正=内容底边高于容器底，静止时"底部留了一条缝"） */
  residuePx: number;
  /** 内容底边到内容顶边的高度（含子元素自身高度，反映小数累积程度） */
  contentHeight: number;
  clientHeight: number;
}

/**
 * 扫描所有可滚动容器的滚动残差（仅开发环境，手动触发）。
 *
 * 实现说明：残差只能靠"滚到极限再读"拿到（`scrollHeight` 是取整后的整数，算不出来），
 * 因此本函数会临时写 `scrollTop` 再还原。写入与还原子同一宏任务内完成，浏览器的
 * scroll 事件异步派发、只会看到还原后的位置，不会把界面滚走；但仍建议在**静止时**
 * （没有流式输出、没有拖拽）执行，避免和自动贴底抢位置。
 */
export function scanScrollResidue(
  opts: { root?: HTMLElement | null; tolerancePx?: number } = {},
): ScrollResidueOffender[] {
  const root = opts.root ?? (document.querySelector("#app") as HTMLElement | null);
  if (!root) {
    console.warn("[subpixel] 找不到扫描根");
    return [];
  }
  const tolerancePx = opts.tolerancePx ?? EPS;
  const out: ScrollResidueOffender[] = [];

  for (const el of root.querySelectorAll<HTMLElement>("*")) {
    if (el.getClientRects().length === 0) continue;
    const style = getComputedStyle(el);
    const oy = style.overflowY;
    if (oy !== "auto" && oy !== "scroll" && oy !== "overlay") continue;
    if (el.clientHeight === 0 || el.children.length === 0) continue;

    const prev = el.scrollTop;
    let residuePx = 0;
    let contentHeight = 0;
    try {
      el.scrollTop = 1e7;
      if (el.scrollTop <= 0) continue; // 不可滚动：残差恒 0，没意义
      const box = el.getBoundingClientRect();
      const padBottom = Number.parseFloat(style.paddingBottom) || 0;
      let contentTop = Number.POSITIVE_INFINITY;
      let contentBottom = Number.NEGATIVE_INFINITY;
      for (const child of Array.from(el.children)) {
        const rect = child.getBoundingClientRect();
        if (rect.height <= 0) continue;
        contentTop = Math.min(contentTop, rect.top);
        contentBottom = Math.max(contentBottom, rect.bottom);
      }
      if (!Number.isFinite(contentTop)) continue;
      contentHeight = contentBottom - contentTop;
      residuePx = box.bottom - padBottom - contentBottom;
    } finally {
      el.scrollTop = prev;
    }
    if (Math.abs(residuePx) <= tolerancePx) continue;

    const classes = typeof el.className === "string"
      ? el.className.trim().split(/\s+/).slice(0, 3).join(".")
      : "";
    out.push({
      component: componentNameOf(el),
      where: `${el.tagName.toLowerCase()}${classes ? `.${classes}` : ""}`,
      residuePx: Math.round(residuePx * 1000) / 1000,
      contentHeight: Math.round(contentHeight * 1000) / 1000,
      clientHeight: el.clientHeight,
    });
  }
  return out;
}

/** 打印滚动残差扫描结果 */
export function reportScrollResidue(
  opts: { root?: HTMLElement | null; tolerancePx?: number } = {},
): ScrollResidueOffender[] {
  const list = scanScrollResidue(opts);
  if (list.length === 0) {
    console.log("%c[subpixel] 所有滚动容器残差均为 0（内容高度是整数 px）", "color:#10b981");
    return list;
  }
  console.group(
    `%c[subpixel] ${list.length} 个滚动容器带残差（贴底/离底时内部 sticky 元素会整像素跳动）`,
    "color:#f59e0b;font-weight:600",
  );
  console.table(
    list.map((item) => ({
      组件: item.component,
      容器: item.where,
      "残差(px)": item.residuePx,
      "内容高(px)": item.contentHeight,
      "视口高(px)": item.clientHeight,
    })),
  );
  console.log(
    "修法：让内容高度回到整数 px（行高/内边距/边框取整），或用合成层把 sticky 元素位置钉在设备像素网格上。",
  );
  console.groupEnd();
  return list;
}

/** 挂到 window，供控制台按需调用（不自动扫描，避免干扰启动时序） */
export function installSubpixelAudit(): void {
  const global = window as unknown as Record<string, unknown>;
  global.__subpixelAudit = (opts?: SubpixelAuditOptions) => reportSubpixel(opts ?? {});
  global.__subpixelScrollResidue = (opts?: { root?: HTMLElement | null; tolerancePx?: number }) =>
    reportScrollResidue(opts ?? {});
  console.log(
    "%c[subpixel] dev 自检已就绪：__subpixelAudit() 查小数几何，__subpixelScrollResidue() 查滚动残差",
    "color:#8b8d95",
  );
}
