/**
 * 回合耗时文案（`已工作 1 分 42 秒`）。
 *
 * 从 MessageActions 抽出：操作栏的时长徽标与「已工作」折叠入口的时长必须写成
 * 同一个样子，否则同一轮回复在不同位置出现两种格式（`1m 5s` vs `1分5秒`）。
 *
 * 规则：先按 0.1s 舍入，避免 59.96s 显示成「60 秒」却走秒分支；
 * 不足 1 分钟只显示秒，超过则显示分 + 秒。
 */

/** 与 vue-i18n 的 t 同形，只要能用 id + 参数取到文案即可（便于单测传入假实现） */
export type FormatMessage = (id: string, params?: Record<string, unknown>) => string;

/** 去掉整秒的小数尾巴：`5.0` → `5`，`5.4` → `5.4` */
function trimSecond(value: number): string {
  return String(Math.round(value * 10) / 10);
}

/**
 * 毫秒 → 本地化时长文案；无有效值返回 null（调用方据此隐藏整段）。
 *
 * @param ms 回合耗时（毫秒）
 * @param t  i18n 取词函数
 */
export function formatTurnDuration(
  ms: number | null | undefined,
  t: FormatMessage,
): string | null {
  if (ms == null || !Number.isFinite(ms)) return null;
  // 先按 0.1s 舍入，避免 59.96s 显示成「60 秒」却走秒分支
  const rounded = Math.max(0, Math.round(ms / 100) / 10);
  if (rounded < 60) {
    return t('chat.messageActions.durationSeconds', { seconds: trimSecond(rounded) });
  }
  const minutes = Math.floor(rounded / 60);
  const seconds = Math.round(rounded % 60);
  return t('chat.messageActions.durationMinutes', { minutes, seconds });
}
