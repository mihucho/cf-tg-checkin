/**
 * 关键词监控转发：规则模型、关键词/正则匹配、轮询游标、限额、静默时段与命中状态机。
 *
 * 纯函数集中在这里便于单测；SQL 读写封装在 `Store`（db.ts），
 * HTTP 路由与 Telegram 端口编排在 `agent.ts`。
 *
 * 关键约束：
 *  - 来源只允许频道/群组，不允许私聊、控制会话、收藏夹或转发目标自身；
 *  - 首次/停用后重新启用先建基线（不回放历史）；
 *  - 轮询按 `minId + offsetId` 从旧到新回溯翻页，单轮最多回看 500 条、处理 50 条；
 *  - 命中先落库 `pending` → 转发前 `sending` → 成功 `confirmed`；遗留 `sending` 标 `uncertain`
 *    不自动重转，崩溃遗留 `pending` 可安全重试；
 *  - 静默时段只记录不转发不通知，按 `Settings.timezone` 计算并支持跨午夜；
 *  - FloodWait 整轮跳过并写 `backoff_until`。
 */
import type { LogEntry, Target } from "./types";
import type { LogInput } from "./log";
import { redactTarget } from "./settings";
import { localParts } from "./schedule/time";
import {
  hasOwnId,
  isControlChatTarget,
  type CurrentAccountIdentity,
  type OwnRange,
} from "./ownMessages";
import { validateSafeRegex } from "./metrics";
import { MIN_RPC_BUDGET_MS, isBudgetExhaustedError } from "./telegram/deadline";
import { errorMessage, isConnectionError } from "./telegram/client";
import { buildMonitorAutoPauseContent, buildMonitorHitContent } from "./notify/content";
import type { DigestCard } from "./notify/digest";
import type { NotifyTone } from "./notify/events";

export const MAX_MONITORS = 10;
export const MIN_POLL_MINUTES = 1;
export const MAX_POLL_MINUTES = 60;
export const DEFAULT_POLL_MINUTES = 5;
export const DEFAULT_DAILY_CAP = 50;
export const MIN_DAILY_CAP = 1;
export const MAX_DAILY_CAP = 500;
export const MAX_MONITOR_NAME = 60;
export const MAX_MONITOR_KEYWORDS = 20;
export const MAX_MONITOR_KEYWORD_LENGTH = 100;
export const MAX_MONITOR_EXCLUDE = 20;
export const MONITOR_PAGE_SIZE = 50;
export const MONITOR_MAX_PAGES = 10;
export const MONITOR_MAX_BACKLOG = MONITOR_PAGE_SIZE * MONITOR_MAX_PAGES;
export const MONITOR_BATCH_PER_ROUND = 50;
export const MONITOR_PENDING_RETRY_BATCH = 20;
/** 1 小时内命中超过这个数自动暂停 */
export const MONITOR_HOURLY_HIT_LIMIT = 100;
export const MONITOR_HOUR_MS = 3_600_000;
/** 命中记录保留 30 天，分批清理 */
export const MONITOR_HIT_RETENTION_MS = 30 * 86_400_000;
export const MONITOR_HIT_PRUNE_BATCH = 200;
/** 单条消息参与匹配的最大字符数（与提取规则输入截断口径一致） */
export const MONITOR_MATCH_TEXT_LIMIT = 4000;
const MONITOR_EXCERPT_LENGTH = 300;
const MONITOR_COPY_MAX = 4000;
const MONITOR_LOG_DETAIL_LIMIT = 500;

export type MonitorMatchMode = "any" | "all";
export type MonitorHitStatus = "pending" | "sending" | "confirmed" | "uncertain";
export type MonitorForwardTo = "self" | Target;

export interface MonitorQuietHours {
  /** 本地小时 0–23（含） */
  start: number;
  /** 本地小时 0–23（不含，可小于 start 表示跨午夜） */
  end: number;
}

export interface MonitorEditable {
  name: string;
  source: Target;
  include: string[];
  exclude: string[];
  matchMode: MonitorMatchMode;
  useRegex: boolean;
  forwardTo: MonitorForwardTo;
  notify: boolean;
  pollMinutes: number;
  quietHours: MonitorQuietHours | null;
  dailyCap: number;
  enabled: boolean;
}

export interface MonitorRuntime {
  baselinePending: boolean;
  lastMessageId: number | null;
  lastPollAt: number | null;
  nextPollAt: number | null;
  backoffUntil: number | null;
  /** 来源代次：来源修改时递增，命中去重按 (monitor_id, generation, source_msg_id) */
  generation: number;
}

export interface Monitor extends MonitorEditable, MonitorRuntime {
  id: number;
  createdAt: number;
  updatedAt: number;
}

export type MonitorPatch = Partial<Omit<Monitor, "id" | "createdAt" | "updatedAt">>;

export type MonitorInput = MonitorEditable;

export interface MonitorHit {
  id: number;
  monitorId: number;
  sourceMsgId: number;
  generation: number;
  matched: string | null;
  excerpt: string | null;
  status: MonitorHitStatus;
  forwarded: boolean;
  at: number;
  /** 命中时来源快照：来源被修改后仍按原来源重试/手动转发/生成链接 */
  source: Target | null;
  sourceUsername: string | null;
  sourceId: string | null;
  /** 真正发送成功时的本地时间（用于按发送日统计每日上限） */
  forwardedAt: number | null;
}

export interface MonitorMessage {
  id: number;
  message?: string | null;
  out?: boolean;
  senderId?: unknown;
  date?: number;
}

export interface MonitorNormalizeOptions {
  controlChat?: string | null;
  me?: CurrentAccountIdentity | null;
}

export type MonitorNormalizeResult<T> = { ok: true; value: T } | { ok: false; error: string };

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeIdentity(value: unknown): string {
  return String(value ?? "")
    .trim()
    .replace(/^@/, "")
    .toLowerCase();
}

function isSelfTarget(target: Target, me?: CurrentAccountIdentity | null): boolean {
  const id = normalizeIdentity(target.id);
  const username = normalizeIdentity(target.username);
  const meId = normalizeIdentity(me?.id);
  const meUsername = normalizeIdentity(me?.username);
  if (id === "self" || id === "me" || username === "self" || username === "me") return true;
  if (meId && (id === meId || id === `-100${meId}` || id === `-${meId}`)) return true;
  if (meUsername && (username === meUsername || id === meUsername)) return true;
  return false;
}

function samePeer(a: Target, b: Target): boolean {
  const aUser = normalizeIdentity(a.username);
  const bUser = normalizeIdentity(b.username);
  if (aUser && bUser && aUser === bUser) return true;
  const aId = normalizeIdentity(a.id);
  const bId = normalizeIdentity(b.id);
  return Boolean(aId && bId && aId === bId);
}

/** 两个目标是否指向同一个会话（用于 PATCH 判断来源身份是否变化） */
export function sameMonitorTarget(a: Target | null | undefined, b: Target | null | undefined): boolean {
  if (!a || !b) return false;
  return samePeer(a, b);
}

