/**
 * 入站 Webhook 网关：通道模型、token / HMAC 鉴权、限流、模板渲染与重试退避。
 *
 * 纯函数集中在这里，便于单测；SQL 读写全部在 `Store`（db.ts）里，
 * 路由编排与 Telegram 发送在 `agent.ts` 的 tick / fetch 里。
 */
import type { LogEntry, Target } from "./types";
import { localDayStart } from "./schedule/time";
import { redactTarget } from "./settings";
import { MIN_RPC_BUDGET_MS, isBudgetExhaustedError, isRpcTimeoutError } from "./telegram/deadline";

/** 入站 Webhook 路径：Worker 路由与 workers.dev 主机限制共用同一条精确正则 */
export const HOOK_PATH_PATTERN = /^\/api\/hook\/[A-Za-z0-9_-]+$/;
/** 入站请求体上限（Worker 层校验，DO 层再兜一次） */
export const HOOK_MAX_BODY_BYTES = 16 * 1024;
/** 渲染后单条文本上限（Telegram 上限 4096，留出安全余量） */
export const HOOK_TEXT_MAX = 4000;
const HOOK_TRUNCATE_SUFFIX = "\n…（内容过长，已截断）";
/** 全局每天投递上限 */
export const HOOK_GLOBAL_RATE_PER_DAY = 500;
/** 单通道默认/边界限额 */
export const DEFAULT_HOOK_RATE_PER_MINUTE = 10;
export const DEFAULT_HOOK_RATE_PER_DAY = 200;
export const MAX_HOOK_RATE_PER_MINUTE = 60;
export const MAX_HOOK_RATE_PER_DAY = 1000;
/** 同内容去重窗口 */
export const HOOK_CONTENT_DEDUPE_MS = 60_000;
/** 队列每轮最多处理条数 */
export const HOOK_QUEUE_BATCH = 20;
/** 已结束记录每次清理的最多行数（分批删除，避免长事务） */
export const HOOK_QUEUE_PRUNE_BATCH = 200;
/** 无效 token / 签名按来源 IP 的每分钟上限 */
export const HOOK_INVALID_AUTH_LIMIT_PER_MINUTE = 30;
/** HMAC 请求时间戳允许的偏差（±5 分钟） */
export const HOOK_HMAC_TOLERANCE_MS = 5 * 60_000;
/** 连接类失败后的退避重试间隔：最多重试 3 次（首次失败后依次等 1 / 5 / 15 分钟） */
export const HOOK_RETRY_DELAYS_MS = [60_000, 300_000, 900_000] as const;
/** 已结束的投递记录保留 7 天 */
export const HOOK_QUEUE_RETENTION_MS = 7 * 24 * 3600_000;
/** 单轮 tick 的时间预算，以及队列必须给其他到期工作（轮询 / 任务）预留的时间 */
export const TICK_BUDGET_MS = 20_000;
export const TICK_OTHER_WORK_RESERVE_MS = 8_000;

const HOOK_RATE_MINUTE_MS = 60_000;
const HOOK_RATE_DAY_MS = 86_400_000;
const MAX_HOOK_NAME = 60;
const MAX_HOOK_TEMPLATE = 4000;
const MAX_TARGET_ID = 100;
const MAX_TARGET_LABEL = 80;
const MAX_ACCESS_HASH = 64;
const MAX_HMAC_SECRET = 200;
const MAX_IDEMPOTENCY_KEY = 128;
const MAX_TITLE = 500;
const MAX_BODY = 16_000;
const MAX_URL = 2000;

export interface HookChannelRecord {
  id: string;
  name: string;
  target: Target;
  threadId: number | null;
  template: string;
  enabled: boolean;
  ratePerMinute: number;
  ratePerDay: number;
  /** token 的 SHA-256 十六进制哈希，永不出现在接口响应里 */
  tokenHash: string;
  /** 可选 HMAC 密钥，只存服务端，永不回传 */
  hmacSecret: string | null;
  createdAt: number;
  lastUsedAt: number | null;
}

export interface HookChannelPublic {
  id: string;
  name: string;
  target: Target;
  threadId: number | null;
  template: string;
  enabled: boolean;
  ratePerMinute: number;
  ratePerDay: number;
  createdAt: number;
  lastUsedAt: number | null;
  hmacSecretConfigured: boolean;
}

export type HookQueueStatus = "pending" | "sent" | "failed";

export interface HookQueueRecord {
  id: number;
  channelId: string;
  idempotencyKey: string | null;
  payload: string;
  /** 渲染前内容的 SHA-256，用于同内容 60 秒去重与幂等键冲突检测 */
  contentHash: string;
  status: HookQueueStatus;
  attempts: number;
  nextAttemptAt: number;
  createdAt: number;
  sentAt: number | null;
  error: string | null;
}

export interface HookPayload {
  title: string;
  body: string;
  url: string;
}

