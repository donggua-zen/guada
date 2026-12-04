/**
 * 桌面宠物窗口（替代旧的「托盘悬浮任务状态卡」）。
 *
 * 设计要点：
 * - 透明、无边框、置顶、不占任务栏、**不可聚焦**（focusable:false）——
 *   点宠物不该抢走主窗口的输入焦点；
 * - 整窗默认鼠标穿透（setIgnoreMouseEvents(true, { forward: true })），
 *   由主进程按 40ms 轮询光标位置 + 渲染层上报的命中矩形决定何时放开，
 *   而不是依赖渲染层的 mousemove：窗口一旦穿透，渲染层就收不到 mousemove，
 *   靠事件驱动会陷入「穿透后再也回不来」的死循环；
 * - 拖动不用 `-webkit-app-region: drag`（会吞掉渲染层的鼠标事件、且无法区分点击），
 *   改为渲染层上报 screen 增量 → 主进程 setPosition；
 * - 拖动期间暂停命中判定：窗口在光标下移动，若恰好一瞬间判到窗外就会穿透，
 *   渲染层随即丢失 mousemove，拖动中途卡死；
 * - 位置持久化到 userData/pet-window.json，多屏/拔屏后夹回最近的显示器可视区。
 *
 * 本模块只负责窗口生命周期与穿透，业务状态（运行中/未读/标题）由 main.ts 转发。
 */
import { BrowserWindow, screen, type Display } from "electron";
import { pathToFileURL } from "url";
import * as fs from "fs";
import * as path from "path";
import log from "electron-log";
import { applyNoActivate } from "./pet-win32-style";

/**
 * 窗口逻辑尺寸（DIP）。
 * 宽度取 360 而不是「气泡宽 250」：宠物贴边时窗口会有一截在屏幕外，
 * 气泡要往左让，必须留出这段余量，否则贴边后气泡会被压到读不清。
 * 高度 = 宠物 216 + 气泡（多会话列表最高 ~120）+ 余量。
 *
 * 这两个是**基准形象（210px 高）**下的尺寸；用户改大小时走 computePetWindowSize。
 */
export const PET_WINDOW_WIDTH = 360;
export const PET_WINDOW_HEIGHT = 380;

/** 宠物基准显示高度（CSS px） */
export const PET_BASE_PX = 210;
/**
 * macOS 桌宠显示后归还焦点的延迟（ms）。
 *
 * showInactive() 导致的失活是异步生效的：同一 tick 内 focus() 会被随后的失活
 * 覆盖（实测 delay=0 无效、100ms 稳定生效）。
 */
const FOCUS_RESTORE_DELAY_MS = 120;
/** 缩放范围：60% ~ 200%。下限保证还看得清，上限避免占满半个屏幕 */
export const PET_MIN_SCALE = 0.6;
export const PET_MAX_SCALE = 2;

/** 比例夹取（NaN/越界都收回合法区间） */
export function clampPetScale(scale: number | undefined | null): number {
  if (typeof scale !== "number" || !Number.isFinite(scale)) return 1;
  return Math.min(PET_MAX_SCALE, Math.max(PET_MIN_SCALE, scale));
}

/**
 * 由宠物显示高度推导窗口尺寸。
 *
 * 为什么不整体缩放窗口：气泡里有文字，跟着缩会糊/不可读。
 * 所以只把「宠物那一块」加高加宽，气泡区域保持固定。
 */
export function computePetWindowSize(petPx: number): { width: number; height: number } {
  const safe = Number.isFinite(petPx) && petPx > 0 ? petPx : PET_BASE_PX;
  return {
    // 横向：至少容纳 250 宽的气泡；宠物变大时窗口跟着变宽（贴边让路仍有余量）
    width: Math.max(PET_WINDOW_WIDTH, Math.round(safe + 150)),
    // 纵向：宠物 + stage padding + 气泡区（约 160）
    height: Math.round(safe + 170),
  };
}
/** 命中判定轮询间隔：40ms ≈ 25Hz，肉眼无延迟且开销可忽略 */
export const PET_HIT_POLL_MS = 40;

/** 窗口内坐标矩形（CSS px，与 DIP 同尺度：zoomFactor 恒为 1） */
export interface PetRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * 渲染层上报的可交互几何（窗口内坐标）。
 * image 是「当前动画的紧包围盒」而非整张画布：立绘四周大片透明，
 * 用画布矩形会挡住桌面点击；气泡可为空 = 当前收起。
 */
export interface PetHitGeometry {
  image: PetRect;
  bubble: PetRect | null;
}

/** 屏幕坐标点 / 窗口矩形（均为 DIP） */
export interface PetPoint {
  x: number;
  y: number;
}

export interface PetWindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PetWorkArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 默认形象 id（唯一内置形象；用户未选择时用它） */
export const PET_AVATAR_DEFAULT = "silver-haired";

/** 形象目录名白名单：只允许简单标识符，杜绝 ../ 之类的路径穿越 */
export function isValidAvatarId(id: string): boolean {
  return /^[a-zA-Z0-9_-]{1,64}$/.test(id);
}

/**
 * 形象根目录（内含多个 <id>/ 子目录，每个是一套形象）。
 * - dev：electron/dist/pet-window.js → 向上两级 = 项目根 → build-resources/pets
 * - 生产：resources/build-resources/pets（electron-builder 整包拷 build-resources）
 */
export function resolvePetsRootDir(
  isDev: boolean,
  moduleDir: string,
  resourcesPath: string,
): string {
  return isDev
    ? path.join(moduleDir, "..", "..", "build-resources", "pets")
    : path.join(resourcesPath, "build-resources", "pets");
}

/**
 * 桌宠页面（渲染层）路径。
 *
 * 页面是**所有形象共用**的一份：素材目录只该放素材——Codex 宠物目录里本来就只有
 * pet.json + spritesheet.webp，没有页面。资源路径靠主进程下发的 baseUrl 解析，
 * 所以页面放在哪里都能读到对应素材。
 *
 * 保留了「形象目录自带 pet.html 就优先用它」的兼容：老版本领养的形象目录里都有一份，
 * 也方便将来给某个形象做定制页面。
 */
export function resolvePetUiHtmlPath(
  isDev: boolean,
  moduleDir: string,
  resourcesPath: string,
): string {
  return isDev
    ? path.join(moduleDir, "..", "..", "build-resources", "pet-ui", "pet.html")
    : path.join(resourcesPath, "build-resources", "pet-ui", "pet.html");
}

/** 一个素材根：用户导入的目录优先于内置目录 */
export interface PetRoot {
  dir: string;
  /**
   * 来源：
   * - user     我们自己导入的（`<userData>/pets`，可写）
   * - petdex   用户在外面用 `npx petdex install` 装的（`~/.petdex/pets`，只读扫描）
   * - codex    Codex 桌面端自己的宠物目录（`~/.codex/pets`，只读扫描）
   * - bundled  随安装包内置
   */
  source: "user" | "petdex" | "codex" | "bundled";
}

/** 形象素材格式：frames=我们的逐帧格式；atlas=Codex 图集 */
export type PetAvatarFormat = "frames" | "atlas";