function normalizeTargetField(
  raw: unknown,
  options: { allowKinds: Array<Target["kind"]>; label: string },
): { ok: true; target: Target } | { ok: false; error: string } {
  if (!isObjectRecord(raw)) return { ok: false, error: `${options.label}格式错误` };
  const kindRaw = String(raw.kind ?? "").trim();
  if (!options.allowKinds.includes(kindRaw as Target["kind"])) {
    return {
      ok: false,
      error:
        options.allowKinds.length === 2 && options.allowKinds.includes("channel") && options.allowKinds.includes("chat")
          ? `${options.label}只能是频道或群组，不支持私聊`
          : `${options.label}类型不合法`,
    };
  }
  const kind = kindRaw as Target["kind"];
  // 客户端传入的 accessHash 一律丢弃；只有服务端解析结果或已保存的旧值才能写入
  const username = String(raw.username ?? "")
    .trim()
    .replace(/^@/, "")
    .slice(0, 80);
  const id = String(raw.id ?? "").trim().slice(0, 100) || (username ? `@${username}` : "");
  if (!id && !username) return { ok: false, error: `${options.label}不能为空` };
  const titleRaw = raw.title;
  const title = typeof titleRaw === "string" ? titleRaw.trim().slice(0, 80) : undefined;
  const peerKindRaw = String(raw.peerKind ?? "");
  const peerKind = ["bot", "user", "group", "channel"].includes(peerKindRaw)
    ? (peerKindRaw as Target["peerKind"])
    : undefined;
  const threadValue = Number(raw.threadId);
  const threadId = Number.isFinite(threadValue) && threadValue > 0 ? Math.floor(threadValue) : undefined;
  return {
    ok: true,
    target: {
      kind,
      id,
      ...(title ? { title } : {}),
      ...(username ? { username } : {}),
      ...(threadId ? { threadId } : {}),
      ...(peerKind ? { peerKind } : {}),
    },
  };
}

function parseForwardTo(raw: unknown): { ok: true; value: MonitorForwardTo } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === "") return { ok: true, value: "self" };
  const options = { allowKinds: ["user", "chat", "channel"] as Array<Target["kind"]>, label: "转发去向" };
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === "self" || trimmed === "me") return { ok: true, value: "self" };
    if (/^-?\d+$/.test(trimmed)) {
      const normalized = normalizeTargetField({ kind: "channel", id: trimmed }, options);
      return normalized.ok ? { ok: true, value: normalized.target } : normalized;
    }
    const usernameMatch = /^(?:https?:\/\/)?(?:t|telegram)\.me\/([A-Za-z0-9_]{3,})(?:[?#].*)?$/i.exec(trimmed);
    const handle = usernameMatch ? usernameMatch[1] : trimmed.replace(/^@/, "");
    if (!/^[A-Za-z0-9_]{3,}$/.test(handle)) return { ok: false, error: "转发去向格式错误" };
    const normalized = normalizeTargetField(
      { kind: "user", id: `@${handle}`, username: handle },
      options,
    );
    return normalized.ok ? { ok: true, value: normalized.target } : normalized;
  }
  const result = normalizeTargetField(raw, options);
  return result.ok ? { ok: true, value: result.target } : result;
}

function normalizeKeywords(
  raw: unknown,
  label: string,
  useRegex: boolean,
  required: boolean,
): { ok: true; list: string[] } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    if (required) return { ok: false, error: `${label}不能为空` };
    return { ok: true, list: [] };
  }
  if (!Array.isArray(raw)) return { ok: false, error: `${label}格式错误` };
  const limit = label === "排除词" ? MAX_MONITOR_EXCLUDE : MAX_MONITOR_KEYWORDS;
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string" && typeof item !== "number") continue;
    const value = String(item).trim();
    if (!value) continue;
    if (value.length > MAX_MONITOR_KEYWORD_LENGTH) {
      return { ok: false, error: `${label}「${value.slice(0, 12)}…」过长（最多 ${MAX_MONITOR_KEYWORD_LENGTH} 字符）` };
    }
    if (useRegex) {
      // 当前不建模正则 flags：显式拒绝 /.../flags（以及 /.../ 包裹），避免被当成字面量
      const literalForm = /^\/([\s\S]+)\/([A-Za-z]*)$/.exec(value);
      if (literalForm) {
        return {
          ok: false,
          error: `${label}正则「${value.slice(0, 20)}」不支持 /pattern${
            literalForm[2] ? `/${literalForm[2]}` : "/"
          } 写法（不建模 flags），请直接填写正则内容`,
        };
      }
      const validated = validateSafeRegex(value, { requireCapturingGroup: false });
      if (!validated.ok) return { ok: false, error: `${label}正则「${value.slice(0, 20)}」：${validated.error}` };
    }
    if (seen.has(value)) continue;
    seen.add(value);
    result.push(value);
    if (result.length > limit) return { ok: false, error: `${label}最多 ${limit} 条` };
  }
  if (required && !result.length) return { ok: false, error: `${label}不能为空` };
  return { ok: true, list: result };
}

function normalizeQuietHours(
  raw: unknown,
): { ok: true; value: MonitorQuietHours | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === false || raw === "") return { ok: true, value: null };
  if (!isObjectRecord(raw)) return { ok: false, error: "静默时段格式错误" };
  const start = Number(raw.start);
  const end = Number(raw.end);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > 23 || end < 0 || end > 23) {
    return { ok: false, error: "静默时段需为 0–23 点" };
  }
  return { ok: true, value: { start, end } };
}

function normalizeInteger(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  label: string,
): { ok: true; value: number } | { ok: false; error: string } {
  if (value === undefined || value === null || value === "") return { ok: true, value: fallback };
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    return { ok: false, error: `${label}需为 ${min}–${max} 的整数` };
  }
  return { ok: true, value: parsed };
}

/**
 * 目标级回环校验（来源/转发去向 vs 控制会话、收藏夹/当前账号、彼此相同）。
 * 解析出数字 id / username 后也要再调用一次，避免只靠解析前的写法绕过。
 */
export function validateMonitorTargets(
  source: Target,
  forwardTo: MonitorForwardTo,
  options: MonitorNormalizeOptions = {},
): string | null {
  if (isSelfTarget(source, options.me)) {
    return "来源不能是收藏夹或当前账号私聊";
  }
  if (
    isControlChatTarget(
      options.controlChat || "self",
      {
        id: source.id,
        username: source.username ?? null,
        kind: source.kind === "channel" || source.kind === "chat" ? source.kind : "user",
      },
      options.me,
    )
  ) {
    return "来源不能是控制会话";
  }
  if (typeof forwardTo !== "string") {
    if (samePeer(source, forwardTo)) return "来源和转发去向不能是同一个会话";
    if (isSelfTarget(forwardTo, options.me)) {
      return "转发到收藏夹请使用「收藏夹」选项";
    }
    if (isControlChatTarget(options.controlChat || "self", forwardTo, options.me)) {
      return "转发去向不能是控制会话";
    }
  }
  return null;
}

function validateMonitorFields(
  raw: Record<string, unknown>,
  options: MonitorNormalizeOptions,
): MonitorNormalizeResult<MonitorInput> {
  const name = typeof raw.name === "string" ? raw.name.trim().slice(0, MAX_MONITOR_NAME) : "";
  if (!name) return { ok: false, error: "请填写监控名称" };

  const sourceResult = normalizeTargetField(raw.source, {
    allowKinds: ["channel", "chat"],
    label: "来源",
  });
  if (!sourceResult.ok) return sourceResult;
  const source = sourceResult.target;

  const forwardResult = parseForwardTo(raw.forwardTo);
  if (!forwardResult.ok) return forwardResult;
  const forwardTo = forwardResult.value;
  const loopError = validateMonitorTargets(source, forwardTo, options);
  if (loopError) return { ok: false, error: loopError };

  const matchModeRaw = String(raw.matchMode ?? "any");
  if (matchModeRaw !== "any" && matchModeRaw !== "all") return { ok: false, error: "匹配模式只能是 any 或 all" };
  const matchMode = matchModeRaw as MonitorMatchMode;
  const useRegex = raw.useRegex === true;
  const includeResult = normalizeKeywords(raw.include, "关键词", useRegex, true);
  if (!includeResult.ok) return includeResult;
  const excludeResult = normalizeKeywords(raw.exclude, "排除词", useRegex, false);
  if (!excludeResult.ok) return excludeResult;

  const pollResult = normalizeInteger(raw.pollMinutes, DEFAULT_POLL_MINUTES, MIN_POLL_MINUTES, MAX_POLL_MINUTES, "轮询间隔");
  if (!pollResult.ok) return pollResult;
  const capResult = normalizeInteger(raw.dailyCap, DEFAULT_DAILY_CAP, MIN_DAILY_CAP, MAX_DAILY_CAP, "每日转发上限");
  if (!capResult.ok) return capResult;
  const quietResult = normalizeQuietHours(raw.quietHours);
  if (!quietResult.ok) return quietResult;

  const notify = raw.notify === undefined ? true : raw.notify !== false;
  const enabled = raw.enabled === undefined ? true : raw.enabled !== false;

  return {
    ok: true,
    value: {
      name,
      source,
      include: includeResult.list,
      exclude: excludeResult.list,
      matchMode,
      useRegex,
      forwardTo,
      notify,
      pollMinutes: pollResult.value,
      quietHours: quietResult.value,
      dailyCap: capResult.value,
      enabled,
    },
  };
}