/** 通道对外输出：剥离 token 哈希 / HMAC 密钥，目标去掉 accessHash */
export function publicHookChannel(channel: HookChannelRecord): HookChannelPublic {
  return {
    id: channel.id,
    name: channel.name,
    target: redactTarget(channel.target),
    threadId: channel.threadId,
    template: channel.template,
    enabled: channel.enabled,
    ratePerMinute: channel.ratePerMinute,
    ratePerDay: channel.ratePerDay,
    createdAt: channel.createdAt,
    lastUsedAt: channel.lastUsedAt,
    hmacSecretConfigured: Boolean(channel.hmacSecret),
  };
}

function base64url(bytes: Uint8Array): string {
  const binary = String.fromCharCode(...bytes);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

/** 生成 32 字节随机 token（只在创建 / 轮换时返回一次） */
export function generateHookToken(): string {
  return base64url(randomBytes(32));
}

/** 生成通道 id（出现在 URL 里，不是秘密） */
export function generateHookChannelId(): string {
  const hex = [...randomBytes(8)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `ch_${hex}`;
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function hashHookToken(token: string): Promise<string> {
  return sha256Hex(token);
}

export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** 校验 token：两侧先做 SHA-256 再常量时间比较 */
export async function verifyHookToken(token: string, storedHash: string): Promise<boolean> {
  const fresh = await hashHookToken(token);
  return constantTimeEqual(fresh, storedHash);
}

function asBytes(value: string | Uint8Array): Uint8Array {
  return typeof value === "string" ? new TextEncoder().encode(value) : value;
}

/** X-Hook-Timestamp 解析：兼容 epoch 毫秒与 epoch 秒 */
export function hookTimestampMs(value: string | null | undefined): number | null {
  const raw = String(value ?? "").trim();
  if (!/^\d{1,16}$/.test(raw)) return null;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return parsed < 1e12 ? parsed * 1000 : parsed;
}

/** 时间戳是否在 ±tolerance 窗口内（默认 ±5 分钟） */
export function isHookTimestampFresh(
  value: string | null | undefined,
  now: number,
  toleranceMs = HOOK_HMAC_TOLERANCE_MS,
): boolean {
  const ms = hookTimestampMs(value);
  return ms !== null && Math.abs(now - ms) <= toleranceMs;
}

/**
 * HMAC 签名串：`<timestamp>\n<idempotencyKey>\n` + 原始请求体字节。
 * 时间戳与幂等键一起参与签名，防止重放和跨请求复用签名。
 */
function hookSignatureInput(
  timestamp: string,
  idempotencyKey: string,
  rawBody: string | Uint8Array,
): Uint8Array {
  const prefix = new TextEncoder().encode(`${timestamp}\n${idempotencyKey}\n`);
  const body = asBytes(rawBody);
  const merged = new Uint8Array(prefix.length + body.length);
  merged.set(prefix, 0);
  merged.set(body, prefix.length);
  return merged;
}

/** 计算 HMAC-SHA256 请求签名（十六进制，不含前缀），覆盖时间戳 + 幂等键 + 原始 body 字节 */
export async function signHookBody(
  secret: string,
  rawBody: string | Uint8Array,
  timestamp: string,
  idempotencyKey: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    hookSignatureInput(timestamp, idempotencyKey, rawBody),
  );
  return [...new Uint8Array(signature)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** 校验 `X-Hook-Signature: sha256=<hex>`，缺少或格式不对都返回 false */
export async function verifyHookSignature(
  secret: string,
  rawBody: string | Uint8Array,
  signatureHeader: string | null | undefined,
  timestamp: string,
  idempotencyKey: string,
): Promise<boolean> {
  const header = String(signatureHeader ?? "").trim().toLowerCase();
  if (!header.startsWith("sha256=")) return false;
  const expected = await signHookBody(secret, rawBody, timestamp, idempotencyKey);
  return constantTimeEqual(expected, header.slice("sha256=".length));
}

/** 从 Authorization: Bearer 或 X-Hook-Token 里取 token（两者都接受） */
export function extractHookToken(headers: {
  authorization?: string | null;
  xHookToken?: string | null;
}): string {
  const auth = String(headers.authorization ?? "").trim();
  const match = /^Bearer\s+(.+)$/i.exec(auth);
  const token = match ? match[1].trim() : String(headers.xHookToken ?? "").trim();
  return token.slice(0, 512);
}

/** 幂等键：空值视为未提供；长度上限 128 字符，超长直接拒绝 */
export function parseIdempotencyKey(
  value: string | null | undefined,
): { ok: true; key: string | null } | { ok: false; error: string } {
  const key = String(value ?? "").trim();
  if (!key) return { ok: true, key: null };
  if (key.length > MAX_IDEMPOTENCY_KEY) {
    return { ok: false, error: `Idempotency-Key 过长（上限 ${MAX_IDEMPOTENCY_KEY} 字符）` };
  }
  return { ok: true, key };
}

/** 解析入站请求体：JSON（title/body/url）或 text/plain（正文当 body） */
export function parseHookPayload(
  raw: string,
  contentType: string | null | undefined,
): { ok: true; payload: HookPayload } | { ok: false; error: string } {
  const type = String(contentType ?? "")
    .toLowerCase()
    .split(";")[0]
    .trim();

  if (!type || type === "text/plain") {
    return { ok: true, payload: { title: "", body: raw.slice(0, MAX_BODY), url: "" } };
  }
  if (type !== "application/json") {
    return { ok: false, error: "仅支持 application/json 或 text/plain" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw || "{}");
  } catch {
    return { ok: false, error: "请求格式错误" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "请求格式错误" };
  }
  const record = parsed as Record<string, unknown>;
  const readField = (name: "title" | "body" | "url", max: number): string | null => {
    const value = record[name];
    if (value === undefined || value === null) return "";
    if (typeof value !== "string") return null;
    return value.slice(0, max);
  };
  const title = readField("title", MAX_TITLE);
  const body = readField("body", MAX_BODY);
  const url = readField("url", MAX_URL);
  if (title === null || body === null || url === null) {
    return { ok: false, error: "title / body / url 必须是字符串" };
  }
  return { ok: true, payload: { title, body, url } };
}

/** 渲染前内容哈希：用于同内容 60 秒去重 */
export async function hookContentHash(payload: HookPayload): Promise<string> {
  return sha256Hex(JSON.stringify([payload.title, payload.body, payload.url]));
}

/** 超长截断并标注（结果长度不超过 HOOK_TEXT_MAX） */
export function truncateHookText(text: string): string {
  const value = String(text ?? "");
  if (value.length <= HOOK_TEXT_MAX) return value;
  const keep = Math.max(0, HOOK_TEXT_MAX - HOOK_TRUNCATE_SUFFIX.length);
  return `${value.slice(0, keep)}${HOOK_TRUNCATE_SUFFIX}`;
}

/** 模板渲染：只做纯文本占位符替换，不解析外部 Markdown / HTML */
export function renderHookTemplate(template: string | null | undefined, payload: HookPayload): string {
  const tpl = String(template ?? "");
  const rendered = tpl.trim()
    ? tpl.replace(/\{\{\s*(title|body|url)\s*\}\}/g, (_match, key: keyof HookPayload) => payload[key] ?? "")
    : payload.body;
  return truncateHookText(rendered);
}

export function serializeHookQueuePayload(text: string): string {
  return JSON.stringify({ text });
}

/** 从队列 payload 取出渲染后的文本；格式不对时返回空串 */
export function hookQueueText(payload: string): string {
  try {
    const parsed = JSON.parse(payload) as { text?: unknown };
    return typeof parsed?.text === "string" ? parsed.text : "";
  } catch {
    return "";
  }
}

/** 同内容去重窗口的起点（队列里 created_at >= 该值视为 60 秒内重复） */
export function contentDedupeSince(now: number): number {
  return now - HOOK_CONTENT_DEDUPE_MS;
}

/** 队列记录是否仍在同内容去重窗口内 */
export function isContentDuplicate(
  createdAt: number,
  now: number,
  windowMs = HOOK_CONTENT_DEDUPE_MS,
): boolean {
  return now - createdAt < windowMs;
}

export type HookIdempotencyDecision = "conflict" | "duplicate" | null;

/**
 * 同一通道同一幂等键：
 *  - payload 内容哈希不同 → conflict（409）
 *  - 内容哈希相同 → duplicate（200）
 *  - 没有已有记录 → null（继续走同内容去重与限流）
 */
export function decideHookIdempotency(
  existing: { id: number; contentHash: string } | null,
  contentHash: string,
): HookIdempotencyDecision {
  if (!existing) return null;
  if (existing.contentHash && existing.contentHash !== contentHash) return "conflict";
  return "duplicate";
}

/** 连接类失败后的退避：第 1/2/3 次失败分别等 1/5/15 分钟，超过 3 次返回 null（标 failed） */
export function hookRetryDelayMs(attemptsAfterFailure: number): number | null {
  if (!Number.isInteger(attemptsAfterFailure) || attemptsAfterFailure < 1) return null;
  if (attemptsAfterFailure > HOOK_RETRY_DELAYS_MS.length) return null;
  return HOOK_RETRY_DELAYS_MS[attemptsAfterFailure - 1];
}

export interface HookFailureDeps {
  store: HookQueueStoreLike;
  now: () => number;
  isConnectionError: (error: unknown) => boolean;
  errorMessage: (error: unknown) => string;
}

export interface HookQueueDeps extends HookFailureDeps {
  /** 可替换的 Telegram 发送端口（单测注入 Fake）；deadline 是本次 tick 的绝对截止时间 */
  send: (channel: HookChannelRecord, text: string, deadline: number) => Promise<{ messageId?: number | null }>;
  /** 发送成功后回调（agent 用它把消息 id 登记到自身消息） */
  onSent?: (channel: HookChannelRecord, messageId: number | null) => void;
}

/** 队列可用的截止时间：有其他到期工作（轮询 / 任务）时预留一段时间，不能挤占任务 */
export function hookQueueDeadline(tickDeadline: number, hasOtherWork: boolean): number {
  return hasOtherWork ? tickDeadline - TICK_OTHER_WORK_RESERVE_MS : tickDeadline;
}

export interface AlarmDecision {
  action: "delete" | "keep" | "set";
  at: number | null;
}

/**
 * 决定下一个 alarm 时间：
 *  - 新候选按现有最小提前量 5 秒计算；
 *  - 已有更早的 future alarm 纳入候选，只允许提前、不允许延后；
 *  - 没有候选且没有 future alarm 才删除 alarm。
 */
export function chooseAlarmTarget(input: {
  now: number;
  candidates: number[];
  existingAlarm: number | null;
}): AlarmDecision {
  const valid = input.candidates.filter((value) => Number.isFinite(value));
  const candidateTarget = valid.length ? Math.max(Math.min(...valid), input.now + 5_000) : null;
  const futureExisting =
    input.existingAlarm !== null && input.existingAlarm > input.now ? input.existingAlarm : null;
  let at = candidateTarget;
  if (futureExisting !== null) at = at === null ? futureExisting : Math.min(at, futureExisting);
  if (at === null) return { action: "delete", at: null };
  if (
    input.existingAlarm === null ||
    input.existingAlarm <= input.now ||
    at < input.existingAlarm - 1_000
  ) {
    return { action: "set", at };
  }
  return { action: "keep", at: input.existingAlarm };
}

const HOOK_AVAILABILITY_PATTERN =
  /AUTH_KEY|SESSION_(?:REVOKED|EXPIRED)|SESSION_PASSWORD_NEEDED|USER_DEAUTHORIZED|USER_DEACTIVATED|AUTH_RESTART|NOT LOGGED IN|还没登录|还没配置 apiId|会话(?:已|过期)?失效|重新登录/i;

/**
 * 连接异常、RPC 超时，以及未登录 / 凭证失效 / 鉴权失败都按可重试的可用性错误处理。
 * 目标不存在、参数非法等业务错误不在此列，仍应直接标记 failed。
 */
export function isHookRetryableError(
  error: unknown,
  deps: Pick<HookFailureDeps, "isConnectionError" | "errorMessage">,
): boolean {
  if (isRpcTimeoutError(error) || deps.isConnectionError(error)) return true;
  return HOOK_AVAILABILITY_PATTERN.test(deps.errorMessage(error));
}

/** 记录一次投递失败：连接/会话不可用按 1/5/15 分钟退避（最多 3 次），业务错误直接标 failed */
export function registerHookFailure(
  item: HookQueueRecord,
  channel: HookChannelRecord | null,
  error: unknown,
  deps: HookFailureDeps,
  logs: string[] = [],
): "retry" | "failed" {
  const name = channel?.name ?? item.channelId;
  const message = deps.errorMessage(error);
  const attempts = item.attempts + 1;
  const now = deps.now();
  if (isHookRetryableError(error, deps)) {
    const delay = hookRetryDelayMs(attempts);
    if (delay !== null) {
      deps.store.markHookRetry(item.id, attempts, now + delay, message.slice(0, 500));
      logs.push(`Webhook 投递 #${item.id} 连接/会话不可用，${Math.round(delay / 60_000)} 分钟后重试`);
      return "retry";
    }
    deps.store.markHookFailed(item.id, attempts, message.slice(0, 500));
    deps.store.addLog({
      taskId: null,
      taskName: null,
      at: now,
      ok: false,
      level: "error",
      message: `Webhook 通道「${name}」投递失败：${message.slice(0, 200)}`,
      detail: `投递 #${item.id}，已重试 3 次`,
      source: "webhook",
    });
    return "failed";
  }
  deps.store.markHookFailed(item.id, attempts, message.slice(0, 500));
  deps.store.addLog({
    taskId: null,
    taskName: null,
    at: now,
    ok: false,
    level: "error",
    message: `Webhook 通道「${name}」投递失败：${message.slice(0, 200)}`,
    detail: `投递 #${item.id}，业务错误不重试`,
    source: "webhook",
  });
  return "failed";
}

export interface HookQueueRunResult {
  sent: number;
  retried: number;
  failed: number;
  deferred: number;
  /** 发送阶段遇到连接/会话不可用错误：本批已终止，调用方应丢弃当前连接并让信号穿出 */
  connectionError?: unknown;
}

/**
 * 消费一批到期队列项（每个 tick 最多 20 条，按截止时间分片）。
 * 到达截止时间即停止，未处理项保持 pending（不改 next_attempt_at），留给下一轮 alarm；
 * 连接错误登记当前项退避后立即终止本批，剩余项保持 pending 由调用方重连后处理。
 */
export async function consumeHookQueue(
  items: HookQueueRecord[],
  deadline: number,
  deps: HookQueueDeps,
  logs: string[] = [],
): Promise<HookQueueRunResult> {
  const result: HookQueueRunResult = { sent: 0, retried: 0, failed: 0, deferred: 0 };
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (deadline - deps.now() < MIN_RPC_BUDGET_MS) {
      result.deferred = items.length - index;
      logs.push(`Webhook 队列：达到 tick 时间预算，剩余 ${result.deferred} 条留到下一轮`);
      break;
    }
    const channel = deps.store.getHookChannel(item.channelId);
    if (!channel) {
      deps.store.markHookFailed(item.id, item.attempts + 1, "通道不存在");
      result.failed += 1;
      continue;
    }
    if (!channel.enabled) {
      deps.store.markHookFailed(item.id, item.attempts + 1, "通道已停用");
      deps.store.addLog({
        taskId: null,
        taskName: null,
        at: deps.now(),
        ok: false,
        level: "warn",
        message: `Webhook 通道「${channel.name}」投递跳过：通道已停用`,
        detail: `投递 #${item.id}`,
        source: "webhook",
      });
      result.failed += 1;
      continue;
    }
    const text = hookQueueText(item.payload);
    if (!text.trim()) {
      deps.store.markHookFailed(item.id, item.attempts + 1, "消息内容为空");
      deps.store.addLog({
        taskId: null,
        taskName: null,
        at: deps.now(),
        ok: false,
        level: "error",
        message: `Webhook 通道「${channel.name}」投递失败：消息内容为空`,
        detail: `投递 #${item.id}`,
        source: "webhook",
      });
      result.failed += 1;
      continue;
    }
    try {
      const sent = await deps.send(channel, text, deadline);
      const messageId = typeof sent?.messageId === "number" ? sent.messageId : null;
      const now = deps.now();
      deps.store.markHookSent(item.id, now);
      deps.store.addLog({
        taskId: null,
        taskName: null,
        at: now,
        ok: true,
        level: "info",
        message: `Webhook 通道「${channel.name}」已发送`,
        detail: `投递 #${item.id}${messageId ? `，消息 #${messageId}` : ""}`,
        source: "webhook",
      });
      deps.onSent?.(channel, messageId);
      result.sent += 1;
    } catch (error) {
      if (isBudgetExhaustedError(error)) {
        // 调用前预算不足：当前项未启动，保持 pending 不算失败，留给下一轮
        result.deferred = items.length - index;
        logs.push(`Webhook 队列：达到 tick 时间预算，剩余 ${result.deferred} 条留到下一轮`);
        break;
      }
      const retryable = isHookRetryableError(error, deps);
      const outcome = registerHookFailure(item, channel, error, deps, logs);
      if (outcome === "retry") result.retried += 1;
      else result.failed += 1;
      if (retryable) {
        result.connectionError = error;
        result.deferred = items.length - index - 1;
        const reason = deps.isConnectionError(error) ? "连接中断" : "会话不可用";
        logs.push(
          `Webhook 投递 #${item.id} ${reason}，终止本批（剩余 ${result.deferred} 条留待下一轮）`,
        );
        break;
      }
    }
  }
  return result;
}

export interface HookQueueStoreLike {
  getHookChannel(id: string): HookChannelRecord | null;
  markHookSent(id: number, at: number): void;
  markHookRetry(id: number, attempts: number, nextAttemptAt: number, error: string): void;
  markHookFailed(id: number, attempts: number, error: string): void;
  addLog(entry: Omit<LogEntry, "id">): unknown;
}

export interface ChannelRateState {
  minuteBucket: number;
  minuteCount: number;
  dayStart: number;
  dayCount: number;
}

export interface GlobalRateState {
  dayStart: number;
  dayCount: number;
}

function minuteBucketOf(now: number): number {
  return Math.floor(now / HOOK_RATE_MINUTE_MS);
}

function countOf(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : 0;
}

function emptyChannelRate(now: number, timezone: number): ChannelRateState {
  return {
    minuteBucket: minuteBucketOf(now),
    minuteCount: 0,
    dayStart: localDayStart(now, timezone),
    dayCount: 0,
  };
}

/** 按当前时间窗口归一化通道限流计数：跨分钟/跨天自动归零 */
export function normalizeChannelRate(value: unknown, now: number, timezone: number): ChannelRateState {
  const base = emptyChannelRate(now, timezone);
  if (!value || typeof value !== "object") return base;
  const record = value as Partial<ChannelRateState>;
  return {
    minuteBucket: base.minuteBucket,
    minuteCount: record.minuteBucket === base.minuteBucket ? countOf(record.minuteCount) : 0,
    dayStart: base.dayStart,
    dayCount: record.dayStart === base.dayStart ? countOf(record.dayCount) : 0,
  };
}

export function bumpChannelRate(value: unknown, now: number, timezone: number): ChannelRateState {
  const state = normalizeChannelRate(value, now, timezone);
  return {
    ...state,
    minuteCount: state.minuteCount + 1,
    dayCount: state.dayCount + 1,
  };
}

export function normalizeGlobalRate(value: unknown, now: number, timezone: number): GlobalRateState {
  const dayStart = localDayStart(now, timezone);
  if (!value || typeof value !== "object") return { dayStart, dayCount: 0 };
  const record = value as Partial<GlobalRateState>;
  return {
    dayStart,
    dayCount: record.dayStart === dayStart ? countOf(record.dayCount) : 0,
  };
}

export function bumpGlobalRate(value: unknown, now: number, timezone: number): GlobalRateState {
  const state = normalizeGlobalRate(value, now, timezone);
  return { ...state, dayCount: state.dayCount + 1 };
}

function retryAfterSeconds(now: number, resetAt: number): number {
  return Math.max(1, Math.ceil((resetAt - now) / 1000));
}

/** 单通道限流判定（分钟 + 天），超限时返回需要等待的秒数 */
export function checkChannelRateLimit(input: {
  state: unknown;
  ratePerMinute: number;
  ratePerDay: number;
  now: number;
  timezone: number;
}): { allowed: true; retryAfterSeconds: 0 } | { allowed: false; retryAfterSeconds: number } {
  const state = normalizeChannelRate(input.state, input.now, input.timezone);
  const waits: number[] = [];
  if (state.minuteCount >= input.ratePerMinute) {
    waits.push(retryAfterSeconds(input.now, (state.minuteBucket + 1) * HOOK_RATE_MINUTE_MS));
  }
  if (state.dayCount >= input.ratePerDay) {
    waits.push(retryAfterSeconds(input.now, state.dayStart + HOOK_RATE_DAY_MS));
  }
  if (!waits.length) return { allowed: true, retryAfterSeconds: 0 };
  return { allowed: false, retryAfterSeconds: Math.max(...waits) };
}

/** 全局每天限流判定 */
export function checkGlobalRateLimit(input: {
  state: unknown;
  limit: number;
  now: number;
  timezone: number;
}): { allowed: true; retryAfterSeconds: 0 } | { allowed: false; retryAfterSeconds: number } {
  const state = normalizeGlobalRate(input.state, input.now, input.timezone);
  if (state.dayCount < input.limit) return { allowed: true, retryAfterSeconds: 0 };
  return {
    allowed: false,
    retryAfterSeconds: retryAfterSeconds(input.now, state.dayStart + HOOK_RATE_DAY_MS),
  };
}

/** 合并单通道与全局限流：任一超限就拒绝，Retry-After 取等待最久的那个 */
export function evaluateHookRateLimits(input: {
  channelRate: unknown;
  globalRate: unknown;
  ratePerMinute: number;
  ratePerDay: number;
  globalRatePerDay?: number;
  now: number;
  timezone: number;
}): { allowed: true; retryAfterSeconds: 0 } | { allowed: false; retryAfterSeconds: number } {
  const channel = checkChannelRateLimit({
    state: input.channelRate,
    ratePerMinute: input.ratePerMinute,
    ratePerDay: input.ratePerDay,
    now: input.now,
    timezone: input.timezone,
  });
  const global = checkGlobalRateLimit({
    state: input.globalRate,
    limit: input.globalRatePerDay ?? HOOK_GLOBAL_RATE_PER_DAY,
    now: input.now,
    timezone: input.timezone,
  });
  if (channel.allowed && global.allowed) return { allowed: true, retryAfterSeconds: 0 };
  return {
    allowed: false,
    retryAfterSeconds: Math.max(
      channel.allowed ? 0 : channel.retryAfterSeconds,
      global.allowed ? 0 : global.retryAfterSeconds,
    ),
  };
}

export interface MinuteRateCounter {
  minuteBucket: number;
  count: number;
}

export type InvalidAuthRateState = Record<string, MinuteRateCounter>;

function parseMinuteCounter(value: unknown): MinuteRateCounter | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Partial<MinuteRateCounter>;
  if (!Number.isInteger(record.minuteBucket) || !Number.isFinite(record.count)) return null;
  return { minuteBucket: Number(record.minuteBucket), count: countOf(record.count) };
}

/** 无效 token / 签名限速状态：只保留当前分钟桶的 IP 计数 */
export function normalizeInvalidAuthRate(value: unknown, now: number): InvalidAuthRateState {
  const bucket = minuteBucketOf(now);
  const out: InvalidAuthRateState = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  for (const [ip, raw] of Object.entries(value as Record<string, unknown>)) {
    const counter = parseMinuteCounter(raw);
    if (counter && counter.minuteBucket === bucket) out[ip.slice(0, 64)] = counter;
  }
  return out;
}

export function checkInvalidAuthRate(
  value: unknown,
  ip: string,
  limit: number,
  now: number,
): { allowed: true; retryAfterSeconds: 0 } | { allowed: false; retryAfterSeconds: number } {
  const state = normalizeInvalidAuthRate(value, now);
  const counter = state[ip.slice(0, 64)];
  if (counter && counter.count >= limit) {
    const resetAt = (counter.minuteBucket + 1) * HOOK_RATE_MINUTE_MS;
    return { allowed: false, retryAfterSeconds: retryAfterSeconds(now, resetAt) };
  }
  return { allowed: true, retryAfterSeconds: 0 };
}

export function bumpInvalidAuthRate(
  value: unknown,
  ip: string,
  now: number,
  maxEntries = 1000,
): InvalidAuthRateState {
  const state = normalizeInvalidAuthRate(value, now);
  const key = ip.slice(0, 64) || "unknown";
  const previous = state[key];
  state[key] = {
    minuteBucket: minuteBucketOf(now),
    count: (previous?.count ?? 0) + 1,
  };
  const keys = Object.keys(state);
  if (keys.length > maxEntries) {
    for (const drop of keys.slice(0, keys.length - maxEntries)) delete state[drop];
  }
  return state;
}

function readStringField(
  record: Record<string, unknown>,
  key: string,
  label: string,
): { ok: true; value: string | undefined } | { ok: false; error: string } {
  const raw = record[key];
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== "string") return { ok: false, error: `${label}必须是文本` };
  return { ok: true, value: raw };
}

function parseHookThreadId(
  raw: unknown,
  label: string,
): { ok: true; value: number | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return { ok: false, error: `${label}必须是数字` };
  }
  return { ok: true, value: raw > 0 ? Math.floor(raw) : null };
}

