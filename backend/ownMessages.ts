/**
 * 触发器「机器人自己发出的消息」识别（纯函数）。
 *
 * 系统往控制会话发的欢迎语 / 帮助 / 提醒 / 任务通知如果被下一轮轮询当作用户指令解析，
 * 会建出垃圾任务甚至形成反馈链。这里用「发送时登记消息 id（按连续区间压缩）」精确识别：
 *  - out=true 且 id 已登记 → 系统消息，跳过；
 *  - out=true 且未登记 → 用户自己在收藏夹写的笔记，照常解析；
 *  - out=false（机器人/别人发的）→ 直接按普通消息解析（首字符兜底只用于 out=true 的历史消息）；
 *  - 历史消息（ownMsgs 键还不存在时）退回首字符兜底。
 */
import { usernameFromLink } from "./telegram/targets";

/** 连续 id 区间 [start, end]（闭区间） */
export type OwnRange = [number, number];

/** 合并重复并排序（内部用） */
function normalizeRanges(ranges: OwnRange[]): OwnRange[] {
  const sorted = ranges
    .filter((item) => Array.isArray(item) && item.length === 2 && Number.isFinite(item[0]) && Number.isFinite(item[1]))
    .map((item) => [Math.min(item[0], item[1]), Math.max(item[0], item[1])] as OwnRange)
    .sort((a, b) => a[0] - b[0]);
  const merged: OwnRange[] = [];
  for (const range of sorted) {
    const last = merged[merged.length - 1];
    if (last && range[0] <= last[1] + 1) last[1] = Math.max(last[1], range[1]);
    else merged.push([range[0], range[1]]);
  }
  return merged;
}

/** 把新消息 id 并入区间集合（相邻/重叠自动合并） */
export function addOwnIds(ranges: OwnRange[], ids: number[]): OwnRange[] {
  const valid = ids.filter((id) => Number.isFinite(id) && id > 0);
  if (!valid.length) return ranges;
  return normalizeRanges([...ranges, ...valid.map((id) => [id, id] as OwnRange)]);
}

/** 丢弃已低于持久化游标的记录（游标之前的消息不会再被轮询到） */
export function pruneOwnRanges(ranges: OwnRange[], cursor: number): OwnRange[] {
  const out: OwnRange[] = [];
  for (const [start, end] of normalizeRanges(ranges)) {
    if (end <= cursor) continue;
    out.push(start > cursor ? [start, end] : [cursor + 1, end]);
  }
  return out;
}

export interface CappedOwnRanges {
  ranges: OwnRange[];
  cursor: number;
  truncated: boolean;
}

/**
 * 把自身消息登记压到固定上限。
 *
 * 优先保留最新的 ID；被丢掉的最旧区间会通过前置游标跳过，避免下一轮轮询重新解析。
 * 只有异常膨胀时才会走到这里，因此接受该恢复动作可能跳过区间内夹杂的普通消息。
 */
export function capOwnRanges(ranges: OwnRange[], cursor: number, maxIds: number): CappedOwnRanges {
  const normalized = pruneOwnRanges(ranges, cursor);
  const total = countOwnIds(normalized);
  const limit = Math.max(0, Math.floor(Number.isFinite(maxIds) ? maxIds : 0));
  if (total <= limit) return { ranges: normalized, cursor, truncated: false };

  let remaining = limit;
  let droppedThrough = cursor;
  const keptDescending: OwnRange[] = [];
  for (let index = normalized.length - 1; index >= 0; index -= 1) {
    const [start, end] = normalized[index];
    const length = end - start + 1;
    if (remaining >= length) {
      keptDescending.push([start, end]);
      remaining -= length;
      continue;
    }
    if (remaining > 0) {
      const keepStart = end - remaining + 1;
      keptDescending.push([keepStart, end]);
      droppedThrough = Math.max(droppedThrough, keepStart - 1);
      remaining = 0;
    } else {
      droppedThrough = Math.max(droppedThrough, end);
    }
  }
  return {
    ranges: keptDescending.reverse(),
    // 首次轮询还没建立基线时不能借容量恢复提前写游标，否则会绕过“首次只记录游标”。
    cursor: cursor > 0 ? Math.max(cursor, droppedThrough) : 0,
    truncated: true,
  };
}

export function hasOwnId(ranges: OwnRange[], id: number): boolean {
  return ranges.some(([start, end]) => id >= start && id <= end);
}

export function countOwnIds(ranges: OwnRange[]): number {
  return ranges.reduce((sum, [start, end]) => sum + Math.max(0, end - start + 1), 0);
}

export type TriggerMessageAction = "skip-own" | "skip-legacy-marker" | "parse";

/**
 * 一条控制会话消息该怎么处理。
 *
 * @param ownKeyPresent ownMsgs 键是否存在（键缺失 = 升级前历史消息，走首字符兜底）
 */