/** 规范化新建监控输入；任何越界/非法输入直接拒绝 */
export function normalizeMonitorInput(
  input: unknown,
  options: MonitorNormalizeOptions = {},
): MonitorNormalizeResult<MonitorInput> {
  if (!isObjectRecord(input)) return { ok: false, error: "请求体必须是对象" };
  return validateMonitorFields(input, options);
}

const MONITOR_PATCH_KEYS = new Set([
  "name",
  "source",
  "include",
  "exclude",
  "matchMode",
  "useRegex",
  "forwardTo",
  "notify",
  "pollMinutes",
  "quietHours",
  "dailyCap",
  "enabled",
]);

function mergeSameTargetMeta(current: Target, incoming: Target): Target {
  const threadId = incoming.threadId ?? current.threadId;
  const id = /^-?\d+$/.test(current.id)
    ? current.id
    : /^-?\d+$/.test(incoming.id)
      ? incoming.id
      : current.id || incoming.id;
  return {
    ...incoming,
    kind: current.kind,
    id,
    title: incoming.title ?? current.title,
    username: current.username ?? incoming.username,
    ...(current.accessHash ? { accessHash: current.accessHash } : {}),
    ...(current.peerKind ? { peerKind: current.peerKind } : {}),
    ...(threadId ? { threadId } : {}),
  };
}

/**
 * 规范化 PATCH：只接受字段白名单；目标身份未变时保留服务端隐藏元数据与规范 id。
 */
export function normalizeMonitorPatch(
  input: unknown,
  current: Monitor,
  options: MonitorNormalizeOptions = {},
): MonitorNormalizeResult<MonitorPatch> {
  if (!isObjectRecord(input)) return { ok: false, error: "请求体必须是对象" };
  const candidate: Record<string, unknown> = {
    name: current.name,
    source: current.source,
    include: current.include,
    exclude: current.exclude,
    matchMode: current.matchMode,
    useRegex: current.useRegex,
    forwardTo: current.forwardTo,
    notify: current.notify,
    pollMinutes: current.pollMinutes,
    quietHours: current.quietHours,
    dailyCap: current.dailyCap,
    enabled: current.enabled,
  };
  for (const key of MONITOR_PATCH_KEYS) {
    if (input[key] !== undefined) candidate[key] = input[key];
  }
  const validated = validateMonitorFields(candidate, options);
  if (!validated.ok) return validated;
  const value = validated.value;

  // 身份未变时保留服务端规范 id / 隐藏元数据；客户端只回传脱敏后的目标
  if (input.source !== undefined && samePeer(current.source, value.source)) {
    value.source = mergeSameTargetMeta(current.source, value.source);
  }
  if (typeof value.forwardTo !== "string" && typeof current.forwardTo !== "string") {
    if (samePeer(current.forwardTo, value.forwardTo)) {
      value.forwardTo = mergeSameTargetMeta(current.forwardTo, value.forwardTo);
    }
  }
  // 合并后可能补回了服务端规范 id（例如 @username -> -100...），需再次做回环校验
  const loopError = validateMonitorTargets(value.source, value.forwardTo, options);
  if (loopError) return { ok: false, error: loopError };

  const patch: MonitorPatch = {};
  const includeChanged = input.include !== undefined;
  const excludeChanged = input.exclude !== undefined;
  const useRegexChanged = input.useRegex !== undefined;
  const matchModeChanged = input.matchMode !== undefined;
  const quietChanged = input.quietHours !== undefined;
  if (input.name !== undefined) patch.name = value.name;
  if (input.source !== undefined) patch.source = value.source;
  if (includeChanged) patch.include = value.include;
  if (excludeChanged) patch.exclude = value.exclude;
  if (matchModeChanged) patch.matchMode = value.matchMode;
  if (useRegexChanged) patch.useRegex = value.useRegex;
  if (input.forwardTo !== undefined) patch.forwardTo = value.forwardTo;
  if (input.notify !== undefined) patch.notify = value.notify;
  if (input.pollMinutes !== undefined) patch.pollMinutes = value.pollMinutes;
  if (quietChanged) patch.quietHours = value.quietHours;
  if (input.dailyCap !== undefined) patch.dailyCap = value.dailyCap;
  if (input.enabled !== undefined) patch.enabled = value.enabled;
  return { ok: true, value: patch };
}

/** 对外输出：去掉 source / forwardTo 的 accessHash */
export function publicMonitorTarget<T extends MonitorForwardTo>(value: T): T {
  if (typeof value === "string") return value;
  return redactTarget(value) as T;
}

export function publicMonitorTargets(monitor: Monitor): Pick<Monitor, "source" | "forwardTo"> {
  return {
    source: redactTarget(monitor.source),
    forwardTo: publicMonitorTarget(monitor.forwardTo),
  };
}

/* ------------------------------ 匹配与时间 ------------------------------ */

export interface MonitorMatchResult {
  matched: boolean;
  terms: string[];
}

function testTerm(term: string, text: string, lowerText: string, useRegex: boolean): boolean {
  if (!useRegex) {
    const normalizedTerm = term.normalize("NFKC").toLowerCase();
    return lowerText.includes(normalizedTerm);
  }
  try {
    return new RegExp(term).test(text);
  } catch {
    return false;
  }
}

/** 按关键词/排除词/any-all/正则判定一条消息是否命中；普通关键词做 Unicode NFKC 规范化，正则保留显式语义 */
export function matchMonitorText(
  monitor: Pick<Monitor, "include" | "exclude" | "matchMode" | "useRegex">,
  text: string,
): MonitorMatchResult {
  const rawInput = String(text ?? "").slice(0, MONITOR_MATCH_TEXT_LIMIT);
  const input = monitor.useRegex ? rawInput : rawInput.normalize("NFKC");
  const lower = input.toLowerCase();
  const hitTerms = monitor.include.filter((term) => testTerm(term, input, lower, monitor.useRegex));
  const matched = monitor.matchMode === "all" ? hitTerms.length === monitor.include.length : hitTerms.length > 0;
  if (!matched) return { matched: false, terms: [] };
  const excluded = monitor.exclude.some((term) => testTerm(term, input, lower, monitor.useRegex));
  if (excluded) return { matched: false, terms: [] };
  return { matched: true, terms: hitTerms };
}

/** 静默时段：按本地小时判断，支持跨午夜（如 22 → 7） */
export function isQuietHours(
  quiet: MonitorQuietHours | null | undefined,
  now: number,
  timezone: number,
): boolean {
  if (!quiet) return false;
  if (quiet.start === quiet.end) return false;
  const { hour } = localParts(now, timezone);
  if (quiet.start < quiet.end) return hour >= quiet.start && hour < quiet.end;
  return hour >= quiet.start || hour < quiet.end;
}