function parseHookRateLimit(
  raw: unknown,
  min: number,
  max: number,
  fallback: number,
  label: string,
): { ok: true; value: number } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: fallback };
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return { ok: false, error: `${label}必须是数字` };
  }
  return { ok: true, value: Math.max(min, Math.min(max, Math.floor(raw))) };
}

function parseHookTarget(raw: unknown): { ok: true; target: Target } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "通道目标必须是对象" };
  }
  const input = raw as Record<string, unknown>;
  const textFields = [
    ["id", "目标 id"],
    ["username", "目标用户名"],
    ["title", "目标名称"],
    ["accessHash", "目标 access_hash"],
  ] as const;
  const values: Record<string, string> = {};
  for (const [key, label] of textFields) {
    const value = input[key];
    if (value !== undefined && typeof value !== "string") {
      return { ok: false, error: `${label}必须是文本` };
    }
    values[key] = value ?? "";
  }
  const id = values.id.trim().slice(0, MAX_TARGET_ID);
  const usernameRaw = values.username.trim().replace(/^@/, "").slice(0, MAX_TARGET_LABEL);
  if (!id && !usernameRaw) return { ok: false, error: "通道目标不能为空" };
  if (input.kind !== undefined && input.kind !== "channel" && input.kind !== "chat" && input.kind !== "user") {
    return { ok: false, error: "目标 kind 必须是 user / chat / channel" };
  }
  const kind = (input.kind ?? "user") as Target["kind"];
  const parsedThread = parseHookThreadId(input.threadId, "目标话题 ID");
  if (!parsedThread.ok) return parsedThread;
  if (
    input.peerKind !== undefined &&
    input.peerKind !== "bot" &&
    input.peerKind !== "user" &&
    input.peerKind !== "group" &&
    input.peerKind !== "channel"
  ) {
    return { ok: false, error: "目标 peerKind 必须是 bot / user / group / channel" };
  }
  const peerKind = input.peerKind as Target["peerKind"] | undefined;
  const title = values.title.trim().slice(0, MAX_TARGET_LABEL);
  const accessHash = values.accessHash.trim().slice(0, MAX_ACCESS_HASH);
  return {
    ok: true,
    target: {
      kind,
      id,
      ...(title ? { title } : {}),
      ...(usernameRaw ? { username: usernameRaw } : {}),
      ...(accessHash ? { accessHash } : {}),
      ...(parsedThread.value ? { threadId: parsedThread.value } : {}),
      ...(peerKind ? { peerKind } : {}),
    },
  };
}