/**
 * 在多个根里按顺序找形象目录（用户目录在前，先命中者胜出）。
 *
 * 只认「有 pet.json 或 manifest.json 的目录」，空目录/坏目录跳过——
 * 设置页和主进程都不该因为一个坏文件夹崩掉。
 */
export function findPetAvatarDir(
  roots: readonly PetRoot[],
  avatarId: string,
): string | null {
  if (!isValidAvatarId(avatarId)) return null;
  for (const root of roots) {
    const dir = path.join(root.dir, avatarId);
    if (
      fs.existsSync(path.join(dir, "pet.json")) ||
      fs.existsSync(path.join(dir, "manifest.json"))
    ) {
      return dir;
    }
  }
  return null;
}

/** 兜底：第一个可用形象 id（找不到返回 null） */
export function firstPetAvatarId(roots: readonly PetRoot[]): string | null {
  const list = listPetAvatars(roots);
  return list.length > 0 ? list[0].id : null;
}

/** 设置页形象选择器需要的条目 */
export interface PetAvatarInfo {
  id: string;
  name: string;
  description?: string;
  format: PetAvatarFormat;
  /** 来自哪一类根（设置页用它区分「内置」「我导入的」「Petdex/Codex 里的」） */
  source: PetRoot["source"];
  /** 预览图 data URL：frames 素材直接给 avatar.webp */
  previewDataUrl: string | null;
  /**
   * atlas 素材的图集（WebP data URL）。
   * 主进程解不了 WebP（nativeImage 不支持），只能把整张图交给渲染层用 canvas 裁一格；
   * 超过 3MB 的图集不传，退回占位卡（避免几 MB 的 IPC 载荷）。
   */
  sheetDataUrl?: string | null;
  /** sheetDataUrl 存在时，要裁的格子（像素） */
  previewCell?: { x: number; y: number; w: number; h: number };
}

/** 图集预览：超过这个尺寸就不传整图（base64 会膨胀 1.33 倍） */
const PREVIEW_SHEET_MAX_BYTES = 3 * 1024 * 1024;

/**
 * 生成预览数据。
 * - frames：目录里的 avatar.webp
 * - atlas：整张图集（渲染层裁第一格）
 */
function buildPreview(dir: string, format: PetAvatarFormat): Pick<
  PetAvatarInfo,
  "previewDataUrl" | "sheetDataUrl" | "previewCell"
> {
  try {
    if (format === "frames") {
      const avatarPath = path.join(dir, "avatar.webp");
      if (!fs.existsSync(avatarPath)) return { previewDataUrl: null };
      return {
        previewDataUrl: `data:image/webp;base64,${fs.readFileSync(avatarPath).toString("base64")}`,
      };
    }

    const config = JSON.parse(fs.readFileSync(path.join(dir, "pet.json"), "utf8")) as {
      spritesheetPath?: unknown;
    };
    const sheetName =
      typeof config.spritesheetPath === "string" && config.spritesheetPath.trim()
        ? config.spritesheetPath.trim()
        : "spritesheet.webp";
    const sheetPath = path.join(dir, sheetName);
    if (!fs.existsSync(sheetPath)) return { previewDataUrl: null };
    if (fs.statSync(sheetPath).size > PREVIEW_SHEET_MAX_BYTES) {
      return { previewDataUrl: null };
    }
    return {
      previewDataUrl: null,
      sheetDataUrl: `data:image/webp;base64,${fs.readFileSync(sheetPath).toString("base64")}`,
      previewCell: { x: 0, y: 0, w: ATLAS_CELL_W, h: ATLAS_CELL_H },
    };
  } catch (error) {
    log.warn(`[pet] 预览图生成失败 ${dir}:`, error);
    return { previewDataUrl: null };
  }
}

/** Codex 图集单格尺寸（预览裁切与渲染共用；完整契约见 docs/pet-format-codex.md） */
export const ATLAS_CELL_W = 192;
export const ATLAS_CELL_H = 208;

/**
 * 扫描所有素材根，供设置页展示可选形象。
 * 同一 id 出现在多个根时以**靠前的根**为准（用户目录覆盖内置目录）。
 */
export function listPetAvatars(roots: readonly PetRoot[]): PetAvatarInfo[] {
  const seen = new Set<string>();
  const list: PetAvatarInfo[] = [];

  for (const root of roots) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(root.dir, { withFileTypes: true });
    } catch {
      // 目录还不存在（首次启动的用户目录）不是错误
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory() || !isValidAvatarId(entry.name)) continue;
      if (seen.has(entry.name)) continue;

      const dir = path.join(root.dir, entry.name);
      const atlasConfigPath = path.join(dir, "pet.json");
      const framesConfigPath = path.join(dir, "manifest.json");
      const isAtlas = fs.existsSync(atlasConfigPath);
      if (!isAtlas && !fs.existsSync(framesConfigPath)) continue;

      const format: PetAvatarFormat = isAtlas ? "atlas" : "frames";
      const configPath = isAtlas ? atlasConfigPath : framesConfigPath;

      let name = entry.name;
      let description: string | undefined;
      try {
        const config = JSON.parse(fs.readFileSync(configPath, "utf8")) as {
          name?: unknown;
          displayName?: unknown;
          description?: unknown;
        };
        const label = isAtlas ? config.displayName : config.name;
        if (typeof label === "string" && label.trim()) name = label.trim();
        if (typeof config.description === "string" && config.description.trim()) {
          description = config.description.trim();
        }
      } catch (error) {
        log.warn(`[pet] 形象 ${entry.name} 的配置解析失败:`, error);
      }

      seen.add(entry.name);
      list.push({
        id: entry.name,
        name,
        description,
        format,
        source: root.source,
        ...buildPreview(dir, format),
      });
    }
  }

  // 默认形象排最前，其余按 id 稳定排序
  list.sort((a, b) => {
    if (a.id === PET_AVATAR_DEFAULT) return -1;
    if (b.id === PET_AVATAR_DEFAULT) return 1;
    return a.id.localeCompare(b.id);
  });
  return list;
}

/** 点是否落在矩形内（半开区间，右/下边界不算命中） */
export function pointInRect(point: PetPoint, rect: PetRect): boolean {
  return (
    point.x >= rect.x &&
    point.x < rect.x + rect.w &&
    point.y >= rect.y &&
    point.y < rect.y + rect.h
  );
}

/**
 * 光标是否可交互（决定放开/恢复穿透）。
 *
 * 判定顺序：气泡矩形 → 宠物紧包围盒 → 其余穿透。
 * image 用的是「当前动画的包围盒」而不是整张画布：立绘四周（以及换动画时
 * 手臂张开多出来的那圈）大片透明，用画布矩形会挡住桌面点击。
 */
export function resolvePetHit(
  cursor: PetPoint,
  bounds: PetWindowBounds,
  geometry: PetHitGeometry | null,
): boolean {
  if (!geometry) return false;
  const local: PetPoint = { x: cursor.x - bounds.x, y: cursor.y - bounds.y };
  if (geometry.bubble && pointInRect(local, geometry.bubble)) return true;
  return pointInRect(local, geometry.image);
}

/**
 * 数值夹取。
 * 区间上下界可能反转（内容比工作区还宽时），此时取下界，保证至少左边/上边可见。
 */