/** 从 teleproto 的风暴等待错误里取秒数；不是 FloodWait 返回 null */
export function detectFloodWaitSeconds(error: unknown): number | null {
  if (error && typeof error === "object") {
    const seconds = Number((error as { seconds?: unknown }).seconds);
    if (Number.isFinite(seconds) && seconds > 0) return Math.max(1, Math.round(seconds));
  }
  const rawMessage =
    error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string"
      ? (error as { message: string }).message
      : "";
  const text = [errorMessage(error), rawMessage, typeof error === "string" ? error : ""].join(" ");
  const match =
    /FLOOD_(?:PREMIUM_)?WAIT_(\d+)/i.exec(text) ??
    /(?:please wait|wait of|flood wait[^0-9]*)\s*(\d+)\s*seconds?/i.exec(text) ??
    /flood wait[^0-9]*(\d+)/i.exec(text);
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : 1;
}

/** 来源禁止转发（受保护内容/关闭转发）——此时降级为复制文本 + 原消息链接 */
export function isForwardRestrictedError(error: unknown): boolean {
  const message = errorMessage(error);
  return /CHAT_FORWARDS_RESTRICTED|FORWARDS_RESTRICTED|FORWARD_RESTRICTED|CANNOT_FORWARD|NOFORWARDS|noforwards|protected content|can't forward|cannot forward/i.test(
    message,
  );
}

/** 构造原消息链接（公开频道用用户名，私有会话用 t.me/c/...） */
export function monitorMessageLink(source: Target, messageId: number): string {
  const username = normalizeIdentity(source.username);
  if (username && /^[a-z0-9_]{3,}$/.test(username)) return `https://t.me/${username}/${messageId}`;
  const digits = String(source.id ?? "").replace(/^-100/, "").replace(/^-/, "");
  if (/^\d+$/.test(digits)) return `https://t.me/c/${digits}/${messageId}`;
  return "";
}

function buildCopyText(text: string, link: string): string {
  const body = String(text ?? "").trim();
  const suffix = link ? `\n\n原消息：${link}` : "";
  const maxBody = Math.max(0, MONITOR_COPY_MAX - suffix.length);
  const clipped = body.length > maxBody ? body.slice(0, maxBody).trimEnd() : body;
  return `${clipped}${suffix}`.trim();
}

function senderIdString(message: MonitorMessage): string {
  const raw = message.senderId as unknown;
  if (raw === null || raw === undefined) return "";
  if (typeof raw === "number" || typeof raw === "string" || typeof raw === "bigint") return String(raw);
  if (typeof raw === "object") {
    const value = raw as { userId?: unknown; channelId?: unknown; chatId?: unknown; id?: unknown };
    const picked = value.userId ?? value.channelId ?? value.chatId ?? value.id;
    if (picked !== undefined && picked !== null) return String(picked);
  }
  return "";
}

function isOwnSourceMessage(message: MonitorMessage, meId: string | null, ownRanges: OwnRange[]): boolean {
  if (message.out === true) return true;
  if (ownRanges.length && hasOwnId(ownRanges, message.id)) return true;
  if (!meId) return false;
  const sender = senderIdString(message).replace(/^-100/, "").replace(/^-/, "");
  const mine = String(meId).replace(/^-100/, "").replace(/^-/, "");
  return Boolean(sender && mine && sender === mine);
}

/* ------------------------------ 轮询编排 ------------------------------ */

export interface MonitorSentResult {
  messageId: number | null;
}

export interface MonitorResolvedTargets {
  source: Target;
  forwardTo: MonitorForwardTo;
}

export interface MonitorTelegramPort {
  /** 轮询前解析并校验来源/转发去向，返回规范化的数字 id / username / accessHash */
  verifyTargets?(
    source: Target,
    forwardTo: MonitorForwardTo,
  ): Promise<MonitorResolvedTargets>;
  fetchHistory(
    source: Target,
    params: { minId: number; offsetId: number; limit: number },
  ): Promise<MonitorMessage[]>;
  forward(source: Target, dest: MonitorForwardTo, messageId: number): Promise<MonitorSentResult>;
  sendText(dest: MonitorForwardTo, text: string): Promise<MonitorSentResult>;
  fetchMessage?(source: Target, messageId: number): Promise<MonitorMessage | null>;
}

export interface MonitorStoreLike {
  getMonitor(id: number): Monitor | null;
  updateMonitor(id: number, patch: MonitorPatch, now: number): Monitor | null;
  pauseMonitor(id: number, now: number): void;
  insertMonitorHit(entry: {
    monitorId: number;
    sourceMsgId: number;
    generation?: number;
    source?: Target | null;
    matched: string | null;
    excerpt: string | null;
    at: number;
  }): { hit: MonitorHit; created: boolean };
  markStaleMonitorSendingUncertain(monitorId: number): number;
  listPendingMonitorHits(monitorId: number, limit: number): MonitorHit[];
  markMonitorHitSending(hitId: number): void;
  markMonitorHitConfirmed(hitId: number, forwarded: 0 | 1): void;
  markMonitorHitPending(hitId: number): void;
  markMonitorHitUncertain(hitId: number): void;
  countMonitorHitsSince(monitorId: number, since: number): number;
  countMonitorForwardedSince(monitorId: number, since: number): number;
  /** 原子占一个当日转发名额：成功时把命中置 sending 并写 forwarded_at */
  claimMonitorForward?(
    hitId: number,
    monitorId: number,
    dailyCap: number,
    now: number,
    timezone: number,
  ): boolean;
  countMonitorForwardedBetween?(monitorId: number, from: number, to: number): number;
  finalizePendingMonitorHits?(monitorId: number): number;
  getMonitorCooldownUntil?(): number | null;
  setMonitorCooldown?(until: number): void;
  addLog(entry: LogInput): LogEntry;
}

export interface MonitorNotifyPayload {
  title: string;
  text: string;
  card?: DigestCard;
  tone?: NotifyTone;
}

export interface MonitorNotifyOptions {
  subjectKey: string;
  force?: boolean;
  deadline?: number;
}

export interface MonitorPollDeps {
  store: MonitorStoreLike;
  now: () => number;
  timezone: number;
  port: MonitorTelegramPort;
  deadline: number;
  /** 当前账号 id：用于跳过自己发的消息 */
  meId?: string | null;
  /** 当前账号身份（轮询前回环复查用） */
  me?: CurrentAccountIdentity | null;
  /** 当前控制会话（轮询前回环复查用） */
  controlChat?: string | null;
  /** 来源会话里已登记的自身消息区间（复用 ownMessages） */
  ownRanges?: (monitor: Monitor) => OwnRange[];
  /** 发现自己发的消息时登记回来源会话维度自身消息表 */
  onOwnMessage?: (monitor: Monitor, messageId: number) => void;
  notify?: (
    monitor: Monitor,
    payload: MonitorNotifyPayload,
    options: MonitorNotifyOptions,
  ) => Promise<boolean>;
  onForwarded?: (monitor: Monitor, dest: MonitorForwardTo, messageId: number | null) => void;
  logs?: string[];
}

export interface MonitorDeliverResult {
  status: MonitorHitStatus;
  forwarded: boolean;
  via?: "forward" | "copy";
  sentMessageId?: number | null;
  error?: string;
  floodWaitSeconds?: number;
  connectionError?: unknown;
  /** 达到每日转发上限（按发送时本地日统计），本次未发送 */
  limitReached?: boolean;
  /** 预算不足，RPC 未启动；命中已恢复发送前状态，留待下一轮 */
  deferred?: boolean;
}