/** 目标规范化：限制长度、校验类型 */
export function normalizeHookTarget(raw: unknown): Target | null {
  const parsed = parseHookTarget(raw);
  return parsed.ok ? parsed.target : null;
}

/** 目标身份是否相同（只看 username / id，忽略 accessHash 等隐藏字段） */
function hookTargetIdentity(target: Target): string {
  return String(target.username || target.id || "").trim().toLowerCase();
}

/**
 * PATCH 目标合并：身份未变时保留服务端已有的 accessHash / peerKind / title / id 等隐藏元数据；
 * 身份变化才把客户端的新目标当作全新解析结果使用。
 */
export function mergeHookTargetPatch(current: Target, incoming: Target): Target {
  const sameIdentity = hookTargetIdentity(current) !== "" && hookTargetIdentity(current) === hookTargetIdentity(incoming);
  if (!sameIdentity) return incoming;
  const threadId = incoming.threadId ?? current.threadId;
  return {
    ...incoming,
    id: incoming.id || current.id,
    kind: incoming.kind === "user" && current.kind !== "user" ? current.kind : incoming.kind,
    title: incoming.title ?? current.title,
    accessHash: current.accessHash ?? incoming.accessHash,
    peerKind: current.peerKind ?? incoming.peerKind,
    ...(threadId ? { threadId } : {}),
  };
}