export function clampNumber(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

/**
 * 把宠物窗口位置夹进可视工作区。
 *
 * 只保证「左上角在某个显示器内 + 整窗不越过该显示器右下边界」——
 * 用户把宠物拖到屏幕边缘是合理诉求，不强行居中；
 * 副屏被拔掉后旧坐标会落在虚空，此时回落到主屏默认位置。
 */
export function clampPetPosition(
  position: PetPoint,
  workArea: PetWorkArea,
  size: { width: number; height: number },
): PetPoint {
  const maxX = workArea.x + Math.max(0, workArea.width - size.width);
  const maxY = workArea.y + Math.max(0, workArea.height - size.height);
  return {
    x: Math.min(Math.max(position.x, workArea.x), maxX),
    y: Math.min(Math.max(position.y, workArea.y), maxY),
  };
}

/** 默认落点：右下角，留 24px 边距（任务栏侧不贴边） */
export function defaultPetPosition(
  workArea: PetWorkArea,
  size: { width: number; height: number },
): PetPoint {
  return {
    x: workArea.x + workArea.width - size.width - 24,
    y: workArea.y + workArea.height - size.height - 24,
  };
}

/** 找到包含给定点的显示器（找不到回主屏） */
export function findDisplayForPoint(
  point: PetPoint,
  displays: readonly Display[],
): Display | undefined {
  return displays.find((d) => {
    const b = d.bounds;
    return (
      point.x >= b.x &&
      point.x < b.x + b.width &&
      point.y >= b.y &&
      point.y < b.y + b.height
    );
  });
}

export interface PetPositionFile {
  x: number;
  y: number;
  /**
   * 立绘在窗口内的矩形（可选）。
   * 贴边时窗口允许溢出屏幕，只靠 x/y 无法判断「立绘是否可见」；
   * 存下它，重启后才能按同样的规则恢复贴边位置，而不是被整窗夹回屏幕内。
   */
  box?: { x: number; y: number; w: number; h: number };
}

function readOptionalBox(value: unknown): PetPositionFile["box"] {
  if (!value || typeof value !== "object") return undefined;
  const rec = value as Record<string, unknown>;
  const x = rec.x;
  const y = rec.y;
  const w = rec.w;
  const h = rec.h;
  if (
    typeof x !== "number" || !Number.isFinite(x) ||
    typeof y !== "number" || !Number.isFinite(y) ||
    typeof w !== "number" || !Number.isFinite(w) || w <= 0 ||
    typeof h !== "number" || !Number.isFinite(h) || h <= 0
  ) {
    return undefined;
  }
  return { x, y, w, h };
}

/** 读位置文件；任何异常（不存在/损坏/字段非法）都返回 null，交给默认落点 */
export function readPetPositionFile(file: string): PetPositionFile | null {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    if (!raw || typeof raw !== "object") return null;
    const rec = raw as Record<string, unknown>;
    const x = rec.x;
    const y = rec.y;
    if (typeof x !== "number" || typeof y !== "number") return null;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    const box = readOptionalBox(rec.box);
    return box ? { x, y, box } : { x, y };
  } catch {
    return null;
  }
}

/** 写位置文件（尽力而为，失败只记日志：位置记忆不是功能前提） */
export function writePetPositionFile(file: string, position: PetPositionFile): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(position), "utf8");
  } catch (error) {
    log.warn("[pet] 保存窗口位置失败:", error);
  }
}

export interface PetWindowOptions {
  /** 素材根列表（用户目录在前、内置目录在后，先命中者胜出） */
  petsRoots: PetRoot[];
  /** 共用的桌宠页面（pet-ui/pet.html）绝对路径 */
  uiHtmlPath: string;
  /** 初始形象 id */
  avatarId?: string;
  /** pet-preload.js 绝对路径 */
  preloadPath: string;
  /** 位置记忆文件绝对路径 */
  positionFile: string;
  /**
   * 桌宠窗口显示后回调（仅 macOS 需要）。
   *
   * macOS 上「screen-saver 层级 + 全空间可见」的悬浮窗调用 showInactive() 时
   * 会把本应用从当前激活状态踢掉（实测主窗口收到 blur 但 isVisible() 仍为 true），
   * 表现为「启动页结束后主窗口跑到后台，要点一下 Dock 才回来」。
   * 主进程在此回调里把焦点还给主窗口。
   */
  onShown?: () => void;
}

/** 桌宠气泡列表里的一条会话摘要（与前端 petState.ts 的 PetSessionBrief 同构） */
export interface PetSessionBrief {
  sessionId: string;
  title: string;
  status: "awaiting" | "running" | "unread";
  toolLabel?: string;
}

/** 主进程 → 桌宠的状态载荷 */
export interface PetStatePayload {
  /**
   * 语义状态（前端派生，渲染层按素材能力映射成具体动作）。
   * 兼容期同时带 mode（4 段素材的动作名）；晚些时候删。
   */
  mood?: string;
  mode: "idle" | "walk" | "run" | "yawn";
  running: number;
  unread: number;
  awaiting?: number;
  title?: string;
  toolLabel?: string;
  sessionId?: string | null;
  /** 摘要列表（已按 待答>运行中>未读 择优，≤3 条）；缺失时桌宠退化为单行气泡 */
  sessions?: PetSessionBrief[];
}

export class PetWindowController {
  private win: BrowserWindow | null = null;
  private readonly options: PetWindowOptions;

  /** 渲染层上报的可交互几何（窗口内坐标） */
  private geometry: PetHitGeometry | null = null;
  /** 宠物显示比例（0.6–2）与其换算出的像素高度 */
  private scale = 1;
  private petPx = PET_BASE_PX;
  /** 播放倍速（0.25–4，1 = 官方节奏） */
  private animationSpeed = 1;
  /** 当前是否已置为穿透（仅 macOS 回退路径用；win32 走 setShape） */
  private appliedIgnore: boolean | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  /** 拖动基准：按下时的屏幕光标与窗口位置（绝对坐标拖动用） */
  private dragOrigin: { sx: number; sy: number; wx: number; wy: number } | null = null;
  /** 重建期间暂停重建（避免同一时刻重复重建） */
  private visibleRebuildGuardDisabled = false;
  /** 是否因系统挂起（锁屏/休眠/息屏）而隐藏 —— 恢复时据此决定要不要重新显示 */
  private suspendedBySystem = false;
  /** 周期性状态采集（只写日志，用于抓「放一夜后拖不动」的现场） */
  private stateSamplerTimer: NodeJS.Timeout | null = null;
  private static readonly STATE_SAMPLE_MS = 5 * 60 * 1000;
  /** 诊断：最近若干次 tick 的命中判定（排查「一直穿透」用） */
  private tickTrace: Array<{ t: number; x: number; y: number; hit: boolean; ignore: boolean }> = [];
  /** 诊断：渲染层最近一次 mousemove 的原始数据 */
  private lastMousemove: unknown = null;
  /** 拖动/按钮交互中：暂停命中判定，保持可交互 */
  private interacting = false;
  /**
   * 进入交互态的时刻。系统睡眠/锁屏/熄屏会吞掉 pointerup，渲染层收不到松手事件，
   * 这个标志就永远不复位。超时只作为**极端兜底**：主因（穿透状态被系统重置）
   * 已由 applyIgnore 不缓存解决，这里给足够长的时间，避免误伤「按住不放」。
   */
  private interactingSince = 0;
  /** 交互态自动超时（ms） */
  /**
   * 交互态兜底超时（ms）。
   * 正常拖动时每次 drag-move 都会刷新时间戳，所以这个值只影响「pointerup 丢失」
   * 之后多久自动恢复：太长会一直挡住桌面点击，太短会误伤按住不动。
   */
  private static readonly INTERACT_TIMEOUT_MS = 4_000;
  /** 渲染层命中心跳的有效期（ms） */
  private static readonly HIT_HEARTBEAT_TTL_MS = 600;
  /** 最近一次「光标在宠物上」心跳的时刻 */
  private hitHeartbeatAt = 0;
  /** 当前是否应当显示（由设置开关驱动） */
  private enabled = false;
  private opacity = 95;
  private lastState: PetStatePayload | null = null;
  private configJson: string | null = null;
  /** 当前形象 id（切换形象会重建窗口，因为素材目录整体换了） */
  private avatarId: string;
  /** 当前形象解析出的素材目录；null = 找不到（窗口不建，避免黑框） */
  private assetDirPath: string | null;
  /** 当前素材格式（决定下发的是 manifest 还是 pet.json） */
  private format: PetAvatarFormat = "frames";