export interface MonitorDeliveryDeps {
  store: MonitorStoreLike;
  port: MonitorTelegramPort;
  now: () => number;
  timezone?: number;
  onForwarded?: MonitorPollDeps["onForwarded"];
}

function addLog(
  deps: Pick<MonitorPollDeps, "store">,
  monitor: Monitor,
  at: number,
  ok: boolean,
  level: "info" | "warn" | "error",
  message: string,
  detail?: string | null,
): void {
  deps.store.addLog({
    taskName: monitor.name,
    at,
    ok,
    level,
    message,
    detail: detail ? detail.slice(0, MONITOR_LOG_DETAIL_LIMIT) : null,
    source: "monitor",
  });
}

/**
 * 尝试发送一条命中：pending → sending → confirmed；业务失败/中断标 uncertain。
 * FloodWait 时回退为 pending（未发出），调用方负责写 backoff。
 */
export async function deliverMonitorHit(
  monitor: Monitor,
  hit: MonitorHit,
  text: string,
  deps: MonitorDeliveryDeps,
): Promise<MonitorDeliverResult> {
  const store = deps.store;
  const now = deps.now();
  const timezone = deps.timezone ?? 8;
  const source = hit.source ?? monitor.source;
  const dest = monitor.forwardTo;
  const restoreStatus: MonitorHitStatus = hit.status === "uncertain" ? "uncertain" : "pending";
  const restoreUnsent = () => {
    if (restoreStatus === "uncertain") store.markMonitorHitUncertain(hit.id);
    else store.markMonitorHitPending(hit.id);
  };
  const claimed = store.claimMonitorForward
    ? store.claimMonitorForward(hit.id, monitor.id, monitor.dailyCap, now, timezone)
    : (store.markMonitorHitSending(hit.id), true);
  if (!claimed) {
    return { status: hit.status, forwarded: false, limitReached: true };
  }
  try {
    const sent = await deps.port.forward(source, dest, hit.sourceMsgId);
    store.markMonitorHitConfirmed(hit.id, 1);
    deps.onForwarded?.(monitor, dest, sent.messageId ?? null);
    return { status: "confirmed", forwarded: true, via: "forward", sentMessageId: sent.messageId ?? null };
  } catch (forwardError) {
    if (isBudgetExhaustedError(forwardError)) {
      restoreUnsent();
      return {
        status: restoreStatus,
        forwarded: false,
        error: errorMessage(forwardError),
        deferred: true,
      };
    }
    const floodSeconds = detectFloodWaitSeconds(forwardError);
    if (floodSeconds !== null) {
      store.markMonitorHitPending(hit.id);
      return {
        status: "pending",
        forwarded: false,
        error: errorMessage(forwardError),
        floodWaitSeconds: floodSeconds,
      };
    }
    if (isForwardRestrictedError(forwardError)) {
      const link = monitorMessageLink(source, hit.sourceMsgId);
      const copy = buildCopyText(text || hit.excerpt || "", link);
      try {
        const sent = await deps.port.sendText(dest, copy);
        store.markMonitorHitConfirmed(hit.id, 1);
        deps.onForwarded?.(monitor, dest, sent.messageId ?? null);
        return { status: "confirmed", forwarded: true, via: "copy", sentMessageId: sent.messageId ?? null };
      } catch (copyError) {
        if (isBudgetExhaustedError(copyError)) {
          restoreUnsent();
          return {
            status: restoreStatus,
            forwarded: false,
            error: errorMessage(copyError),
            deferred: true,
          };
        }
        const copyFlood = detectFloodWaitSeconds(copyError);
        if (copyFlood !== null) {
          store.markMonitorHitPending(hit.id);
          return {
            status: "pending",
            forwarded: false,
            error: errorMessage(copyError),
            floodWaitSeconds: copyFlood,
          };
        }
        store.markMonitorHitUncertain(hit.id);
        return {
          status: "uncertain",
          forwarded: false,
          error: errorMessage(copyError),
          ...(isConnectionError(copyError) ? { connectionError: copyError } : {}),
        };
      }
    }
    store.markMonitorHitUncertain(hit.id);
    return {
      status: "uncertain",
      forwarded: false,
      error: errorMessage(forwardError),
      ...(isConnectionError(forwardError) ? { connectionError: forwardError } : {}),
    };
  }
}

function sourceLabel(source: Target): string {
  return source.username ? `@${source.username}` : source.title || source.id;
}

function forwardDestinationLabel(dest: MonitorForwardTo): string {
  if (dest === "self") return "收藏夹";
  return dest.username ? `@${dest.username}` : dest.title || dest.id || "指定会话";
}

function formatHitNotify(monitor: Monitor, hit: MonitorHit, result: MonitorDeliverResult, terms: string[]): MonitorNotifyPayload {
  const source = hit.source ?? monitor.source;
  const content = buildMonitorHitContent({
    monitorName: monitor.name,
    source: sourceLabel(source),
    terms,
    excerpt: hit.excerpt || "",
    link: monitorMessageLink(source, hit.sourceMsgId),
    destination: forwardDestinationLabel(monitor.forwardTo),
    delivery: result,
  });
  return { ...content };
}

async function notifyHit(
  monitor: Monitor,
  hit: MonitorHit,
  result: MonitorDeliverResult,
  terms: string[],
  deps: MonitorPollDeps,
): Promise<void> {
  if (!monitor.notify || !deps.notify) return;
  try {
    await deps.notify(monitor, formatHitNotify(monitor, hit, result, terms), {
      subjectKey: `monitor:${monitor.id}`,
      deadline: deps.deadline,
    });
  } catch {
    /* 通知失败不影响转发 */
  }
}

async function notifyAutoPause(monitor: Monitor, deps: MonitorPollDeps): Promise<void> {
  if (!deps.notify) return;
  try {
    const content = buildMonitorAutoPauseContent(monitor.name);
    await deps.notify(
      monitor,
      { ...content },
      { subjectKey: `monitor:${monitor.id}`, force: true, deadline: deps.deadline },
    );
  } catch {
    /* 通知失败不影响暂停 */
  }
}

export interface MonitorPollResult {
  monitorId: number;
  baseline: boolean;
  fetched: number;
  processed: number;
  hits: number;
  forwarded: number;
  uncertain: number;
  paused: boolean;
  flooded: boolean;
  deferred: boolean;
  connectionError?: unknown;
}

function emptyPollResult(monitorId: number): MonitorPollResult {
  return {
    monitorId,
    baseline: false,
    fetched: 0,
    processed: 0,
    hits: 0,
    forwarded: 0,
    uncertain: 0,
    paused: false,
    flooded: false,
    deferred: false,
  };
}

function nextPollAfter(monitor: Monitor, now: number): number {
  return now + Math.max(1, monitor.pollMinutes) * 60_000;
}

function registerFlood(monitor: Monitor, seconds: number, deps: MonitorPollDeps): number {
  const now = deps.now();
  const until = now + Math.max(1, seconds) * 1000;
  deps.store.updateMonitor(monitor.id, { backoffUntil: until, lastPollAt: now }, now);
  // 账号级监控冷却：FloodWait 是账号级的，其余监控和手动执行同步等待到冷却结束
  deps.store.setMonitorCooldown?.(until);
  addLog(
    deps,
    monitor,
    now,
    true,
    "warn",
    `监控「${monitor.name}」触发 FloodWait，跳过本轮并退避 ${seconds} 秒`,
    `账号级监控冷却到 ${new Date(until).toISOString()}`,
  );
  deps.logs?.push(`监控「${monitor.name}」FloodWait ${seconds} 秒，跳过本轮`);
  return until;
}