export interface HookChannelInput {
  name: string;
  target: Target;
  threadId: number | null;
  template: string;
  enabled: boolean;
  ratePerMinute: number;
  ratePerDay: number;
  hmacSecret: string | null;
}

export function normalizeHookChannelCreate(
  raw: unknown,
): { ok: true; value: HookChannelInput } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "请求体必须是对象" };
  }
  const body = raw as Record<string, unknown>;
  const parsedTarget = parseHookTarget(body.target);
  if (!parsedTarget.ok) return parsedTarget;
  const name = readStringField(body, "name", "通道名称");
  if (!name.ok) return name;
  const template = readStringField(body, "template", "消息模板");
  if (!template.ok) return template;
  const hmacSecret = readStringField(body, "hmacSecret", "签名密钥");
  if (!hmacSecret.ok) return hmacSecret;
  const thread = parseHookThreadId(body.threadId, "话题 ID");
  if (!thread.ok) return thread;
  if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
    return { ok: false, error: "通道启用状态必须是布尔值" };
  }
  const ratePerMinute = parseHookRateLimit(
    body.ratePerMinute,
    1,
    MAX_HOOK_RATE_PER_MINUTE,
    DEFAULT_HOOK_RATE_PER_MINUTE,
    "每分钟限额",
  );
  if (!ratePerMinute.ok) return ratePerMinute;
  const ratePerDay = parseHookRateLimit(
    body.ratePerDay,
    1,
    MAX_HOOK_RATE_PER_DAY,
    DEFAULT_HOOK_RATE_PER_DAY,
    "每天限额",
  );
  if (!ratePerDay.ok) return ratePerDay;
  const hmacRaw = (hmacSecret.value ?? "").trim().slice(0, MAX_HMAC_SECRET);
  return {
    ok: true,
    value: {
      name: (name.value ?? "").trim().slice(0, MAX_HOOK_NAME) || "未命名通道",
      target: parsedTarget.target,
      threadId: thread.value,
      template: (template.value ?? "").slice(0, MAX_HOOK_TEMPLATE),
      enabled: body.enabled !== false,
      ratePerMinute: ratePerMinute.value,
      ratePerDay: ratePerDay.value,
      hmacSecret: hmacRaw || null,
    },
  };
}

