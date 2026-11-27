/**
 * 对话导航（ChatOutline）的摘要文本派生（纯函数，便于单测）。
 *
 * 为什么单独成文件：摘要规则踩过两个坑——
 * ① 早期实现取 bundle 的「最后一个有文字的块」，而后端把注入块追加在用户 blocks
 *    尾部（模式叙事 / skill 全文 / 选区 / 子代理清单），于是英文系统提示、XML 片段
 *    直接进了 hover 卡片；
 * ② 早期实现用 stripSystemReminder 只剥 <system_reminder> 标签、保留内部文字，
 *    剥完的系统叙事仍被当成用户提问显示。
 *
 * 现在两处都纠正：正文走 visibleBodyText（注入块/KB 引用/事件卡/工具结果一律不入），
 * reminder 片段整体丢弃（摘要要的是"用户说了什么"，不是"系统提示了什么"）。
 */
import type { MessageBundle } from "@/types/message";
import { visibleBodyText } from "@/utils/messageUtils";

/** 摘要上限（卡片本身还会按 2/3 行裁剪，这里只防超长正文拖慢计算） */
export const OUTLINE_PREVIEW_MAX = 220;

/**
 * 整段丢弃 `<system_reminder>…</system_reminder>`。
 *
 * 与 messageUtils.stripSystemReminder 的区别：那个剥标签留内容（EventCard 展开要读通知
 * 正文），这里连内容一起丢——注入文案对"这一条提问是什么"没有意义，保留只会在中文
 * 界面里露出一整段英文。
 */
export function dropSystemReminder(text: string): string {
  if (!text) return text;
  return text.replace(/<system_reminder>[\s\S]*?<\/system_reminder>/g, " ");
}

/** 清洗 Markdown 标记，提取纯文本预览 */
export function cleanMarkdown(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " [代码块] ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*\d+\.\s+/gm, "")
    .replace(/[*_~>]/g, "")
    .replace(/\|/g, " ")
    .replace(/[ \t]+/g, " ")
    // 行首尾空白清掉：代码块占位符自带两侧空格，行尾空格在 pre-line 下会留出可见缩进
    .replace(/^[ \t]+|[ \t]+$/gm, "")
    .trim();
}

/**
 * 摘要文本：取消息束的可见正文（跨块聚合）→ 丢弃 reminder 片段 → 清洗 Markdown →
 * 按 max 截断。正文里没有人类可读内容时返回空串（占位文案由调用方决定）。
 */
export function previewTextOf(
  bundle: MessageBundle | null | undefined,
  max: number = OUTLINE_PREVIEW_MAX,
): string {
  const body = visibleBodyText(bundle);
  if (!body) return "";
  const clean = cleanMarkdown(dropSystemReminder(body));
  if (!clean) return "";
  return clean.length > max ? clean.substring(0, max - 3) + "..." : clean;
}