export function decideTriggerMessage(input: {
  out: boolean;
  id: number;
  ownKeyPresent: boolean;
  ranges: OwnRange[];
  isOwnReplyMarker: boolean;
}): TriggerMessageAction {
  if (!input.out) return "parse";
  if (hasOwnId(input.ranges, input.id)) return "skip-own";
  if (!input.ownKeyPresent && input.isOwnReplyMarker) return "skip-legacy-marker";
  return "parse";
}

/** 待核对记录（发送抛错拿不到 id 时留下，下次拉取按文本+时间窗补登记） */
export interface PendingOwnMessage {
  text: string;
  at: number;
}

/** 文本规范化：trim + 折叠空白 + 截 80 字 */
export function normalizePendingText(text: string): string {
  return String(text ?? "")
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, 80);
}

export const PENDING_OWN_TTL_MS = 10 * 60_000;
export const PENDING_OWN_MAX = 20;

/** 记录一条待核对（超出上限时丢最旧的） */
export function addPendingOwn(list: PendingOwnMessage[], text: string, at: number): PendingOwnMessage[] {
  const next = [...list, { text: normalizePendingText(text), at }].filter((item) => item.text);
  return next.slice(-PENDING_OWN_MAX);
}

/** 清理超过 TTL 的待核对记录 */
export function prunePendingOwn(list: PendingOwnMessage[], now: number): PendingOwnMessage[] {
  return list.filter((item) => now - item.at <= PENDING_OWN_TTL_MS);
}

/**
 * 用新拉取的 out 消息核对待记录：按 id 升序、时间窗内、规范化文本相同 → 认领并登记。
 * 多条相同文本按顺序一次性消费（每条 pending 最多认领一条消息）。
 */
export function reconcilePendingOwn(
  pending: PendingOwnMessage[],
  outMessages: Array<{ id: number; text: string; at?: number }>,
  now: number,
): { matchedIds: number[]; remaining: PendingOwnMessage[] } {
  const queue = prunePendingOwn(pending, now);
  const matchedIds: number[] = [];
  const consumed = new Set<number>();
  const sorted = outMessages.slice().sort((a, b) => a.id - b.id);
  let changed = true;
  while (changed && queue.length) {
    changed = false;
    for (const message of sorted) {
      if (consumed.has(message.id)) continue;
      const text = normalizePendingText(message.text);
      const index = queue.findIndex(
        (item) => item.text === text && (message.at === undefined || Math.abs(message.at - item.at) <= PENDING_OWN_TTL_MS),
      );
      if (index >= 0) {
        matchedIds.push(message.id);
        consumed.add(message.id);
        queue.splice(index, 1);
        changed = true;
      }
    }
  }
  return { matchedIds, remaining: queue };
}

export interface CurrentAccountIdentity {
  id?: string | null;
  username?: string | null;
}

export type ControlChatTarget =
  | "me"
  | {
      id?: unknown;
      username?: string | null;
      kind?: "user" | "chat" | "channel";
    };

function normalizeChatIdentity(value: unknown): string {
  const raw = String(value ?? "").trim();
  const linked = usernameFromLink(raw);
  return String(linked ?? raw)
    .trim()
    .replace(/^@/, "")
    .toLowerCase();
}

function normalizeTargetId(value: unknown, kind?: "user" | "chat" | "channel"): string {
  const raw = String(value ?? "").trim();
  if (/^\d+$/.test(raw)) {
    if (kind === "channel") return `-100${raw}`;
    if (kind === "chat") return `-${raw}`;
  }
  return normalizeChatIdentity(raw);
}

/**
 * 判断一个发送目标是否就是当前控制会话。
 *
 * 控制会话的 `self` / `me` / 当前账号 ID / 当前用户名都指向同一个收藏夹；
 * `controlChat` 显式配置成当前账号时，也必须与 `"me"` 等价。
 */
export function isControlChatTarget(
  controlRef: string | null | undefined,
  target: ControlChatTarget,
  me: CurrentAccountIdentity | null | undefined,
): boolean {
  const ref = normalizeChatIdentity(controlRef);
  const meId = normalizeChatIdentity(me?.id);
  const meUsername = normalizeChatIdentity(me?.username);
  const controlIsSelf =
    !ref ||
    ref === "self" ||
    ref === "me" ||
    Boolean((meId && ref === meId) || (meUsername && ref === meUsername));

  if (target === "me") return controlIsSelf;

  const targetId = normalizeTargetId(target.id, target.kind);
  const targetUsername = normalizeChatIdentity(target.username);
  const targetIsSelf =
    targetId === "self" ||
    targetId === "me" ||
    Boolean((meId && targetId === meId) || (meUsername && targetUsername === meUsername));
  if (controlIsSelf) return targetIsSelf;
  return Boolean((targetId && targetId === ref) || (targetUsername && targetUsername === ref));
}