/** PATCH 白名单：只允许改这些展示/配置字段，token_hash / hmac_secret 不可写 */
export interface HookChannelPatch {
  name?: string;
  target?: Target;
  threadId?: number | null;
  template?: string;
  enabled?: boolean;
  ratePerMinute?: number;
  ratePerDay?: number;
}

export function normalizeHookChannelPatch(
  raw: unknown,
): { ok: true; value: HookChannelPatch } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "请求体必须是对象" };
  }
  const body = raw as Record<string, unknown>;
  const patch: HookChannelPatch = {};
  if (body.name !== undefined) {
    const name = readStringField(body, "name", "通道名称");
    if (!name.ok) return name;
    patch.name = (name.value ?? "").trim().slice(0, MAX_HOOK_NAME) || "未命名通道";
  }
  if (body.target !== undefined) {
    const parsedTarget = parseHookTarget(body.target);
    if (!parsedTarget.ok) return parsedTarget;
    patch.target = parsedTarget.target;
  }
  if (body.threadId !== undefined) {
    const thread = parseHookThreadId(body.threadId, "话题 ID");
    if (!thread.ok) return thread;
    patch.threadId = thread.value;
  }
  if (body.template !== undefined) {
    const template = readStringField(body, "template", "消息模板");
    if (!template.ok) return template;
    patch.template = (template.value ?? "").slice(0, MAX_HOOK_TEMPLATE);
  }
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== "boolean") {
      return { ok: false, error: "通道启用状态必须是布尔值" };
    }
    patch.enabled = body.enabled;
  }
  if (body.ratePerMinute !== undefined) {
    const ratePerMinute = parseHookRateLimit(
      body.ratePerMinute,
      1,
      MAX_HOOK_RATE_PER_MINUTE,
      DEFAULT_HOOK_RATE_PER_MINUTE,
      "每分钟限额",
    );
    if (!ratePerMinute.ok) return ratePerMinute;
    patch.ratePerMinute = ratePerMinute.value;
  }
  if (body.ratePerDay !== undefined) {
    const ratePerDay = parseHookRateLimit(
      body.ratePerDay,
      1,
      MAX_HOOK_RATE_PER_DAY,
      DEFAULT_HOOK_RATE_PER_DAY,
      "每天限额",
    );
    if (!ratePerDay.ok) return ratePerDay;
    patch.ratePerDay = ratePerDay.value;
  }
  if (!Object.keys(patch).length) return { ok: false, error: "没有要修改的内容" };
  return { ok: true, value: patch };
}

/**
 * workers.dev 主机名级路由限制：
 * 走 workers.dev 时只允许精确匹配的 /api/hook/<channelId>，其余路径（含 /api/hook/、
 * 子路径、静态资源与管理接口）一律 403。
 */
export function shouldBlockWorkersDevHost(hostname: string, pathname: string): boolean {
  const host = String(hostname ?? "").toLowerCase();
  const isWorkersDev = host === "workers.dev" || host.endsWith(".workers.dev");
  return isWorkersDev && !HOOK_PATH_PATTERN.test(String(pathname ?? ""));
}