function monitorCooldownActive(store: MonitorStoreLike, now: number): boolean {
  const until = store.getMonitorCooldownUntil?.() ?? 0;
  return until > now;
}

async function establishBaseline(monitor: Monitor, deps: MonitorPollDeps, result: MonitorPollResult): Promise<MonitorPollResult> {
  if (deps.deadline - deps.now() < MIN_RPC_BUDGET_MS) {
    result.deferred = true;
    return result;
  }
  const batch = await deps.port.fetchHistory(monitor.source, { minId: 0, offsetId: 0, limit: 1 });
  const topId = Array.isArray(batch) && batch.length
    ? batch.reduce((max, item) => (Number.isFinite(item.id) && item.id > max ? item.id : max), 0)
    : 0;
  const now = deps.now();
  deps.store.updateMonitor(
    monitor.id,
    {
      baselinePending: false,
      lastMessageId: topId,
      lastPollAt: now,
      nextPollAt: nextPollAfter(monitor, now),
      backoffUntil: null,
    },
    now,
  );
  addLog(
    deps,
    monitor,
     now,
    true,
    "info",
    `监控「${monitor.name}」已建立基线：从消息 #${topId} 之后开始监听`,
    "首次启用或重新启用不回放历史消息",
  );
  result.baseline = true;
  return result;
}