  constructor(options: PetWindowOptions) {
    this.options = options;
    const wanted = isValidAvatarId(options.avatarId ?? "")
      ? (options.avatarId as string)
      : PET_AVATAR_DEFAULT;
    // 找不到就把 avatarId 回落到一个真实存在的形象，避免「设置里选了个不存在的 id」
    this.assetDirPath = findPetAvatarDir(options.petsRoots, wanted);
    if (!this.assetDirPath) {
      const fallbackId = firstPetAvatarId(options.petsRoots);
      this.assetDirPath = fallbackId
        ? findPetAvatarDir(options.petsRoots, fallbackId)
        : null;
      this.avatarId = fallbackId ?? wanted;
    } else {
      this.avatarId = wanted;
    }
    this.format = this.detectFormat();
  }

  /**
   * 无缝重建窗口：新窗先在后台加载，就绪后显示并销毁旧窗。
   *
   * 为什么必须重建：实测 hide→show（WIN+L 锁屏正是这类）之后，
   * 窗口表面会失效 —— 所有像素 alpha 归零，鼠标点击全部穿透，
   * setShape / setAlwaysOnTop / setFocusable / setIgnoreMouseEvents 都救不回
   * （网格点击命中数 5/15 → 0/15 → 重建后 6/15）。
   *
   * 为什么要「无缝」：直接销毁再建会有一段空白（用户看到的「闪一下」）。
   * 这里让新旧窗口在**同一位置重叠**：新窗 show 的瞬间内容已就绪，
   * 再延迟一帧销毁旧窗，视觉上连续。
   */
  async seamlessRebuild(reason = "unlock"): Promise<void> {
    if (!this.enabled) return;
    const old = this.win;
    if (!old || old.isDestroyed()) {
      this.ensureWindow();
      return;
    }

    // 位置先落盘，新窗按同一坐标创建（保证重叠，不闪）
    this.persistPosition();
    this.stopPoll();
    // 摘掉引用：旧窗的 closed 回调会因 this.win !== win 而跳过
    this.win = null;
    this.geometry = null;
    this.interacting = false;
    this.interactingSince = 0;
    this.hitHeartbeatAt = 0;

    const fresh = this.ensureWindow();
    if (!fresh) {
      if (!old.isDestroyed()) old.destroy();
      return;
    }

    // 等新窗首帧画好再显示（did-finish-load + 一帧），避免露出空白
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      fresh.webContents.once("did-finish-load", () => setTimeout(finish, 120));
      // 兜底：页面异常时也别把旧窗留着
      setTimeout(finish, 2000);
    });

    if (fresh.isDestroyed()) {
      if (!old.isDestroyed()) old.destroy();
      return;
    }
    // 新窗的首次 show 是「装载显示」，不该再触发重建
    this.showInactiveGuarded(fresh);
    // 新窗已经开始绘制后再移除旧窗，避免中间出现空帧
    setTimeout(() => {
      if (!old.isDestroyed()) old.destroy();
    }, 150);
    log.info(`[pet] 窗口已无缝重建（${reason}）`);
  }

  /**
   * 系统挂了起屏幕（锁屏 / 休眠 / 息屏）→ 隐藏窗口。
   *
   * 屏幕看不见，桌宠的动画与 40ms 穿透轮询都是白烧 GPU/CPU，直接停掉；
   * 同时把「因系统挂起而隐藏」记下来，恢复时才知道要不要重新显示。
   */
  suspendForSystem(): void {
    this.suspendedBySystem = true;
    this.hide();
  }

  /** 系统恢复（解锁 / 唤醒 / 显示器回来）→ 若之前是被系统隐藏的，重新显示 */
  restoreAfterSuspend(): void {
    if (!this.suspendedBySystem) return;
    this.suspendedBySystem = false;
    if (!this.enabled) return;
    const win = this.win;
    if (!win || win.isDestroyed()) {
      this.ensureWindow();
      return;
    }
    if (!win.isVisible()) {
      this.showInactiveGuarded(win);
    }
    this.startPoll();
    this.startStateSampler();
    this.tick();
  }

  /**
   * 启动周期性状态采集（只写日志，不改行为）。
   *
   * 目的：抓「夜里放一夜后拖不动」的现场 —— 那个故障无法主动复现，
   * 只能等它发生时日志里已经有前几小时的状态演变。
   * 每 5 分钟一行，日志量可忽略（一天 288 行）。
   */
  private startStateSampler(): void {
    if (this.stateSamplerTimer) return;
    this.stateSamplerTimer = setInterval(() => {
      const st = this.debugState();
      const trace = this.tickTrace;
      const last = trace.length > 0 ? trace[trace.length - 1] : null;
      const hitCount = trace.filter((t) => t.hit).length;
      log.info(
        `[pet][sample] visible=${st.visible} ignore=${st.appliedIgnore} ` +
          `interacting=${st.interacting} poll=${st.pollRunning} ` +
          `hb=${st.heartbeatAgeMs}ms bbox=${st.hitByBBox} ` +
          `geo=${st.hasGeometry} cursorLocal=${JSON.stringify(st.cursorLocal)} ` +
          `traceHit=${hitCount}/${trace.length} last=${last ? `${last.x},${last.y},hit=${last.hit},ignore=${last.ignore}` : "none"}`,
      );
    }, PetWindowController.STATE_SAMPLE_MS);
    this.stateSamplerTimer.unref?.();
  }

  private stopStateSampler(): void {
    if (!this.stateSamplerTimer) return;
    clearInterval(this.stateSamplerTimer);
    this.stateSamplerTimer = null;
  }

  /** 当前形象的素材目录 */
  private get assetDir(): string | null {
    return this.assetDirPath;
  }

  /** 素材格式：有 pet.json 即 Codex 图集，否则我们的逐帧格式 */
  private detectFormat(): PetAvatarFormat {
    if (!this.assetDirPath) return "frames";
    return fs.existsSync(path.join(this.assetDirPath, "pet.json")) ? "atlas" : "frames";
  }

  /** 当前形象 id（设置页回显用） */
  getAvatarId(): string {
    return this.avatarId;
  }

  /** 当前形象格式（测试与调试用） */
  getFormat(): PetAvatarFormat {
    return this.format;
  }

  /** 宠物显示高度（CSS px）：基准 210 × 用户比例 */
  getPetPx(): number {
    return this.petPx;
  }

  /** 当前比例（设置页回显用） */
  getScale(): number {
    return this.scale;
  }

  /** 当前窗口尺寸（随宠物大小变化） */
  private windowSize(): { width: number; height: number } {
    return computePetWindowSize(this.petPx);
  }

  /**
   * 调整宠物大小。
   *
   * 只改「宠物那一块」：气泡和字不缩放，否则文字会糊。
   * 尺寸变化后要重新夹一次位置——原来贴边的形象变大了可能越过屏幕。
   */
  setScale(scale: number): void {
    const next = clampPetScale(scale);
    const nextPx = Math.round(PET_BASE_PX * next);
    if (nextPx === this.petPx) {
      this.scale = next;
      this.pushSettings();
      return;
    }
    this.scale = next;
    this.petPx = nextPx;
    if (!this.isAlive()) return;

    const size = this.windowSize();
    // 尺寸变了，旧的命中几何作废（渲染层收到 settings 后会重报）。
    // 不清掉的话夹取会按旧尺寸算，放大的窗口就会有一截跑到屏幕外。
    this.geometry = null;
    // 用 setBounds 而不是 setSize：resizable:false 的窗口在 Windows 上
    // setSize 只能变大、变小会被忽略（实测），setBounds 两个方向都生效。
    const bounds = this.win!.getBounds();
    this.win!.setBounds({
      x: bounds.x,
      y: bounds.y,
      width: size.width,
      height: size.height,
    });
    this.pushSettings();
    this.clampIntoView({ includeBubble: false });
    this.pushClip();
  }

  /**
   * 切换形象。素材目录整体更换，只能重建窗口；
   * 位置/开关/透明度都是控制器自己的状态，重建后自动沿用。
   */
  setAvatar(avatarId: string): void {
    const next = isValidAvatarId(avatarId) ? avatarId : PET_AVATAR_DEFAULT;
    if (next === this.avatarId) return;
    const dir = findPetAvatarDir(this.options.petsRoots, next);
    if (!dir) {
      log.warn(`[pet] 形象 ${next} 不存在，保持当前形象 ${this.avatarId}`);
      return;
    }
    this.avatarId = next;
    this.assetDirPath = dir;
    this.format = this.detectFormat();
    // 配置随素材变，必须失效重读
    this.configJson = null;
    this.geometry = null;
    if (!this.isAlive()) return;

    const old = this.win;
    const wasEnabled = this.enabled;
    // 先摘引用再建新窗，最后销毁旧窗：中间不能出现「零窗口」瞬间，
    // 否则会触发 window-all-closed（桌面端虽因主窗存在而不致命，
    // 但独立运行时应用会直接退出），也会让旧窗的 closed 回调干扰新窗。
    this.win = null;
    this.stopPoll();
    if (wasEnabled) this.setEnabled(true);
    if (old && !old.isDestroyed()) old.destroy();
  }

  get window(): BrowserWindow | null {
    return this.win;
  }

  /** 窗口是否已创建且未销毁 */
  isAlive(): boolean {
    return Boolean(this.win && !this.win.isDestroyed());
  }

  /**
   * 确保窗口存在（懒创建：用户没开桌宠就完全不占内存/GPU）。
   * 返回是否创建成功——素材缺失时直接失败，不要留下一个白框。
   */
  ensureWindow(): BrowserWindow | null {
    if (this.isAlive()) return this.win;

    if (!this.assetDir) {
      log.warn("[pet] 没有可用的形象目录，跳过创建");
      return null;
    }
    // 页面：形象目录自带就用它（老形象/定制），否则退回共用页面。
    // 导入的 Codex 宠物目录里只有 pet.json + spritesheet.webp，没有页面。
    const ownHtml = path.join(this.assetDir, "pet.html");
    const htmlPath = fs.existsSync(ownHtml) ? ownHtml : this.options.uiHtmlPath;
    if (!fs.existsSync(htmlPath)) {
      log.warn(`[pet] 桌宠页面缺失，跳过创建: ${htmlPath}`);
      return null;
    }

    const position = this.resolveInitialPosition();
    const size = this.windowSize();
    const win = new BrowserWindow({
      width: size.width,
      height: size.height,
      x: position.x,
      y: position.y,
      transparent: true,
      frame: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      hasShadow: false,
      // 必须 true：focusable:false 会让 Electron 同时关掉 Chromium 的可激活标志，
      // 导致 (1) setIgnoreMouseEvents({forward:true}) 的 mousemove 转发完全失效
      //      —— 命中心跳通道死掉，光标进入宠物时无法放开穿透 → 拖不动；
      //      (2) Windows 返回 MA_NOACTIVATEANDEAT 吃掉 mousedown。
      // 「不抢焦点」改由建窗后给 HWND 打 WS_EX_NOACTIVATE 实现（见 applyNoActivate）。
      focusable: true,
      show: false,
      webPreferences: {
        preload: this.options.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        // 桌宠是低频动画，后台节流会让切到别的应用后动画停住、气泡不刷新
        backgroundThrottling: false,
      },
    });

    // 悬浮于全屏应用之上（macOS 需要显式声明；Windows 靠 alwaysOnTop 的 screen-saver 层级）
    win.setAlwaysOnTop(true, "screen-saver");
    if (process.platform === "darwin") {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    }
    // Windows：阻止点击抢焦点（focusable 保持 true，否则 forward 转发失效）
    try {
      applyNoActivate(win.getNativeWindowHandle());
    } catch (error) {
      log.warn("[pet] 应用 WS_EX_NOACTIVATE 失败:", error);
    }

    win.on("closed", () => {
      // 身份判断：切换形象时是「先销毁旧窗、再建新窗」，
      // 旧窗的 closed 可能晚于新窗创建才回调，无脑置 null 会把新窗引用抹掉
      // （表现为新形象加载失败、穿透轮询被停）。
      if (this.win !== win) return;
      this.win = null;
      this.stopPoll();
    });

    // 显示时：复位输入相关状态。不重建窗口 ——
    // 重建是「调试：重建窗口」菜单里的手动兜底手段，不该在正常显隐路径上自动触发。
    win.on("show", () => {
      this.interacting = false;
      this.interactingSince = 0;
      this.hitHeartbeatAt = 0;
      this.appliedIgnore = null;
      log.info("[pet][event] win.show");
      win.webContents.send("pet:reset-hover");
      this.startPoll();
      this.startStateSampler();
      this.tick();
    });
    win.on("focus", () => {
      this.appliedIgnore = null;
      log.info("[pet][event] win.focus");
    });
    win.on("blur", () => {
      log.info("[pet][event] win.blur");
    });
    win.on("hide", () => {
      log.info("[pet][event] win.hide");
    });

    // 首帧就绪前保持穿透，避免加载期挡住桌面点击。
    // 注意：不要用 setShape —— 它会破坏 transparent 窗口的 alpha，
    // region 内的非宠物像素会被填成不透明背景（工作状态 bbox 较大时尤其明显）。
    win.setIgnoreMouseEvents(true, { forward: true });
    this.appliedIgnore = true;

    void win.loadFile(htmlPath).catch((error) => {
      log.warn("[pet] 加载页面失败:", error);
    });

    this.win = win;
    this.startPoll();
    this.startStateSampler();
    log.info(
      `[pet] 桌宠窗口已创建 pos=(${position.x},${position.y}) size=${size.width}x${size.height} pet=${this.petPx}px`,
    );
    return win;
  }

  /** 依据位置文件 + 显示器工作区决定初始坐标 */
  private resolveInitialPosition(): PetPoint {
    const size = this.windowSize();
    const saved = readPetPositionFile(this.options.positionFile);
    if (saved) {
      const display = findDisplayForPoint(saved, screen.getAllDisplays());
      if (display) {
        const area = display.workArea;
        // 有立绘矩形 → 按它恢复（贴边时窗口本来就在屏幕外，不能按整窗夹）
        if (saved.box) {
          const box = saved.box;
          return {
            x: clampNumber(saved.x, area.x - box.x, area.x + area.width - (box.x + box.w)),
            y: clampNumber(saved.y, area.y - box.y, area.y + area.height - (box.y + box.h)),
          };
        }
        return clampPetPosition(saved, area, size);
      }
      // 保存点在所有显示器之外（拔了副屏）→ 回落主屏
    }
    const primary = screen.getPrimaryDisplay();
    return defaultPetPosition(primary.workArea, size);
  }

  /** 设置开关：enabled=false 时隐藏窗口（保留实例，下次开关秒开） */
  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      this.hide();
      return;
    }
    const win = this.ensureWindow();
    if (!win) return;
    if (!win.isVisible()) {
      this.showInactiveGuarded(win);
      // 重新显示后强制重新判定一次穿透
      this.appliedIgnore = null;
      this.startPoll();
      this.startStateSampler();
      this.pushClip();
    }
    this.pushSettings();
  }

  setOpacity(opacity: number): void {
    this.opacity = opacity;
    this.pushSettings();
  }

  /** 是否处于「应显示」状态（托盘菜单勾选态） */
  isEnabled(): boolean {
    return this.enabled;
  }

  show(): void {
    const win = this.ensureWindow();
    if (!win || win.isVisible()) return;
    this.showInactiveGuarded(win);
    this.appliedIgnore = null;
    this.startPoll();
  }

  /**
   * 显示桌宠窗口，并把被抢走的激活状态还给主窗口。
   *
   * 仅在 macOS 上会出问题：窗口同时具备「screen-saver 层级」和「全空间可见」时，
   * showInactive() 会让本应用失活 —— 主窗口 isVisible() 仍为 true，但已排到
   * 其他应用之后，用户必须点一次 Dock 才回来。见 PetWindowOptions.onShown。
   *
   * 两个约束（都经实测）：
   * - 必须延迟归还：失活是异步生效的，同一 tick 里 focus() 会被随后的失活覆盖，
   *   实测 100ms 后调用即可稳定生效。
   * - 仅在显示前本应用处于激活状态时归还：用户正用别的应用时，桌宠因设置变更或
   *   系统唤醒重新显示，不应把焦点抢过来。
   */
  private showInactiveGuarded(win: BrowserWindow): void {
    const shouldRestoreFocus =
      process.platform === "darwin" && BrowserWindow.getFocusedWindow() !== null;
    win.showInactive();
    if (shouldRestoreFocus) {
      setTimeout(() => this.options.onShown?.(), FOCUS_RESTORE_DELAY_MS);
    }
  }

  hide(): void {
    if (!this.isAlive()) return;
    this.win?.hide();
    this.stopPoll();
    // 隐藏期间不采集（锁屏一整夜没必要每 5 分钟写一行）
    this.stopStateSampler();
    this.appliedIgnore = null;
    // 隐藏时清掉交互态，避免下次显示时还以为在拖拽
    this.interacting = false;
    this.interactingSince = 0;
  }

  /** 主进程 → 渲染层：状态（模式/计数/标题/工具名） */
  pushState(state: PetStatePayload): void {
    this.lastState = state;
    this.send("pet:state", state);
    // 前端每 2s 推一次状态，正好当作「进程还活着」的心跳：唤醒后强制重算穿透，
    // 不依赖 powerMonitor / isVisible() / 光标坐标。
    this.tick();
  }

  /** 主进程 → 渲染层：透明度 + 宠物显示高度 + 播放倍速 */
  pushSettings(): void {
    this.send("pet:settings", {
      opacity: this.opacity,
      petPx: this.petPx,
      animationSpeed: this.animationSpeed,
    });
  }

  /**
   * 播放倍速（0.25–4）：1 = Codex 官方节奏。
   *
   * 官方契约的 idle 是 6 帧 1100ms（闭眼只有 110ms），有人会觉得眨眼太密；
   * dsh-desktop-pet 也留了这个配置项。改完立即生效，不重启窗口。
   */
  setAnimationSpeed(speed: number): void {
    const next = Number.isFinite(speed) ? Math.min(4, Math.max(0.25, speed)) : 1;
    if (next === this.animationSpeed) return;
    this.animationSpeed = next;
    this.pushSettings();
  }

  /** 当前播放倍速（设置页回显） */
  getAnimationSpeed(): number {
    return this.animationSpeed;
  }

  /**
   * 主进程 → 渲染层：素材配置。
   *
   * 统一成 `{ format, config }`：renders 层据此选 FrameSetProvider 或 AtlasProvider。
   * file:// 下渲染层 fetch 会被拦，所以由主进程读盘下发。
   */
  pushConfig(): void {
    if (!this.assetDir) return;
    if (this.configJson === null) {
      const fileName = this.format === "atlas" ? "pet.json" : "manifest.json";
      const configPath = path.join(this.assetDir, fileName);
      try {
        this.configJson = fs.readFileSync(configPath, "utf8");
      } catch (error) {
        log.warn(`[pet] 读取 ${fileName} 失败:`, error);
        return;
      }
    }
    // baseUrl 让渲染层按「素材目录」解析相对路径：导入的 Codex 宠物目录里
    // 未必带 pet.html（页面可能来自别处），不能依赖页面自身的相对位置。
    const baseUrl = `${pathToFileURL(this.assetDir).href}/`;
    this.sendRaw("pet:config", this.configJson, this.format, baseUrl);
  }

  /** 渲染层首帧就绪：补发全部缓存状态 */
  onRendererReady(): void {
    this.pushConfig();
    this.pushSettings();
    // 首帧就发一次可见区间：窗口可能是从上次贴边位置恢复的，
    // 渲染层据此把气泡偏到屏幕内
    this.pushClip();
    if (this.lastState) this.pushState(this.lastState);
  }

  /** 渲染层上报「光标在宠物上」（forward 的 mousemove 触发，比主进程取坐标可靠） */
  noteHitHeartbeat(): void {
    this.hitHeartbeatAt = Date.now();
    this.tick();
  }

  /** 渲染层上报「光标离开宠物」 */
  clearHitHeartbeat(): void {
    this.hitHeartbeatAt = 0;
    this.tick();
  }

  /** 诊断：记录渲染层最近一次 mousemove 的原始数据 */
  noteMousemove(info: unknown): void {
    this.lastMousemove = info;
  }

  /** 渲染层上报命中几何（图片矩形 + 气泡矩形） */
  setHitGeometry(geometry: PetHitGeometry | null): void {
    const valid = (r: PetRect | null | undefined): r is PetRect =>
      Boolean(
        r &&
          Number.isFinite(r.x) &&
          Number.isFinite(r.y) &&
          Number.isFinite(r.w) &&
          Number.isFinite(r.h) &&
          r.w > 0 &&
          r.h > 0,
      );
    this.geometry =
      geometry && valid(geometry.image)
        ? {
            image: {
              x: geometry.image.x,
              y: geometry.image.y,
              w: geometry.image.w,
              h: geometry.image.h,
            },
            bubble: valid(geometry.bubble) ? { ...geometry.bubble } : null,
          }
        : null;
    // 立即判定一次，避免光标已在宠物身上却要等下一拍才可点
    this.tick();
  }

  setInteracting(interacting: boolean): void {
    this.interacting = interacting;
    this.interactingSince = interacting ? Date.now() : 0;
    this.tick();
  }

  /** 刷新交互态时间戳（渲染层按住期间的心跳，避免超时误伤） */
  refreshInteracting(): void {
    if (this.interacting) this.interactingSince = Date.now();
  }

  /** 当前交互态（测试/诊断用） */
  isInteracting(): boolean {
    return this.interacting;
  }

  /** 当前穿透状态（测试/诊断用；null = 尚未下发） */
  getAppliedIgnore(): boolean | null {
    return this.appliedIgnore;
  }

  /**
   * 仅供测试：强制窗口进入穿透态。
   * 用来构造「光标命中却仍穿透」的失效现场，验证看门狗会重建窗口。
   */
  setIgnoreMouseEventsForTest(ignore: boolean): void {
    this.setIgnoreRaw(ignore);
  }

  /** 诊断快照：唤醒后从主进程日志或 IPC 读，定位「到底哪一环死了」 */
  debugState(): Record<string, unknown> {
    const win = this.win;
    let cursor: { x: number; y: number } | null = null;
    try {
      cursor = screen.getCursorScreenPoint();
    } catch {
      /* 显示器拓扑变化时可能抛 */
    }
    return {
      alive: this.isAlive(),
      visible: win ? win.isVisible() : false,
      enabled: this.enabled,
      interacting: this.interacting,
      appliedIgnore: this.appliedIgnore,
      pollRunning: Boolean(this.pollTimer),
      hasGeometry: Boolean(this.geometry),
      heartbeatAgeMs: this.hitHeartbeatAt ? Date.now() - this.hitHeartbeatAt : -1,
      bounds: win && !win.isDestroyed() ? win.getBounds() : null,
      cursor,
      hitByBBox:
        cursor && this.geometry && win && !win.isDestroyed()
          ? resolvePetHit(cursor, win.getBounds(), this.geometry)
          : null,
      // 包围盒实际值（窗口内坐标）+ 光标换算到窗口内后的落点，
      // 用于判断「是几何算错了，还是坐标对不上」
      geometry: this.geometry,
      cursorLocal: cursor && win && !win.isDestroyed()
        ? { x: cursor.x - win.getBounds().x, y: cursor.y - win.getBounds().y }
        : null,
      // 最近若干次 tick 的判定轨迹（诊断拖不动时看它是否一直 miss）
      tickTrace: this.tickTrace,
      lastMousemove: this.lastMousemove,
    };
  }

  /**
   * 系统从睡眠/锁屏唤醒。
   *
   * 两件事必须做：
   * 1. 强制清掉 interacting —— 睡眠时系统吞掉了 pointerup，渲染层
   *    永远发不出 pet:drag-end，卡在这个状态会导致命中判定一直被跳过；
   * 2. 作废 appliedIgnore 缓存并**重新下发** setIgnoreMouseEvents ——
   *    Chromium / DWM 在显示器关闭又恢复后可能重置窗口的鼠标过滤状态，
   *    但我们的缓存还以为没变，于是再也不会调用，宠物就收不到任何点击。
   */
  onSystemResume(): void {
    this.interacting = false;
    this.interactingSince = 0;
    this.appliedIgnore = null;
    if (!this.isAlive() || !this.enabled) return;
    // 窗口 region 不会被睡眠/锁屏重置，这里只需重新下发一次形状
    this.tick();
    this.pushClip();
  }

  /** 按屏幕增量移动窗口（渲染层拖拽，兼容旧协议） */
  moveBy(dx: number, dy: number): void {
    if (!this.isAlive()) return;
    const win = this.win!;
    const [x, y] = win.getPosition();
    win.setPosition(x + Math.round(dx), y + Math.round(dy));
  }

  /**
   * 按绝对屏幕坐标拖动窗口。
   *
   * 为什么不用增量：窗口是跟着光标 1:1 移动的，移动后光标相对窗口位置
   * 几乎不变，Chromium 就不再生成 pointermove —— 增量累加会立刻断流
   * （实测一次拖动只收到 1 次 move）。绝对坐标与事件频率无关。
   *
   * @param sx/sy 按下时的屏幕坐标
   * @param x/y   当前的屏幕坐标
   */
  dragTo(sx: number, sy: number, x: number, y: number): void {
    if (!this.isAlive()) return;
    if (!this.dragOrigin) {
      // 第一次收到拖动：记录按下瞬间的窗口位置作为基准
      const win = this.win!;
      const [wx, wy] = win.getPosition();
      this.dragOrigin = { sx, sy, wx, wy };
    }
    const { sx: ox, sy: oy, wx, wy } = this.dragOrigin;
    const nx = Math.round(wx + (x - ox));
    const ny = Math.round(wy + (y - oy));
    this.win!.setPosition(nx, ny);
  }

  /** 结束拖动：清掉绝对坐标基准 */
  clearDragOrigin(): void {
    this.dragOrigin = null;
  }

  /** 拖动结束：落盘位置（夹回当前显示器可视区，防止拖出屏幕再也点不到） */
  /**
   * 拖动结束：落盘位置，并把**立绘**夹回可视区。
   *
   * 为什么按立绘夹：窗口 280px 宽，而立绘只占中间一条（idle 约 65px），
   * 按窗口夹会让宠物永远离屏幕边缘约 100px，拖到边上会「弹回来」。
   * 允许窗口本体溢出屏幕，宠物才能真的贴边。
   *
   * 气泡不参与夹取：它比宠物宽，若也参与，宠物就永远贴不到边。
   * 气泡改为「按屏幕可见区在窗口内横向偏移」（见 pushClip / pet.html）。
   */
  persistPosition(): void {
    if (!this.isAlive()) return;
    const next = this.clampIntoView({ includeBubble: false });
    this.pushClip();
    // 落盘时额外记下「立绘矩形」：重启恢复贴边要用它。
    const box = this.visualBox(false);
    writePetPositionFile(this.options.positionFile, {
      x: next.x,
      y: next.y,
      ...(box
        ? {
            box: {
              x: box.left,
              y: box.top,
              w: box.right - box.left,
              h: box.bottom - box.top,
            },
          }
        : {}),
    });
  }

  /**
   * 把窗口在屏幕上的可见区间（窗口内坐标）告诉渲染层，
   * 让气泡自己横向偏移，而不是把窗口推回屏幕内。
   */
  pushClip(): void {
    if (!this.isAlive()) return;
    const win = this.win!;
    const [x] = win.getPosition();
    const area = this.currentWorkArea();
    const winWidth = this.windowSize().width;
    const left = Math.max(0, Math.min(winWidth, area.x - x));
    const right = Math.min(
      winWidth,
      Math.max(0, area.x + area.width - x),
    );
    this.send("pet:clip", { left, right });
  }

  /**
   * 把窗口位置夹到「可见内容不出屏」的范围内。
   *
   * includeBubble=true 时用「立绘 ∪ 气泡」的包围盒，false 时只用立绘。
   * 没有几何信息（首帧未上报）时退化为整窗夹取。
   */
  private clampIntoView(options: { includeBubble: boolean }): PetPositionFile {
    const win = this.win!;
    const [x, y] = win.getPosition();
    const area = this.currentWorkArea();
    const box = this.visualBox(options.includeBubble);

    let nextX = x;
    let nextY = y;
    if (box) {
      // 窗口可以溢出，只要「内容矩形」留在工作区内
      nextX = clampNumber(x, area.x - box.left, area.x + area.width - box.right);
      nextY = clampNumber(y, area.y - box.top, area.y + area.height - box.bottom);
    } else {
      const clamped = clampPetPosition(
        { x, y },
        area,
        this.windowSize(),
      );
      nextX = clamped.x;
      nextY = clamped.y;
    }

    if (nextX !== x || nextY !== y) win.setPosition(nextX, nextY);
    return { x: nextX, y: nextY };
  }

  /** 立绘（可含气泡）在窗口内的包围盒；无几何信息返回 null */
  private visualBox(
    includeBubble: boolean,
  ): { left: number; top: number; right: number; bottom: number } | null {
    const g = this.geometry;
    if (!g) return null;
    let left = g.image.x;
    let top = g.image.y;
    let right = g.image.x + g.image.w;
    let bottom = g.image.y + g.image.h;
    if (includeBubble && g.bubble) {
      left = Math.min(left, g.bubble.x);
      top = Math.min(top, g.bubble.y);
      right = Math.max(right, g.bubble.x + g.bubble.w);
      bottom = Math.max(bottom, g.bubble.y + g.bubble.h);
    }
    return { left, top, right, bottom };
  }

  /** 当前窗口中心所在显示器的工作区（拔屏/跨屏拖动都按中心判） */
  private currentWorkArea(): PetWorkArea {
    const win = this.win!;
    const [x, y] = win.getPosition();
    const size = this.windowSize();
    const display = findDisplayForPoint(
      { x: x + size.width / 2, y: y + size.height / 2 },
      screen.getAllDisplays(),
    );
    return (display ?? screen.getPrimaryDisplay()).workArea;
  }

  destroy(): void {
    this.stopPoll();
    this.stopStateSampler();
    if (!this.isAlive()) return;
    this.win?.destroy();
    this.win = null;
  }

  // ── 穿透判定 ────────────────────────────────────────────────

  private startPoll(): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => this.tick(), PET_HIT_POLL_MS);
    // 轮询不该阻止进程退出
    this.pollTimer.unref?.();
  }

  private stopPoll(): void {
    if (!this.pollTimer) return;
    clearInterval(this.pollTimer);
    this.pollTimer = null;
  }

  private tick(): void {
    const win = this.win;
    if (!win || win.isDestroyed()) return;
    const now = Date.now();
    // 会话锁超时兜底（锁屏吞事件时避免永远停在整窗形状）
    if (
      this.interacting &&
      now - this.interactingSince > PetWindowController.INTERACT_TIMEOUT_MS
    ) {
      this.interacting = false;
      this.interactingSince = 0;
    }
    this.applyShape();
    // 诊断轨迹：记录最近 20 拍的判定（排查「一直穿透」时看它是否始终 miss）
    try {
      const cursor = screen.getCursorScreenPoint();
      const b = win.getBounds();
      const local = { x: cursor.x - b.x, y: cursor.y - b.y };
      const hit = resolvePetHit(cursor, b, this.geometry);
      this.tickTrace.push({
        t: now,
        x: local.x,
        y: local.y,
        hit,
        ignore: this.appliedIgnore === true,
      });
      if (this.tickTrace.length > 20) this.tickTrace.shift();
    } catch {
      /* 显示器拓扑变化时可能抛，忽略 */
    }
  }

  /**
   * 穿透判定：用 setIgnoreMouseEvents（不用 setShape）。
   *
   * 为什么放弃 setShape：它把窗口裁成 region 后，**region 内的非宠物像素
   * 会被填成不透明背景**（Electron 在 transparent 窗口上的副作用）。
   * 平时看不出来（idle 的 bbox 紧贴立绘），但工作状态用的是整行所有帧的
   * **并集 bbox**（跑步腿在动，矩形很宽），于是露出浅灰底、还把气泡切掉一角。
   *
   * 而 setIgnoreMouseEvents 那条路的唯一硬伤（锁屏 hide→show 后窗口表面失效）
   * 已经由 seamlessRebuild 解决 —— 重建后是新窗口，穿透状态重新下发即可。
   *
   * 判定方式：交互中/心跳命中 → 不穿透；否则按 bbox 精确判定（透明区穿透）。
   */
  private applyShape(): void {
    const win = this.win;
    if (!win || win.isDestroyed()) return;

    // 交互中（拖动/按按钮）：整窗可交互，保证拖出包围盒仍收得到事件
    if (this.interacting) {
      this.setIgnoreRaw(false);
      return;
    }
    // 渲染层心跳：Cursor 在 bbox/气泡内才会发，透明区发 hitLeave
    if (Date.now() - this.hitHeartbeatAt < PetWindowController.HIT_HEARTBEAT_TTL_MS) {
      this.setIgnoreRaw(false);
      return;
    }
    if (!this.geometry) {
      // 几何未知（首帧未就绪）：保持穿透，避免加载期挡住桌面
      this.setIgnoreRaw(true);
      return;
    }
    const cursor = screen.getCursorScreenPoint();
    this.setIgnoreRaw(!resolvePetHit(cursor, win.getBounds(), this.geometry));
  }

  /** 非 win32 平台（macOS）回退：仍用 setIgnoreMouseEvents + 轮询 */
  private setIgnoreRaw(ignore: boolean): void {
    const win = this.win;
    if (!win || win.isDestroyed()) return;
    this.appliedIgnore = ignore;
    win.setIgnoreMouseEvents(ignore, { forward: true });
  }

  /**
   * 发消息给渲染层。
   * 不按可见性过滤：首帧就绪（pet:ready）时窗口通常还没 show，
   * 过滤会让配置/状态永远送不进去；隐藏期间发送无害（渲染层缓存即可）。
   */
  private send(channel: string, payload: unknown): void {
    if (!this.isAlive()) return;
    this.win!.webContents.send(channel, payload);
  }

  private sendRaw(
    channel: string,
    json: string,
    format?: PetAvatarFormat,
    baseUrl?: string,
  ): void {
    if (!this.isAlive()) return;
    this.win!.webContents.send(channel, json, format, baseUrl);
  }
}