async function pollOne(monitor: Monitor, deps: MonitorPollDeps): Promise<MonitorPollResult> {
  const result = emptyPollResult(monitor.id);
  const store = deps.store;

  if (monitor.baselinePending || monitor.lastMessageId === null) {
    return await establishBaseline(monitor, deps, result);
  }

  const now0 = deps.now();
  const ownRanges = deps.ownRanges?.(monitor) ?? [];
  const meId = deps.meId ?? null;

  // 崩溃遗留：sending 视为 uncertain，绝不自动重转
  const stale = store.markStaleMonitorSendingUncertain(monitor.id);
  if (stale > 0) {
    addLog(
      deps,
      monitor,
      now0,
      true,
      "warn",
      `监控「${monitor.name}」发现 ${stale} 条发送中断的命中，已标记为待核对`,
      "不会自动重转；可在命中记录里手动转发或忽略",
    );
  }

  // 崩溃遗留 pending：安全重试（使用命中时来源快照，来源被改也不串）
  const pendingHits = store.listPendingMonitorHits(monitor.id, MONITOR_PENDING_RETRY_BATCH);
  for (const hit of pendingHits) {
    if (deps.deadline - deps.now() < MIN_RPC_BUDGET_MS) {
      result.deferred = true;
      break;
    }
    if (isQuietHours(monitor.quietHours, deps.now(), deps.timezone)) continue;
    const hitSource = hit.source ?? monitor.source;
    const loopError = validateMonitorTargets(hitSource, monitor.forwardTo, {
      controlChat: deps.controlChat,
      me: deps.me ?? (deps.meId ? { id: deps.meId } : null),
    });
    if (loopError) {
      store.markMonitorHitUncertain(hit.id);
      addLog(
        deps,
        monitor,
        deps.now(),
        false,
        "warn",
        `监控「${monitor.name}」补发命中 #${hit.sourceMsgId} 前回环校验失败，已转待核对：${loopError}`,
        "使用命中来源快照与当前控制会话/转发去向重新校验；已禁止自动转发，可在修复配置后手动转发或忽略",
      );
      continue;
    }
    let text = hit.excerpt ?? "";
    if (deps.port.fetchMessage) {
      try {
        const original = await deps.port.fetchMessage(hitSource, hit.sourceMsgId);
        if (original?.message) text = original.message;
      } catch (error) {
        const floodSeconds = detectFloodWaitSeconds(error);
        if (floodSeconds !== null) {
          registerFlood(monitor, floodSeconds, deps);
          result.flooded = true;
          return result;
        }
        if (isConnectionError(error)) {
          result.connectionError = error;
          return result;
        }
      }
    }
    const delivered = await deliverMonitorHit(monitor, hit, text, {
      store,
      port: deps.port,
      now: deps.now,
      timezone: deps.timezone,
      onForwarded: deps.onForwarded,
    });
    if (delivered.deferred) {
      result.deferred = true;
      return result;
    }
    if (delivered.limitReached) break;
    if (delivered.floodWaitSeconds !== undefined) {
      registerFlood(monitor, delivered.floodWaitSeconds, deps);
      result.flooded = true;
      return result;
    }
    if (delivered.connectionError) {
      result.uncertain += delivered.status === "uncertain" ? 1 : 0;
      result.connectionError = delivered.connectionError;
      return result;
    }
    if (delivered.status === "confirmed") {
      result.forwarded += 1;
      const terms = parseMatchedTerms(hit.matched);
      const at = deps.now();
      addLog(
        deps,
        monitor,
        at,
        true,
        "info",
        `监控「${monitor.name}」补发命中 #${hit.sourceMsgId}${delivered.via === "copy" ? "（复制文本）" : ""}`,
        `${hit.excerpt ?? ""}`,
      );
      await notifyHit(monitor, hit, delivered, terms, deps);
    } else if (delivered.status === "uncertain") {
      result.uncertain += 1;
      addLog(
        deps,
        monitor,
        deps.now(),
        false,
        "warn",
        `监控「${monitor.name}」补发命中 #${hit.sourceMsgId} 状态不确定：${(delivered.error ?? "").slice(0, 120)}`,
        "已标记为待核对，不自动重转",
      );
    }
  }
  if (result.deferred || result.connectionError) return result;

  const cursorStart = monitor.lastMessageId ?? 0;
  let offsetId = 0;
  let pages = 0;
  let lastPageSize = 0;
  let reachedCursor = false;
  const collected: MonitorMessage[] = [];
  const seen = new Set<number>();

  while (pages < MONITOR_MAX_PAGES) {
    if (deps.deadline - deps.now() < MIN_RPC_BUDGET_MS) {
      result.deferred = true;
      break;
    }
    const batch = await deps.port.fetchHistory(monitor.source, {
      minId: cursorStart,
      offsetId,
      limit: MONITOR_PAGE_SIZE,
    });
    pages += 1;
    const page = Array.isArray(batch) ? batch : [];
    lastPageSize = page.length;
    if (!page.length) {
      reachedCursor = true;
      break;
    }
    for (const message of page) {
      if (!message || !Number.isFinite(message.id)) continue;
      if (message.id <= cursorStart || seen.has(message.id)) continue;
      seen.add(message.id);
      collected.push(message);
    }
    if (lastPageSize < MONITOR_PAGE_SIZE) {
      reachedCursor = true;
      break;
    }
    const ids = page.map((item) => item.id).filter((id) => Number.isFinite(id));
    const oldest = ids.length ? Math.min(...ids) : cursorStart;
    if (oldest <= cursorStart || oldest <= cursorStart + 1) {
      reachedCursor = true;
      break;
    }
    offsetId = oldest;
  }

  result.fetched = collected.length;
  if (result.deferred) {
    const now = deps.now();
    deps.logs?.push(`监控「${monitor.name}」达到 tick 时间预算，未处理消息留待下一轮`);
    store.updateMonitor(monitor.id, { lastPollAt: now }, now);
    return result;
  }

  const sorted = collected.slice().sort((a, b) => a.id - b.id);
  let currentCursor = cursorStart;
  const backlog = !reachedCursor && pages >= MONITOR_MAX_PAGES && lastPageSize >= MONITOR_PAGE_SIZE;
  if (backlog && sorted.length) {
    const windowOldest = sorted[0].id;
    currentCursor = windowOldest - 1;
    store.updateMonitor(monitor.id, { lastMessageId: currentCursor }, deps.now());
    addLog(
      deps,
      monitor,
      deps.now(),
      true,
      "warn",
      `监控「${monitor.name}」积压超过 500 条，仅处理最近 500 条`,
      `游标从 #${cursorStart} 跳过更早积压到 #${currentCursor}，已回看窗口 #${windowOldest}–#${sorted[sorted.length - 1].id}`,
    );
    deps.logs?.push(`监控「${monitor.name}」积压超过 500 条，仅处理最近 500 条`);
  }

  const round = sorted.slice(0, MONITOR_BATCH_PER_ROUND);
  let processed = 0;
  for (const message of round) {
    if (deps.deadline - deps.now() < MIN_RPC_BUDGET_MS) {
      result.deferred = true;
      break;
    }
    if (message.id <= currentCursor) continue;
    const now = deps.now();
    const text = String(message.message ?? "").slice(0, MONITOR_MATCH_TEXT_LIMIT);
    try {
      if (isOwnSourceMessage(message, meId, ownRanges)) {
        deps.onOwnMessage?.(monitor, message.id);
      } else {
        const match = matchMonitorText(monitor, text);
        if (match.matched) {
          const inserted = store.insertMonitorHit({
            monitorId: monitor.id,
            sourceMsgId: message.id,
            generation: monitor.generation,
            source: monitor.source,
            matched: JSON.stringify(match.terms),
            excerpt: text.slice(0, MONITOR_EXCERPT_LENGTH),
            at: now,
          });
          if (inserted.created) {
            result.hits += 1;
            const hourlyHits = store.countMonitorHitsSince(monitor.id, deps.now() - MONITOR_HOUR_MS);
            if (hourlyHits > MONITOR_HOURLY_HIT_LIMIT) {
              store.pauseMonitor(monitor.id, deps.now());
              store.markMonitorHitConfirmed(inserted.hit.id, 0);
              addLog(
                deps,
                monitor,
                deps.now(),
                false,
                "warn",
                `监控「${monitor.name}」1 小时内命中超过 100 条，已自动暂停`,
                "确认来源内容后重新启用（将重新建立基线）",
              );
              deps.logs?.push(`监控「${monitor.name}」1 小时内命中超过 100 条，已自动暂停`);
              await notifyAutoPause(monitor, deps);
              result.paused = true;
              currentCursor = message.id;
              processed += 1;
              result.processed = processed;
              store.updateMonitor(monitor.id, { lastMessageId: currentCursor }, deps.now());
              return result;
            }
            if (isQuietHours(monitor.quietHours, deps.now(), deps.timezone)) {
              store.markMonitorHitConfirmed(inserted.hit.id, 0);
              addLog(
                deps,
                monitor,
                deps.now(),
                true,
                "info",
                `监控「${monitor.name}」静默时段命中 #${message.id}，仅记录不转发`,
                text.slice(0, MONITOR_EXCERPT_LENGTH),
              );
            } else {
              const delivered = await deliverMonitorHit(monitor, inserted.hit, text, {
                store,
                port: deps.port,
                now: deps.now,
                timezone: deps.timezone,
                onForwarded: deps.onForwarded,
              });
              if (delivered.deferred) {
                result.deferred = true;
                break;
              }
              if (delivered.limitReached) {
                store.markMonitorHitConfirmed(inserted.hit.id, 0);
                addLog(
                  deps,
                  monitor,
                  deps.now(),
                  false,
                  "warn",
                  `监控「${monitor.name}」达到每日转发上限（${monitor.dailyCap}），仅记录不转发`,
                  `消息 #${message.id}`,
                );
              } else if (delivered.floodWaitSeconds !== undefined) {
                registerFlood(monitor, delivered.floodWaitSeconds, deps);
                result.flooded = true;
                currentCursor = message.id;
                processed += 1;
                result.processed = processed;
                store.updateMonitor(monitor.id, { lastMessageId: currentCursor }, deps.now());
                return result;
              } else if (delivered.connectionError) {
                if (delivered.status === "uncertain") result.uncertain += 1;
                result.connectionError = delivered.connectionError;
                currentCursor = message.id;
                processed += 1;
                result.processed = processed;
                store.updateMonitor(monitor.id, { lastMessageId: currentCursor }, deps.now());
                return result;
              } else if (delivered.status === "confirmed") {
                result.forwarded += 1;
                addLog(
                  deps,
                  monitor,
                  deps.now(),
                  true,
                  "info",
                  `监控「${monitor.name}」命中并转发 #${message.id}${delivered.via === "copy" ? "（复制文本）" : ""}`,
                  `关键词：${match.terms.join("、")}\n${text.slice(0, MONITOR_EXCERPT_LENGTH)}`,
                );
                await notifyHit(monitor, inserted.hit, delivered, match.terms, deps);
              } else if (delivered.status === "uncertain") {
                result.uncertain += 1;
                addLog(
                  deps,
                  monitor,
                  deps.now(),
                  false,
                  "warn",
                  `监控「${monitor.name}」转发命中 #${message.id} 状态不确定：${(delivered.error ?? "").slice(0, 120)}`,
                  "已标记为待核对，不自动重转；可在命中记录里手动转发或忽略",
                );
              }
            }
          }
        }
      }
    } catch (error) {
      const floodSeconds = detectFloodWaitSeconds(error);
      if (floodSeconds !== null) {
        registerFlood(monitor, floodSeconds, deps);
        result.flooded = true;
        currentCursor = message.id;
        processed += 1;
        result.processed = processed;
        store.updateMonitor(monitor.id, { lastMessageId: currentCursor }, deps.now());
        return result;
      }
      if (isConnectionError(error)) {
        result.connectionError = error;
        currentCursor = message.id;
        processed += 1;
        result.processed = processed;
        store.updateMonitor(monitor.id, { lastMessageId: currentCursor }, deps.now());
        return result;
      }
      addLog(
        deps,
        monitor,
        deps.now(),
        false,
        "error",
        `监控「${monitor.name}」处理消息 #${message.id} 失败：${errorMessage(error).slice(0, 120)}`,
        null,
      );
    }
    processed += 1;
    result.processed = processed;
    currentCursor = message.id;
    store.updateMonitor(monitor.id, { lastMessageId: currentCursor }, deps.now());
  }

  const endAt = deps.now();
  store.updateMonitor(
    monitor.id,
    {
      lastPollAt: endAt,
      nextPollAt: nextPollAfter(monitor, endAt),
      backoffUntil: null,
    },
    endAt,
  );
  if (result.deferred) {
    deps.logs?.push(`监控「${monitor.name}」达到 tick 时间预算，已处理到消息 #${currentCursor}，剩余留待下一轮`);
  }
  return result;
}

export interface MonitorRunResult {
  monitors: number;
  processed: number;
  hits: number;
  forwarded: number;
  uncertain: number;
  paused: number;
  flooded: boolean;
  deferred: boolean;
  connectionError?: unknown;
}

function targetMetaEqual(a: Target, b: Target): boolean {
  return (
    a.kind === b.kind &&
    a.id === b.id &&
    (a.username ?? "") === (b.username ?? "") &&
    (a.title ?? "") === (b.title ?? "") &&
    (a.accessHash ?? "") === (b.accessHash ?? "") &&
    (a.peerKind ?? "") === (b.peerKind ?? "") &&
    (a.threadId ?? 0) === (b.threadId ?? 0)
  );
}

function disableMonitorForTargets(
  monitor: Monitor,
  deps: MonitorPollDeps,
  message: string,
  logLine: string,
  detail = "修改控制会话或监控来源/转发去向后再重新启用",
): void {
  const now = deps.now();
  deps.store.updateMonitor(
    monitor.id,
    { enabled: false, baselinePending: true, nextPollAt: null, backoffUntil: null },
    now,
  );
  deps.store.finalizePendingMonitorHits?.(monitor.id);
  addLog(deps, monitor, now, false, "warn", message, detail);
  deps.logs?.push(logLine);
}

/**
 * 依次处理到期的监控（复用 tick 的同一个连接/预算）：
 * 单个监控失败不影响其他监控；FloodWait 终止整轮并退避。
 */
export async function pollDueMonitors(
  monitors: Monitor[],
  deps: MonitorPollDeps,
): Promise<MonitorRunResult> {
  const summary: MonitorRunResult = {
    monitors: 0,
    processed: 0,
    hits: 0,
    forwarded: 0,
    uncertain: 0,
    paused: 0,
    flooded: false,
    deferred: false,
  };
  if (monitorCooldownActive(deps.store, deps.now())) {
    summary.deferred = true;
    deps.logs?.push("监控轮询：账号级 FloodWait 冷却中，跳过本轮");
    return summary;
  }
  for (const initial of monitors) {
    if (deps.deadline - deps.now() < MIN_RPC_BUDGET_MS) {
      summary.deferred = true;
      deps.logs?.push("监控轮询：达到 tick 时间预算，剩余留待下一轮");
      break;
    }
    if (monitorCooldownActive(deps.store, deps.now())) {
      summary.deferred = true;
      deps.logs?.push("监控轮询：账号级 FloodWait 冷却中，剩余留待冷却结束");
      break;
    }
    let monitor = deps.store.getMonitor(initial.id) ?? initial;
    if (!monitor.enabled) continue;
    const targetOptions = {
      controlChat: deps.controlChat,
      me: deps.me ?? (deps.meId ? { id: deps.meId } : null),
    };
    const loopError = validateMonitorTargets(monitor.source, monitor.forwardTo, targetOptions);
    if (loopError) {
      disableMonitorForTargets(
        monitor,
        deps,
        `监控「${monitor.name}」与控制会话或当前账号冲突，已自动停用：${loopError}`,
        `监控「${monitor.name}」回环校验失败，已自动停用：${loopError}`,
      );
      continue;
    }
    if (deps.port.verifyTargets) {
      let resolved: MonitorResolvedTargets;
      try {
        resolved = await deps.port.verifyTargets(monitor.source, monitor.forwardTo);
      } catch (error) {
        if (isBudgetExhaustedError(error)) {
          summary.deferred = true;
          deps.logs?.push("监控轮询：达到 tick 时间预算，剩余留待下一轮");
          break;
        }
        const floodSeconds = detectFloodWaitSeconds(error);
        if (floodSeconds !== null) {
          registerFlood(monitor, floodSeconds, deps);
          summary.flooded = true;
          break;
        }
        if (isConnectionError(error)) {
          summary.connectionError = error;
          return summary;
        }
        const reason = errorMessage(error);
        disableMonitorForTargets(
          monitor,
          deps,
          `监控「${monitor.name}」来源/转发目标校验失败，已自动停用：${reason.slice(0, 200)}`,
          `监控「${monitor.name}」来源/转发目标校验失败，已自动停用：${reason}`,
          "确认来源是频道或群组且目标可正常解析后再重新启用",
        );
        continue;
      }
      const sourceSame = sameMonitorTarget(monitor.source, resolved.source);
      const forwardSame =
        monitor.forwardTo === "self"
          ? resolved.forwardTo === "self"
          : typeof resolved.forwardTo !== "string" &&
            sameMonitorTarget(monitor.forwardTo, resolved.forwardTo);
      if (!sourceSame || !forwardSame) {
        disableMonitorForTargets(
          monitor,
          deps,
          `监控「${monitor.name}」解析后的来源/转发去向与已保存身份不一致，已自动停用`,
          `监控「${monitor.name}」目标身份变化，已自动停用`,
          "确认来源与转发去向后再重新启用",
        );
        continue;
      }
      const sourceMetaChanged = !targetMetaEqual(monitor.source, resolved.source);
      const forwardMetaChanged =
        typeof monitor.forwardTo !== "string" &&
        typeof resolved.forwardTo !== "string" &&
        !targetMetaEqual(monitor.forwardTo, resolved.forwardTo);
      if (sourceMetaChanged || forwardMetaChanged) {
        const patch: MonitorPatch = {
          ...(sourceMetaChanged ? { source: resolved.source } : {}),
          ...(forwardMetaChanged ? { forwardTo: resolved.forwardTo } : {}),
        };
        deps.store.updateMonitor(monitor.id, patch, deps.now());
        monitor = {
          ...monitor,
          ...(sourceMetaChanged ? { source: resolved.source } : {}),
          ...(forwardMetaChanged ? { forwardTo: resolved.forwardTo } : {}),
        };
      }
      const canonicalLoopError = validateMonitorTargets(monitor.source, monitor.forwardTo, targetOptions);
      if (canonicalLoopError) {
        disableMonitorForTargets(
          monitor,
          deps,
          `监控「${monitor.name}」与控制会话或当前账号冲突，已自动停用：${canonicalLoopError}`,
          `监控「${monitor.name}」回环校验失败，已自动停用：${canonicalLoopError}`,
        );
        continue;
      }
    }
    summary.monitors += 1;
    try {
      const result = await pollOne(monitor, deps);
      summary.processed += result.processed;
      summary.hits += result.hits;
      summary.forwarded += result.forwarded;
      summary.uncertain += result.uncertain;
      if (result.paused) summary.paused += 1;
      if (result.deferred) summary.deferred = true;
      if (result.connectionError) {
        summary.connectionError = result.connectionError;
        return summary;
      }
      if (result.flooded) {
        summary.flooded = true;
        break;
      }
    } catch (error) {
      if (isBudgetExhaustedError(error)) {
        summary.deferred = true;
        deps.logs?.push("监控轮询：达到 tick 时间预算，剩余留待下一轮");
        break;
      }
      const floodSeconds = detectFloodWaitSeconds(error);
      if (floodSeconds !== null) {
        registerFlood(monitor, floodSeconds, deps);
        summary.flooded = true;
        break;
      }
      if (isConnectionError(error)) {
        summary.connectionError = error;
        return summary;
      }
      const now = deps.now();
      addLog(
        deps,
        monitor,
        now,
        false,
        "error",
        `监控「${monitor.name}」轮询失败：${errorMessage(error).slice(0, 200)}`,
        null,
      );
      deps.logs?.push(`监控「${monitor.name}」轮询失败：${errorMessage(error)}`);
      deps.store.updateMonitor(monitor.id, { lastPollAt: now, nextPollAt: nextPollAfter(monitor, now) }, now);
    }
  }
  return summary;
}

export function parseMatchedTerms(matched: string | null | undefined): string[] {
  if (!matched) return [];
  try {
    const parsed = JSON.parse(matched);
    return Array.isArray(parsed) ? parsed.map((item) => String(item)) : [];
  } catch {
    return [];
  }
}

/** 命中消息对外摘要（附带快照来源与原消息链接，方便 UI 跳转） */
export function publicMonitorHit(hit: MonitorHit, monitor?: Monitor | null) {
  const source = hit.source ?? monitor?.source ?? null;
  return {
    id: hit.id,
    monitorId: hit.monitorId,
    sourceMsgId: hit.sourceMsgId,
    generation: hit.generation,
    matched: hit.matched,
    matchedTerms: parseMatchedTerms(hit.matched),
    excerpt: hit.excerpt,
    status: hit.status,
    forwarded: hit.forwarded,
    at: hit.at,
    forwardedAt: hit.forwardedAt,
    ...(source ? { source: redactTarget(source) } : {}),
    ...(source ? { link: monitorMessageLink(source, hit.sourceMsgId) } : {}),
  };
}
