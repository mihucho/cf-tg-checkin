/**
 * 签到动作执行器：发消息 / 等回复 / 点按钮（多步骤）/ 判定成功 / 清理消息。
 *
 * 关键设计：不依赖 updates 推送（DO 会被驱逐，长连接不可靠），
 * 每一步都通过 messages.getHistory 轮询机器人回复，因此每次执行都是自包含的。
 */
import { Api } from "teleproto";
import bigInt from "big-integer";
import { Buffer } from "node:buffer";
import type { TelegramClient } from "teleproto";
import type { FailureKind, Step, Target, Task } from "../types";
import { errorMessage } from "./client";
import { MIN_RPC_BUDGET_MS, isBudgetExhaustedError, isRpcTimeoutError } from "./deadline";
import {
  classifyFailureMessage,
  classifyReplyFailure,
  evaluateBranch,
} from "../flow";

export type LogLevel = "info" | "warn" | "error";

export interface ExecHooks {
  log(level: LogLevel, message: string): void;
}

export type PeerKind = "bot" | "user" | "group" | "channel";

export interface ExecuteReply {
  /** 产生这条回复的步骤下标（最后一条回复对应最后一步） */
  stepIndex: number;
  /** 回复全文（不截断、不压成一行） */
  text: string;
  at: number;
}

export interface ExecuteOutcome {
  ok: boolean;
  /** 任务在执行期间被删除；调用方应丢弃任务级落库和通知 */
  cancelled?: boolean;
  message: string;
  detail: string;
  sent: number[];
  /** 聊天 id（字符串），用于稍后删除 */
  chatId: string | null;
  /** 目标是什么（机器人 / 普通用户 / 群组 / 频道） */
  peerKind: PeerKind;
  /** 最后一步之后，对方回的第一条消息 */
  replyText: string | null;
  replyId: number | null;
  /**
   * replyText 对应的完整文本（不截断、不压成一行）。
   * 与 replyText 取自同一条消息；没有回复文本时为 null。
   */
  replyFullText: string | null;
  /** 本次执行收到的所有回复全文（按消息 id 升序），供提取规则从后往前匹配 */
  replies: ExecuteReply[];
  /** tick 预算不足未执行该目标（合成结果，不参与指标提取） */
  skipped?: boolean;
  /** 结构化失败分类：重试策略只依赖它，不匹配中文文案 */
  failureKind?: FailureKind;
  /** 本次执行是否已产生不可逆副作用（成功发出文本 / 尝试点击按钮） */
  sideEffect?: boolean;
  /** branch retry-task 的显式重试请求（跳过 retryOn / 副作用拦截，仍受次数与每日上限约束） */
  retryRequested?: boolean;
  /** 已命中成功关键词或 branch stop-ok：无论整体成败都不再自动重试 */
  successGuard?: boolean;
}

/**
 * 把多行文本压成一行：日志摘要（message）只能占一行，机器人回复里的换行会把它撑开。
 * 换行折成 ` / `，连续空白收成一个空格。
 */
export function oneLine(text: string, limit = 200): string {
  const flat = String(text ?? "")
    .replace(/\s*\n+\s*/g, " / ")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
}

/**
 * 日志详情（`detail`，按 <pre> 渲染）里的机器人回复：保留换行和缩进，
 * 只统一换行符、去掉行尾空白和首尾空行，超长时截断。
 */
export function formatReply(text: string, limit = 2000): string {
  const lines = String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""));
  while (lines.length && !lines[0].trim()) lines.shift();
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  const flat = lines.join("\n");
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

export type EntityLike = Parameters<TelegramClient["getInputEntity"]>[0];

/**
 * 支持 @username / 数字 id / 邀请链接 / me。
 *
 * 注意：Target 里同时有 username 和数字 id 时**优先用 username** ——
 * 数字 id 解析需要 access_hash，换了新连接 / 新 session 时可能拿不到，
 * 会报 "Could not find the input entity for ..."。
 */
export function targetRef(target: Target | string): string {
  const raw =
    typeof target === "string" ? target : target.username || target.id || "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed === "self" || trimmed === "me") return "me";
  if (trimmed.startsWith("@")) return trimmed;
  if (/^-?\d+$/.test(trimmed)) return trimmed;
  if (/^https?:|^t\.me\//i.test(trimmed)) return trimmed;
  return `@${trimmed}`;
}

/**
 * 用 access_hash 直接构造 InputPeer。
 * 私有机器人 / 用户没有 username 时，只能靠它来解析（前提是建任务时抓到了 hash）。
 */
export function inputPeerFromTarget(target: Target | string): Api.TypeInputPeer | null {
  if (typeof target === "string" || !target.accessHash) return null;
  try {
    const hash = bigInt(target.accessHash);
    const rawId = String(target.id || "");
    if (target.kind === "channel") {
      const channelId = rawId.startsWith("-100") ? rawId.slice(4) : rawId.replace(/^-/, "");
      return new Api.InputPeerChannel({ channelId: bigInt(channelId), accessHash: hash });
    }
    if (target.kind === "chat") {
      return new Api.InputPeerChat({ chatId: bigInt(rawId.replace(/^-/, "")) });
    }
    return new Api.InputPeerUser({ userId: bigInt(rawId.replace(/^@/, "")), accessHash: hash });
  } catch {
    return null;
  }
}

function isDeadlineError(error: unknown): boolean {
  return isBudgetExhaustedError(error) || isRpcTimeoutError(error);
}

/** 在自己的对话列表里按 username 找实体（resolveUsername 失败时的兜底） */
export async function findEntityByUsername(client: TelegramClient, username: string): Promise<EntityLike | null> {
  const wanted = username.toLowerCase().replace(/^@/, "");
  try {
    const dialogs = (await client.getDialogs({ limit: 200 })) as Array<{ entity?: { username?: string } }>;
    for (const dialog of dialogs) {
      const entity = dialog?.entity;
      const handle = typeof entity?.username === "string" ? entity.username.toLowerCase() : "";
      if (handle && handle === wanted) return entity as EntityLike;
    }
  } catch (error) {
    if (isDeadlineError(error)) throw error;
    /* 忽略 */
  }
  return null;
}

/**
 * 解析目标实体。做法和 bncr 的 HumanTG 适配器一致（三层兜底）：
 *
 *   1. 直接 getEntity（命中 session 里的实体缓存最快）
 *   2. 失败且是 "Could not find the input entity" → `getDialogs()` 预热缓存后重试
 *      （teleproto 解析数字 id 需要 access_hash，而 access_hash 只有"见过"对方才有）
 *   3. 还是不行就报出可操作的错误
 *
 * 我们的 client 每次执行都是新建的，所以第 2 步是常态，不能省。
 */
export async function resolveEntity(client: TelegramClient, target: Target | string): Promise<EntityLike> {
  const ref = targetRef(target);
  const peer = inputPeerFromTarget(target);
  if (!ref && !peer) throw new Error("目标为空");

  const attempts: unknown[] = [];
  if (ref) attempts.push(ref);
  if (peer) attempts.push(peer);

  const tryAll = async (): Promise<{ entity?: EntityLike; error?: unknown }> => {
    let lastError: unknown = null;
    for (const attempt of attempts) {
      try {
        return { entity: (await client.getEntity(attempt as never)) as EntityLike };
      } catch (error) {
        if (isDeadlineError(error)) throw error;
        lastError = error;
      }
    }
    return { error: lastError };
  };

  const first = await tryAll();
  if (first.entity) return first.entity;

  const message = errorMessage(first.error).toUpperCase();
  const isEntityError = message.includes("INPUT ENTITY") || message.includes("COULD NOT FIND");

  if (isEntityError) {
    try {
      // getDialogs 会把最近对话的实体写进 session 缓存
      await client.getDialogs({ limit: 100 });
    } catch (error) {
      if (isDeadlineError(error)) throw error;
      /* 拉不到对话就继续走报错 */
    }
    const second = await tryAll();
    if (second.entity) return second.entity;
  }

  // 最后兜底：contacts.resolveUsername 失败时，直接在对话列表里按 username 找
  const username = typeof target === "string" ? target.replace(/^@/, "") : target.username;
  if (username && /^[A-Za-z0-9_]{3,}$/.test(username)) {
    const found = await findEntityByUsername(client, username);
    if (found) return found;
  }

  const rawMessage = errorMessage(first.error);
  // 连接类错误跟"目标"无关，原样抛出，避免误导（例如 Disconnected from dc 5）
  if (/disconnect|not connected|socket|timeout|network|closed/i.test(rawMessage)) {
    throw new Error(`连接中断：${rawMessage}`);
  }

  throw new Error(
    `无法解析目标「${ref || (peer ? "access_hash" : "")}」：${rawMessage}；` +
      `私有机器人请先在 Telegram 里和它对话，或把任务目标改成 @username`,
  );
}

/**
 * 判断目标是机器人 / 普通用户 / 群组 / 频道。
 *
 * 为什么要区分：签到类机器人只回**文本**（不是按钮），群组里则是"别人发的第一条消息"，
 * 点按钮的流程里"回复"就是那条新菜单。上层据此决定等什么、日志里怎么说。
 */
export function classifyPeer(entity: unknown): PeerKind {
  const value = entity as
    | { bot?: boolean; className?: string; _?: string; megagroup?: boolean; broadcast?: boolean }
    | null
    | undefined;
  if (!value) return "user";
  if (value.bot === true) return "bot";

  const className = String(value.className ?? value._ ?? "");
  if (/Channel/i.test(className)) {
    if (value.broadcast === true) return "channel";
    if (value.megagroup === true) return "group";
    return value.broadcast === false ? "group" : "channel";
  }
  if (/Chat/i.test(className)) return "group";
  return "user";
}

/**
 * 从最近的消息里挑出「最后一步之后、对方发的全部消息」（按 id 升序）。
 *
 * `out` 表示消息是我们自己发的（自己的账号），必须排除；群组里任何人发的都算。
 */
export function pickPeerReplies<T extends { id: number; out?: boolean; message?: string }>(
  messages: T[],
  afterId: number,
): T[] {
  return messages
    .filter((message) => message.id > afterId && !message.out)
    .slice()
    .sort((a, b) => a.id - b.id);
}

/** 从最近的消息里挑出「最后一步之后、对方发的第一条」 */
export function pickFirstPeerReply<T extends { id: number; out?: boolean; message?: string }>(
  messages: T[],
  afterId: number,
): T | null {
  return pickPeerReplies(messages, afterId)[0] ?? null;
}

export interface ButtonInfo {
  row: number;
  column: number;
  text: string;
  kind: "callback" | "url" | "webview" | "switch" | "text" | "other";
  data?: Buffer;
  url?: string;
  /** switch_inline 按钮要带的 query */
  query?: string;
  /** TL 里的类名，排查时有用 */
  className?: string;
  /** layer 232: KeyboardInlineButton 里的 type 类名（InlineButtonTypeCallback 等） */
  typeClassName?: string;
}

/** 去掉空格、emoji、标点后的文本，用于按钮匹配（机器人常在按钮前加图标） */
export function normalizeButtonText(value: string): string {
  return value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

type ButtonLike = {
  className?: string;
  text?: string;
  data?: Buffer | Uint8Array;
  url?: string;
  type?: {
    className?: string;
    data?: Buffer | Uint8Array;
    url?: string;
    query?: string;
  };
};

/**
 * 解析一条消息上的按钮。
 *
 * 注意 layer 232 的 inline 按钮结构换成了
 *   KeyboardInlineButton { text, type: InlineButtonTypeCallback { data } | InlineButtonTypeUrl { url } | … }
 * 老版本则是 KeyboardButtonCallback { text, data } / KeyboardButtonUrl { text, url }。
 * 两种都要认，否则会出现「按钮匹配上了但点不动」。
 */
export function flattenButtons(message: Api.Message): ButtonInfo[] {
  const markup = (message as { replyMarkup?: unknown }).replyMarkup;
  if (!markup || typeof markup !== "object") return [];
  const rows = (markup as { rows?: Array<{ buttons?: unknown[] }> }).rows;
  if (!Array.isArray(rows)) return [];

  const result: ButtonInfo[] = [];
  rows.forEach((row, rowIndex) => {
    const buttons = Array.isArray(row.buttons) ? row.buttons : [];
    buttons.forEach((raw, columnIndex) => {
      const button = raw as ButtonLike;
      const className = button.className ?? "KeyboardButton";
      const type = button.type as Record<string, unknown> | undefined;
      const typeClassName = typeof type?.className === "string" ? type.className : undefined;
      const text = String(button.text ?? "");

      // 不依赖类名判断：谁的字段有值就是哪种按钮（layer 232 换过结构，
      // 老结构把 data/url 直接放按钮上，新结构放在 type 里）
      const data = (button.data ?? type?.data) as Buffer | Uint8Array | undefined;
      const url = (button.url ?? type?.url) as string | undefined;
      const query = type?.query as string | undefined;

      let kind: ButtonInfo["kind"] = "other";
      if (data !== undefined && data !== null) {
        kind = "callback";
      } else if (url) {
        kind = /WebView/i.test(`${typeClassName ?? ""}${className}`) ? "webview" : "url";
      } else if (query !== undefined) {
        kind = "switch";
      } else if (
        !type ||
        typeClassName === "ButtonTypeDefault" ||
        // 老结构的普通键盘按钮没有任何 type 字段
        className === "KeyboardButton"
      ) {
        // 普通键盘按钮（reply keyboard）："点击" = 把按钮文本当成消息发出去
        kind = "text";
      }

      result.push({
        row: rowIndex,
        column: columnIndex,
        text,
        kind,
        data: data ? Buffer.from(data as Uint8Array) : undefined,
        url,
        query,
        className,
        typeClassName,
      });
    });
  });
  return result;
}

export function hasButtons(message: Api.Message): boolean {
  return flattenButtons(message).length > 0;
}

export function selectButton(buttons: ButtonInfo[], step: Step): ButtonInfo | null {
  const wanted = (step.text ?? "").trim();
  if (wanted) {
    // 1) 原样精确
    const exact = buttons.find((button) => button.text.trim() === wanted);
    if (exact) return exact;
    // 2) 去掉空格/图标/标点后比较（机器人按钮常带 👤✅ 这类前缀）
    const normalized = normalizeButtonText(wanted);
    if (normalized) {
      const normalizedMatch = buttons.find((button) => normalizeButtonText(button.text).includes(normalized));
      if (normalizedMatch) return normalizedMatch;
    }
    // 3) 大小写不敏感包含
    const lower = wanted.toLowerCase();
    const insensitive = buttons.find((button) => button.text.toLowerCase().includes(lower));
    if (insensitive) return insensitive;
    return null;
  }
  const row = step.row ?? 0;
  const column = step.column ?? 0;
  return buttons.find((button) => button.row === row && button.column === column) ?? null;
}

export function describeButtons(buttons: ButtonInfo[], limit = 20): string {
  if (!buttons.length) return "（无按钮）";
  const rows = new Map<number, ButtonInfo[]>();
  for (const button of buttons.slice(0, limit)) {
    const list = rows.get(button.row) ?? [];
    list.push(button);
    rows.set(button.row, list);
  }
  const lines = [...rows.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, items]) => {
      const cells = items
        .slice()
        .sort((a, b) => a.column - b.column)
        .map((button) => `[${button.row},${button.column}] ${button.text || "(无文本)"}`);
      return `  ${cells.join(" | ")}`;
    });
  if (buttons.length > limit) lines.push(`  …（共 ${buttons.length} 个）`);
  return lines.join("\n");
}

/** 把原始 replyMarkup 压成一行短文本，用于日志排查 */
export function describeRawMarkup(message: Api.Message, limit = 700): string {
  try {
    const markup = (message as { replyMarkup?: unknown }).replyMarkup;
    if (!markup) return "无 replyMarkup";
    const json = JSON.stringify(markup, (_key, value) => {
      if (value && typeof value === "object" && "className" in value) {
        const obj = value as { className?: string; data?: unknown; url?: unknown; text?: unknown; type?: unknown };
        return {
          className: obj.className,
          text: obj.text,
          url: obj.url,
          hasData: obj.data !== undefined,
          dataLength: obj.data && typeof obj === "object" && "length" in (obj.data as object) ? (obj.data as { length?: number }).length : undefined,
          type: obj.type,
        };
      }
      return value;
    });
    return json.length > limit ? `${json.slice(0, limit)}…` : json;
  } catch (error) {
    return `原始 markup 序列化失败：${errorMessage(error)}`;
  }
}

/** 同一套按钮的"指纹"：用来判断点完之后菜单到底变没变（机器人常原地编辑同一条消息） */
export function buttonSignature(buttons: ButtonInfo[]): string {
  return buttons.map((button) => `${button.row},${button.column}:${button.kind}:${button.text}`).join("|");
}

/**
 * 拉最近的消息（按 id 升序）。
 *
 * threadId 存在时传 teleproto 的 `topMsgId`（1.232.0 里它走 messages.Search 分支并按话题过滤）。
 * 话题读取失败**不回退读全群**：回退会把其他话题的回复 / 按钮当成本话题的回执，比明确失败更危险。
 */
async function fetchRecent(
  client: TelegramClient,
  entity: EntityLike,
  limit = 12,
  threadId?: number | null,
): Promise<Api.Message[]> {
  const params = threadId ? { limit, topMsgId: threadId } : { limit };
  const messages = (await client.getMessages(entity as never, params as never)) as Api.Message[];
  return messages.slice().sort((a, b) => a.id - b.id);
}

async function latestMessageId(
  client: TelegramClient,
  entity: EntityLike,
  threadId?: number | null,
): Promise<number | null> {
  try {
    const messages = await fetchRecent(client, entity, 1, threadId);
    return messages.length ? messages[messages.length - 1].id : 0;
  } catch {
    // 区分「话题/会话为空」和「读取失败」：失败时返回 null，调用方不得把它当成 0 继续放宽边界
    return null;
  }
}

/**
 * 点击后被机器人原地编辑（不产生新 id、按钮可能已移除）的消息：按 id 重读当前文本。
 * 只检查「本次（最后一次）点击」锚定的那条消息；只有重读成功、且文本确实与点击前不同
 * 才作为「动作之后的回复」参与关键词判定；重读失败按未编辑处理，不用点击前的旧文本冒充新回复。
 */
async function editedClickReply(
  client: TelegramClient,
  entity: EntityLike,
  pre: { msgId: number; text: string } | null,
): Promise<string[]> {
  if (!pre) return [];
  try {
    const [fresh] = (await client.getMessages(entity as never, { ids: [pre.msgId] })) as Api.Message[];
    if (!fresh || fresh.id !== pre.msgId) return [];
    const text = String(fresh.message ?? "").trim();
    return text && text !== pre.text.trim() ? [text] : [];
  } catch {
    return [];
  }
}

interface InteractiveMessage {
  message: Api.Message;
  buttons: ButtonInfo[];
}

interface InteractiveSkip {
  msgId: number;
  signature: string;
}

/**
 * 轮询等待「带按钮的消息」，同时容忍机器人编辑同一条消息（而不是发新消息）的情况。
 *
 * @param skip 刚点过的那一套按钮：机器人若原地编辑同一条消息，按钮指纹变了才算"新菜单"，
 *             否则会把同一个按钮再点一次。
 */
async function waitForInteractive(
  client: TelegramClient,
  entity: EntityLike,
  afterId: number,
  deadline: number,
  hooks: ExecHooks,
  options: {
    pollIntervalMs: number;
    skip?: InteractiveSkip;
    threadId?: number | null;
    isCancelled?: () => boolean;
    /** 下一步是条件步骤时：一旦收到新的对方文本回复就提前返回，交给 branch 判定 */
    stopOnPeerReply?: boolean;
  },
): Promise<InteractiveMessage | null> {
  while (Date.now() < deadline) {
    if (options.isCancelled?.()) return null;
    let messages: Api.Message[] = [];
    try {
      messages = await fetchRecent(client, entity, 12, options.threadId);
    } catch (error) {
      hooks.log("warn", `拉取消息失败：${errorMessage(error)}`);
    }
    if (options.isCancelled?.()) return null;
    const candidates = messages.filter((message) => message.id >= afterId);
    for (const message of candidates.slice().reverse()) {
      const buttons = flattenButtons(message);
      if (!buttons.length) continue;
      const skip = options.skip;
      if (skip && message.id === skip.msgId && buttonSignature(buttons) === skip.signature) continue;
      return { message, buttons };
    }
    if (options.stopOnPeerReply) {
      const peerArrived = candidates.some((message) => {
        if (message.out) return false;
        const skip = options.skip;
        if (skip && message.id === skip.msgId && buttonSignature(flattenButtons(message)) === skip.signature) {
          return false;
        }
        return true;
      });
      if (peerArrived) return null;
    }
    await sleep(options.pollIntervalMs);
  }
  return null;
}

/**
 * 兜底：用 teleproto 自带的 `message.buttons` + `MessageButton.click()`。
 * HumanTG 适配器就是走这条路（它对按钮类型、switch_inline、password 的处理更全）。
 * 我们的手写实现覆盖不到的类型（或 layer 差异）就交给它。
 */
/**
 * 等「对方的回复」。和 waitForInteractive 的区别：这里不限按钮，纯文本也算。
 * 返回边界之后的全部非本人消息（按 id 升序），首条空文本不足以结束等待。
 */
async function waitForPeerReplies(
  client: TelegramClient,
  entity: EntityLike,
  afterId: number,
  deadline: number,
  hooks: ExecHooks,
  options: {
    pollIntervalMs: number;
    threadId?: number | null;
    isCancelled?: () => boolean;
  },
): Promise<Api.Message[]> {
  let latest: Api.Message[] = [];
  let lastSignature = "";
  let seenReply = false;
  while (Date.now() < deadline) {
    if (options.isCancelled?.()) return latest;
    let messages: Api.Message[] = [];
    try {
      messages = await fetchRecent(client, entity, 30, options.threadId);
    } catch (error) {
      hooks.log("warn", `拉取消息失败：${errorMessage(error)}`);
    }
    if (options.isCancelled?.()) return latest;
    const replies = pickPeerReplies(messages, afterId);
    const nonEmpty = replies.filter((message) => String(message.message ?? "").trim());
    if (nonEmpty.length) {
      latest = replies;
      const signature = nonEmpty
        .map((message) => `${message.id}:${String(message.message ?? "").trim()}`)
        .join("\u0000");
      // 首条回复后多等一个短轮询窗口，收齐机器人随后连续发送的补充回复
      if (seenReply && signature === lastSignature) return latest;
      seenReply = true;
      lastSignature = signature;
    }
    const interval = seenReply
      ? Math.min(options.pollIntervalMs, 500)
      : options.pollIntervalMs;
    await sleep(Math.min(interval, Math.max(0, deadline - Date.now())));
  }
  return latest;
}

interface ClickOutcome {
  /** 写进步骤日志的说明 */
  note: string;
  /** 机器人通过 callback 弹窗给出的文本（用于最终回复与关键词判定） */
  callbackText: string | null;
  /** 仅真正点击失败（含按钮类型不支持点击）时设置；成功 / 已执行的分支不设 */
  failed?: string;
  /** 键盘 / 兜底分支真实发出的消息 id（callback 点击没有消息 id） */
  sentMessageId?: number;
  /** 真正产生副作用前发现任务已删除 */
  cancelled?: boolean;
}

/**
 * 服务端明确拒绝（确定没有执行点击）的 400 参数类错误——只有这些才允许改用 teleproto 助手再点一次。
 * 超时 / 断线 / 连接类错误时请求可能已经到达，重放会重复触发按钮（约束 10）。
 */
function isDefiniteCallbackRejection(message: string): boolean {
  return /BUTTON_DATA_INVALID|MESSAGE_ID_INVALID|DATA_INVALID|BUTTON_NOT_FOUND|MESSAGE_EMPTY/i.test(message);
}

async function clickWithTeleprotoHelper(
  message: Api.Message,
  button: ButtonInfo,
  isCancelled?: () => boolean,
): Promise<ClickOutcome | null> {
  const grid = (message as unknown as { buttons?: Array<Array<{ text?: string; click?: () => Promise<unknown> }>> }).buttons;
  if (!Array.isArray(grid) || !grid.length) return null;

  const flat = grid.flat().filter(Boolean);
  const wanted = normalizeButtonText(button.text);
  const match =
    flat.find((item) => normalizeButtonText(String(item?.text ?? "")) === wanted) ??
    (wanted ? flat.find((item) => normalizeButtonText(String(item?.text ?? "")).includes(wanted)) : undefined);
  const target = match ?? grid[button.row]?.[button.column];
  if (!target || typeof target.click !== "function") return null;
  if (isCancelled?.()) return { note: "", callbackText: null, cancelled: true };

  try {
    const result = (await target.click()) as { message?: string } | undefined;
    const text = result && typeof result === "object" && result.message ? String(result.message) : "";
    return { note: text ? `机器人回应：${text}` : "", callbackText: text || null };
  } catch (error) {
    if (isBudgetExhaustedError(error)) throw error;
    const reason = errorMessage(error);
    return { note: `teleproto 点击失败：${reason}`, callbackText: null, failed: `teleproto 点击失败：${reason}` };
  }
}

async function clickButton(
  client: TelegramClient,
  entity: EntityLike,
  message: Api.Message,
  button: ButtonInfo,
  topicId?: number,
  isCancelled?: () => boolean,
): Promise<ClickOutcome> {
  if (button.kind === "callback") {
    try {
      const peer = await client.getInputEntity(entity as never);
      if (isCancelled?.()) return { note: "", callbackText: null, cancelled: true };
      const answer = (await client.invoke(
        new Api.messages.GetBotCallbackAnswer({
          peer: peer as Api.TypeEntityLike,
          msgId: message.id,
          data: button.data,
        }),
      )) as { message?: string };
      const text = answer?.message ? String(answer.message) : "";
      return { note: text ? `机器人回应：${text}` : "", callbackText: text || null };
    } catch (error) {
      if (isBudgetExhaustedError(error)) throw error;
      const reason = errorMessage(error);
      // 超时 / 断线等「不确定是否已执行」的错误不重放，按点击失败上报
      if (!isDefiniteCallbackRejection(reason)) {
        return { note: `点击失败：${reason}`, callbackText: null, failed: reason };
      }
      if (isCancelled?.()) return { note: "", callbackText: null, cancelled: true };
      const fallback = await clickWithTeleprotoHelper(message, button, isCancelled);
      if (fallback !== null) {
        return {
          note: `直接调用失败（${reason}），改用 teleproto 助手：${fallback.note || "已点击"}`,
          callbackText: fallback.callbackText,
          ...(fallback.cancelled ? { cancelled: true } : {}),
          ...(fallback.failed ? { failed: fallback.failed } : {}),
        };
      }
      throw error;
    }
  }
  if (button.kind === "text") {
    // reply keyboard：点它的等价操作就是把按钮文本（含 emoji 前缀）发出去
    if (isCancelled?.()) return { note: "", callbackText: null, cancelled: true };
    const sent = (await client.sendMessage(entity as never, {
      message: button.text,
      parseMode: false,
      replyTo: topicId,
    })) as Api.Message;
    return {
      note: `已按键盘按钮发送「${button.text}」`,
      callbackText: null,
      ...(sent?.id ? { sentMessageId: sent.id } : {}),
    };
  }
  if (button.kind === "url") {
    return {
      note: `「${button.text}」是链接按钮，无法点击：${button.url ?? ""}`,
      callbackText: null,
      failed: `「${button.text}」是链接按钮，无法点击`,
    };
  }
  if (button.kind === "webview") {
    return {
      note: `「${button.text}」是 webview 按钮，无法点击`,
      callbackText: null,
      failed: `「${button.text}」是 webview 按钮，无法点击`,
    };
  }
  if (button.kind === "switch") {
    return {
      note: `「${button.text}」是 switch_inline 按钮，无法点击`,
      callbackText: null,
      failed: `「${button.text}」是 switch_inline 按钮，无法点击`,
    };
  }
  if (isCancelled?.()) return { note: "", callbackText: null, cancelled: true };
  const fallback = await clickWithTeleprotoHelper(message, button, isCancelled);
  if (fallback !== null) {
    return {
      note: `类型未识别，改用 teleproto 助手：${fallback.note || "已点击"}`,
      callbackText: fallback.callbackText,
      ...(fallback.cancelled ? { cancelled: true } : {}),
      ...(fallback.failed ? { failed: fallback.failed } : {}),
    };
  }

  // 最后兜底：当成普通键盘按钮，把文本发出去（多数机器人靠文本匹配）
  if (button.text) {
    if (isCancelled?.()) return { note: "", callbackText: null, cancelled: true };
    const sent = (await client.sendMessage(entity as never, {
      message: button.text,
      parseMode: false,
      replyTo: topicId,
    })) as Api.Message;
    return {
      note: `类型未识别（${button.typeClassName ?? button.className}），已按键盘按钮发送「${button.text}」`,
      callbackText: null,
      ...(sent?.id ? { sentMessageId: sent.id } : {}),
    };
  }
  return { note: `「${button.text}」类型不支持点击`, callbackText: null, failed: `「${button.text}」类型不支持点击` };
}

function pickRandom(options: string[]): string {
  return options[Math.floor(Math.random() * options.length)] ?? "";
}

/**
 * 一次执行最多能占多久（毫秒）。
 *
 * 估算方式：按步骤类型累加最坏情况 —— 等待步骤按秒数、点击步骤按「等菜单 + 等新菜单」、
 * 其余步骤按步骤间隔，最后加上关键词判定的超时。夹在 30 秒 ~ 4 分钟之间：
 * 再短会误伤正常任务，再长就有被 DO 驱逐、把 alarm 批次拖爆的风险。
 */
export function taskBudgetMs(
  task: Pick<Task, "steps" | "timeoutSeconds" | "stepDelaySeconds">,
  options: { pollIntervalMs?: number; stepWaitMs?: number } = {},
): number {
  const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
  const stepWait = clamp(options.stepWaitMs ?? 30_000, 500, 300_000);
  const poll = clamp(options.pollIntervalMs ?? 3000, 500, 30_000);
  const delay = clamp(Number(task.stepDelaySeconds ?? 3), 0, 60) * 1000;
  const keywordWait = clamp(Number(task.timeoutSeconds ?? 30), 5, 90) * 1000;

  let total = 0;
  for (const step of task.steps ?? []) {
    if (step.type === "wait") {
      total += clamp(Number(step.seconds ?? 3), 0, 600) * 1000;
    } else if (step.type === "click") {
      total += stepWait * 2 + poll;
    } else if (step.type === "branch") {
      // 条件步骤需要等上一步回复；click 动作本身也要等菜单与回复
      total += stepWait + poll;
      if (step.then?.action === "click") total += stepWait * 2 + poll;
    } else {
      total += delay;
    }
  }

  return clamp(total + keywordWait, 30_000, 4 * 60_000);
}

export interface ExecuteOptions {
  /** 上一次运行发出的消息 id，用于按需清理 */
  previousSent?: number[];
  /** 已经解析好的目标实体（agent 侧解析一次后传进来，避免重复 getEntity/getDialogs） */
  entity?: EntityLike;
  hooks: ExecHooks;
  /** 等待下一步按钮时，每次检测的间隔（毫秒，默认 3000） */
  pollIntervalMs?: number;
  /** 单次最多等待多久（毫秒，默认 30000） */
  stepWaitMs?: number;
  /** 任务是否已被删除（每个会产生副作用的步骤前复查，已删除则停止后续动作） */
  isCancelled?: () => boolean;
  /** tick 全局绝对截止时间：与任务自身预算取较早者，避免挤占同一轮的其他工作 */
  deadline?: number;
}

export async function executeTask(
  client: TelegramClient,
  task: Task,
  options: ExecuteOptions,
): Promise<ExecuteOutcome> {
  const { hooks } = options;
  const detail: string[] = [];
  const marker = (level: LogLevel) => (level === "error" ? "✗" : level === "warn" ? "!" : "·");
  const note = (level: LogLevel, message: string) => {
    detail.push(`${marker(level)} ${message}`);
    hooks.log(level, message);
  };
  /** 机器人回复按原样换行记进详情；单行回复仍然接在标题后面，保持紧凑 */
  const noteReply = (level: LogLevel, head: string, text: string) => {
    const body = formatReply(text);
    const block = body.includes("\n")
      ? `${head}\n${body
          .split("\n")
          .map((line) => (line ? `  ${line}` : ""))
          .join("\n")}`
      : `${head}${body}`;
    detail.push(`${marker(level)} ${block}`);
    hooks.log(level, block);
  };

  const entity = options.entity ?? (await resolveEntity(client, task.target));
  const chatId = String((entity as { id?: unknown }).id ?? task.target.id);
  const peerKind = classifyPeer(entity);
  const peerLabel = { bot: "机器人", user: "用户", group: "群组", channel: "频道" }[peerKind];
  const timeoutMs = Math.max(5, Math.min(90, task.timeoutSeconds || 30)) * 1000;
  /** 每等待一次机器人回复的超时时间（从每次等待开始算，不被步骤间隔吃掉） */
  const interactiveDeadline = () => Date.now() + timeoutMs;
  /** 检测间隔 / 单次最长等待（设置里可调，默认 3s 一次、最多 30s） */
  const pollIntervalMs = Math.max(500, Math.min(30_000, options.pollIntervalMs ?? 3000));
  const stepWaitDeadline = () => Date.now() + Math.max(pollIntervalMs, Math.min(300_000, options.stepWaitMs ?? 30_000));
  const stepDelayMs = Math.max(0, Math.min(60, task.stepDelaySeconds ?? 3)) * 1000;
  const sent: number[] = [];
  const replies: ExecuteReply[] = [];
  const seenReplyIds = new Set<number>();
  const recordReply = (stepIndex: number, text: string | null | undefined, messageId?: number | null) => {
    const value = String(text ?? "").trim();
    if (!value) return;
    if (typeof messageId === "number" && messageId > 0) {
      if (seenReplyIds.has(messageId)) return;
      seenReplyIds.add(messageId);
    }
    replies.push({ stepIndex: Math.max(0, stepIndex), text: value, at: Date.now() });
  };
  /** 最后一次点击的 callback 文本；后续文本动作会清空 */
  let lastCallbackText: string | null = null;
  /**
   * 整任务时间预算：一次 tick/alarm 的可用时间有限，多目标 × 多步骤很容易超。
   * 超出预算就停止后续步骤并如实记账，而不是跑到被驱逐。
   */
  const budgetMs = taskBudgetMs(task, { pollIntervalMs, stepWaitMs: options.stepWaitMs ?? 30_000 });
  const ownDeadline = Date.now() + budgetMs;
  const deadline =
    options.deadline !== undefined ? Math.min(ownDeadline, options.deadline) : ownDeadline;
  let budgetExceeded = false;
  /** 出错或没找到按钮的步骤数（用于判定整体结果） */
  let stepFailures = 0;
  let lastStepError = "";
  let lastFailureKind: FailureKind | undefined;
  let sideEffect = false;
  let successGuard = false;
  const fail = (message: string, level: LogLevel = "error", kind?: FailureKind) => {
    stepFailures += 1;
    lastStepError = message;
    lastFailureKind = kind ?? classifyFailureMessage(message);
    note(level, message);
  };

  const lastReplySnapshot = () => {
    const last = replies.length ? replies[replies.length - 1] : null;
    return last ? { replyText: oneLine(last.text), replyFullText: last.text } : { replyText: null, replyFullText: null };
  };
  const buildOutcome = (input: {
    ok: boolean;
    message: string;
    cancelled?: boolean;
    replyText?: string | null;
    replyId?: number | null;
    replyFullText?: string | null;
    failureKind?: FailureKind;
    retryRequested?: boolean;
    successGuard?: boolean;
  }): ExecuteOutcome => ({
    ok: input.ok,
    ...(input.cancelled ? { cancelled: true } : {}),
    message: input.message,
    detail: detail.join("\n"),
    sent,
    chatId,
    peerKind,
    replyText: input.replyText ?? null,
    replyId: input.replyId ?? null,
    replyFullText: input.replyFullText ?? null,
    replies: replies.slice(),
    sideEffect,
    ...(input.failureKind ? { failureKind: input.failureKind } : {}),
    ...(input.retryRequested ? { retryRequested: true } : {}),
    ...(input.successGuard ? { successGuard: true } : {}),
  });

  if (!task.steps.length) {
    return buildOutcome({
      ok: false,
      message: "没有可执行的步骤",
      failureKind: "config",
    });
  }

  const cancelledOutcome = (): ExecuteOutcome =>
    buildOutcome({ ok: false, cancelled: true, message: "任务已删除，停止执行" });

  if (options.isCancelled?.()) return cancelledOutcome();

  if (task.cleanupPrevious && options.previousSent?.length) {
    try {
      await client.deleteMessages(entity as never, options.previousSent, { revoke: true });
      note("info", `清理上次发送的 ${options.previousSent.length} 条消息`);
    } catch (error) {
      note("warn", `清理上次消息失败：${errorMessage(error)}`);
    }
  }

  note("info", `目标类型：${peerLabel}`);

  /** 任务话题：目标自己的 threadId 优先于任务级 threadId（发送与读取共用同一话题） */
  const topicId = task.target.threadId ?? task.threadId ?? undefined;
  const isCancelled = () => Boolean(options.isCancelled?.());
  let baselineRaw = await latestMessageId(client, entity, topicId);
  if (isCancelled()) return cancelledOutcome();
  if (baselineRaw === null) {
    // 复用连接/瞬时抖动：重试一次；仍失败则明确失败，不能退化成 0 放宽动作边界
    baselineRaw = await latestMessageId(client, entity, topicId);
    if (isCancelled()) return cancelledOutcome();
  }
  if (baselineRaw === null) {
    const message = "读取最新消息失败，无法建立执行基线";
    note("warn", message);
    return buildOutcome({ ok: false, message, failureKind: "timeout" });
  }
  const baseline = baselineRaw;
  let interactive: InteractiveMessage | null = null;
  let cursorId = baseline;
  /**
   * 「最后一个动作」的消息边界：文本发送以返回的发送消息 id 为准；点击动作在 RPC 之前
   * 读取一次当前最新消息 id（callback 不返回动作消息 id）。关键词判定只看这个边界之后的回复，
   * 避免把动作之前的消息（例如欢迎语）当成动作的回执。
   */
  let actionFloor = baseline;
  /** 本次（最后一次）点击前被锚定消息的文本：判定时按 id 重读，仅在确实被原地编辑时纳入 */
  let preClickEdit: { msgId: number; text: string } | null = null;
  /** 点击失败后停止后续步骤，不空等新菜单也不再产生副作用 */
  let stopSteps = false;
  /** 各动作边界的消息 id：用于批量读取两次动作之间的非本人消息并关联到上一步 */
  let lastActionStepIndex: number | null = null;
  /** 实际执行到的最后一步下标（skip-next 跳过末尾时不能用数组末项判断收尾策略） */
  let lastExecutedStepIndex = -1;
  let lastActionBoundaryId = baseline;
  const editedState: { last: { stepIndex: number; text: string; msgId: number } | null } = { last: null };
  const editedRecorded = new Set<string>();

  const recordEditedReply = (stepIndex: number, text: string | null | undefined, msgId: number) => {
    const value = String(text ?? "").trim();
    if (!value) return;
    const key = `${stepIndex}\u0000${msgId}\u0000${value}`;
    if (editedRecorded.has(key)) return;
    editedRecorded.add(key);
    replies.push({ stepIndex: Math.max(0, stepIndex), text: value, at: Date.now() });
    editedState.last = { stepIndex: Math.max(0, stepIndex), text: value, msgId };
  };

  const recordedCallbacks = new Set<string>();
  const recordCallbackReply = (stepIndex: number, text: string | null | undefined) => {
    const value = String(text ?? "").trim();
    if (!value) return;
    const normalizedStep = Math.max(0, stepIndex);
    const key = `${normalizedStep}\u0000${value}`;
    if (recordedCallbacks.has(key)) return;
    recordedCallbacks.add(key);
    replies.push({ stepIndex: normalizedStep, text: value, at: Date.now() });
  };

  /** 批量读取边界之后的非本人消息（按 id 升序）并逐条写入 replies[] */
  const collectPeerMessages = async (
    stepIndex: number | null | undefined,
    afterId: number,
    limit = 30,
  ): Promise<Api.Message[]> => {
    if (stepIndex === null || stepIndex === undefined) return [];
    let messages: Api.Message[] = [];
    try {
      messages = await fetchRecent(client, entity, limit, topicId);
    } catch {
      return [];
    }
    const fresh = pickPeerReplies(messages, afterId);
    for (const message of fresh) recordReply(stepIndex, message.message, message.id);
    return fresh;
  };

  /** 批量读取当前动作边界之后的非本人消息，归到上一步（按消息 id 去重） */
  const collectPendingReplies = async (stepIndex: number | null | undefined) => {
    await collectPeerMessages(stepIndex, lastActionBoundaryId);
  };

  const mergePeerMessages = (...groups: Api.Message[][]): Api.Message[] => {
    const byId = new Map<number, Api.Message>();
    for (const group of groups) {
      for (const message of group) {
        if (!message.out && !byId.has(message.id)) byId.set(message.id, message);
      }
    }
    return [...byId.values()].sort((a, b) => a.id - b.id);
  };

  /** 发送文本并推进动作边界（text/random/number 与 branch send 共用） */
  const runSendText = async (stepNo: number, index: number, text: string): Promise<"ok" | "cancelled"> => {
    await collectPendingReplies(lastActionStepIndex);
    if (isCancelled()) return "cancelled";
    // 文本发送会改变会话状态，旧菜单与旧点击回执不能复用；下一步需要按钮时重新等待新菜单
    interactive = null;
    preClickEdit = null;
    lastCallbackText = null;
    // 发起不可逆发送前保守标记副作用；预算耗尽会在 RPC 启动前抛 BudgetExhaustedError，需回滚标记
    const previousSideEffect = sideEffect;
    sideEffect = true;
    let sentMessage: Api.Message;
    try {
      sentMessage = (await client.sendMessage(entity as never, {
        message: text,
        parseMode: false,
        // teleproto 1.232.0 的 _toReplyObject 把数字 replyTo 转成 InputReplyToMessage{replyToMsgId}，
        // 与「只给 topMsgId」生成的结构相同（论坛话题的根消息 id 即 topic id），发送语义保持不变
        replyTo: task.target.threadId ?? task.threadId ?? undefined,
      })) as Api.Message;
    } catch (error) {
      if (isBudgetExhaustedError(error)) sideEffect = previousSideEffect;
      throw error;
    }
    // 文本类动作成为新的“最后一个动作”
    lastActionStepIndex = index;
    if (sentMessage?.id) {
      sent.push(sentMessage.id);
      cursorId = Math.max(cursorId, sentMessage.id);
      actionFloor = Math.max(actionFloor, sentMessage.id);
      lastActionBoundaryId = Math.max(lastActionBoundaryId, sentMessage.id);
    }
    note("info", `步骤${stepNo} 发送「${text}」`);
    return "ok";
  };

  /** 点击按钮并等待后续菜单（click 步骤与 branch click 共用） */
  const runClickStep = async (stepNo: number, index: number, step: Step): Promise<"ok" | "cancelled"> => {
    const candidate: InteractiveMessage | null =
      interactive ??
      (await waitForInteractive(
        client,
        entity,
        cursorId,
        Math.min(interactiveDeadline(), stepWaitDeadline(), deadline),
        hooks,
        { pollIntervalMs, threadId: topicId, isCancelled: options.isCancelled },
      ));
    if (isCancelled()) return "cancelled";
    await collectPendingReplies(lastActionStepIndex ?? index);
    if (isCancelled()) return "cancelled";
    if (!candidate) {
      fail(`步骤${stepNo} 没有等到带按钮的消息`, "warn", "button-missing");
      return "ok";
    }
    interactive = candidate;
    note(
      "info",
      `步骤${stepNo} 消息 #${candidate.message.id} 上有 ${candidate.buttons.length} 个按钮：\n${describeButtons(candidate.buttons)}`,
    );
    let button = selectButton(candidate.buttons, step);
    let buttonMessage = candidate.message;

    // reply keyboard 的菜单常常"沿用旧消息"（机器人只发一条新文本，键盘不变），
    // 所以锚定消息里找不到时，再往更早的历史里捞一次。
    if (!button && step.text) {
      const history = await fetchRecent(client, entity, 15, topicId).catch(() => [] as Api.Message[]);
      for (const older of history.slice().reverse()) {
        if (older.id === candidate.message.id) continue;
        const buttons = flattenButtons(older);
        const found = selectButton(buttons, step);
        if (found) {
          button = found;
          buttonMessage = older;
          interactive = { message: older, buttons };
          note("info", `步骤${stepNo} 按钮「${found.text}」来自更早的消息 #${older.id}`);
          break;
        }
      }
    }

    if (!button) {
      if (isCancelled()) return "cancelled";
      fail(`步骤${stepNo} 没找到按钮「${step.text ?? `${step.row},${step.column}`}」`, "warn", "button-missing");
      note("warn", `原始 markup：${describeRawMarkup(candidate.message)}`);
      return "ok";
    }
    // 点击前记录：①当前最新消息 id 作为动作边界（callback 没有动作消息 id）；
    // ②被锚定消息的文本，判定时按 id 重读以识别「原地编辑」的新回复
    if (isCancelled()) return "cancelled";
    const preClickMax = await latestMessageId(client, entity, topicId);
    if (isCancelled()) return "cancelled";
    if (preClickMax === null) {
      fail(`步骤${stepNo} 读取点击前最新消息失败，未执行点击`, "warn", "timeout");
      preClickEdit = null;
      stopSteps = true;
      return "ok";
    }
    const clickedMessageBefore = {
      msgId: buttonMessage.id,
      text: buttonMessage.message ?? "",
    };
    // 发起点击前保守标记副作用；url/webview/switch 属于确定不会发起 RPC 的预检查错误
    const previousSideEffect = sideEffect;
    if (button.kind !== "url" && button.kind !== "webview" && button.kind !== "switch") {
      sideEffect = true;
    }
    let click: ClickOutcome;
    try {
      click = await clickButton(client, entity, buttonMessage, button, topicId, options.isCancelled);
    } catch (error) {
      if (isBudgetExhaustedError(error)) sideEffect = previousSideEffect;
      throw error;
    }
    if (click.cancelled) return "cancelled";
    note("info", `步骤${stepNo} 点击「${button.text}」`);
    if (click.note) note("info", `步骤${stepNo} ${click.note}`);
    if (click.failed) {
      fail(`步骤${stepNo} 点击失败：${click.failed}`, "warn", classifyFailureMessage(click.failed));
      preClickEdit = null;
      stopSteps = true;
      return "ok";
    }
    lastCallbackText = click.callbackText;
    cursorId = Math.max(cursorId, buttonMessage.id, candidate.message.id, preClickMax);
    actionFloor = Math.max(actionFloor, cursorId);
    lastActionStepIndex = index;
    lastActionBoundaryId = Math.max(preClickMax, click.sentMessageId ?? 0);
    if (click.sentMessageId) {
      sent.push(click.sentMessageId);
      cursorId = Math.max(cursorId, click.sentMessageId);
      actionFloor = Math.max(actionFloor, click.sentMessageId);
      preClickEdit = null;
    } else {
      // 每次新点击覆盖旧记录：只保留「本次点击」锚定消息的编辑结果
      preClickEdit = clickedMessageBefore;
    }

    // 点完之后机器人通常是「新发一条消息」或「原地编辑同一条消息」。
    // 还有下一步时才需要等新菜单；最后一步只短暂补抓，避免白等一整轮。
    const hasNextStep = index < task.steps.length - 1;
    const nextStep = task.steps[index + 1];
    const nextIsBranch = nextStep?.type === "branch";
    const nextBranchNeedsButtons =
      nextIsBranch &&
      typeof nextStep?.when?.buttonExists === "string" &&
      nextStep.when.buttonExists.trim().length > 0;
    const baseDeadline = Math.min(interactiveDeadline(), stepWaitDeadline(), deadline);
    const afterClickDeadline = hasNextStep
      ? baseDeadline
      : Math.min(baseDeadline, Date.now() + Math.min(3_000, stepDelayMs + 2_000));
    const waitSeconds = Math.max(1, Math.round((afterClickDeadline - Date.now()) / 1000));
    // callback 弹窗文本已经是对点击的回应：下一步是不需要按钮的分支时直接交给 branch 判定，不白等新消息
    const callbackAnswersNextBranch = nextIsBranch && !nextBranchNeedsButtons && Boolean(click.callbackText);
    const next = callbackAnswersNextBranch
      ? null
      : await waitForInteractive(
          client,
          entity,
          cursorId,
          afterClickDeadline,
          hooks,
          {
            pollIntervalMs,
            threadId: topicId,
            isCancelled: options.isCancelled,
            skip: { msgId: candidate.message.id, signature: buttonSignature(candidate.buttons) },
            stopOnPeerReply: nextIsBranch,
          },
        );
    if (isCancelled()) return "cancelled";
    if (!next && hasNextStep && !nextIsBranch) {
      note("warn", `步骤${stepNo} 点击后 ${waitSeconds}s 内没有等到新的按钮菜单`);
    }
    interactive = next ?? null;
    // 点击后原地编辑被点击消息（caller 无 callback 弹窗、也没发新消息时同样要记录）
    if (preClickEdit) {
      const editedTexts = await editedClickReply(client, entity, preClickEdit);
      if (isCancelled()) return "cancelled";
      for (const text of editedTexts) recordEditedReply(index, text, preClickEdit.msgId);
    }
    return "ok";
  };

  /** 条件步骤：收集上一步回复与当前按钮（没有上一步回复时返回 null，由 evaluateBranch 判不命中） */
  const prepareBranch = async (
    needsButtons: boolean,
  ): Promise<{
    replyText: string | null;
    buttons: ButtonInfo[];
    menu: InteractiveMessage | null;
    cancelled: boolean;
  }> => {
    if (lastActionStepIndex === null) {
      return { replyText: null, buttons: [], menu: null, cancelled: false };
    }
    const actionIndex = lastActionStepIndex;
    await collectPendingReplies(actionIndex);
    if (isCancelled()) return { replyText: null, buttons: [], menu: null, cancelled: true };
    let menu: InteractiveMessage | null =
      interactive && interactive.message.id >= lastActionBoundaryId ? interactive : null;
    const hasReply = () => Boolean(lastCallbackText) || replies.some((item) => item.stepIndex === actionIndex);
    const findMenu = (messages: Api.Message[]): InteractiveMessage | null => {
      for (const message of messages.slice().reverse()) {
        if (message.out || message.id <= lastActionBoundaryId) continue;
        const buttons = flattenButtons(message);
        if (buttons.length) return { message, buttons };
      }
      return null;
    };
    const ready = () => (needsButtons ? Boolean(menu) : hasReply());
    if (!ready()) {
      const waitLimit = Math.min(interactiveDeadline(), stepWaitDeadline(), deadline);
      while (Date.now() < waitLimit) {
        if (isCancelled()) return { replyText: null, buttons: [], menu: null, cancelled: true };
        let messages: Api.Message[] = [];
        try {
          messages = await fetchRecent(client, entity, 30, topicId);
        } catch (error) {
          hooks.log("warn", `拉取消息失败：${errorMessage(error)}`);
        }
        if (isCancelled()) return { replyText: null, buttons: [], menu: null, cancelled: true };
        for (const message of messages) {
          if (message.out || message.id <= lastActionBoundaryId) continue;
          recordReply(actionIndex, message.message, message.id);
        }
        if (!menu) menu = findMenu(messages);
        if (ready()) break;
        await sleep(pollIntervalMs);
      }
    }
    let replyText: string | null = null;
    for (let i = replies.length - 1; i >= 0; i -= 1) {
      if (replies[i].stepIndex === actionIndex) {
        replyText = replies[i].text;
        break;
      }
    }
    if (!replyText && lastCallbackText) replyText = lastCallbackText;
    return { replyText, buttons: menu?.buttons ?? [], menu, cancelled: false };
  };

  let pc = 0;
  while (pc < task.steps.length) {
    const index = pc;
    const step = task.steps[index];
    const stepNo = index + 1;
    let nextPc = index + 1;
    let skipDelay = false;
    if (options.isCancelled?.()) return cancelledOutcome();
    if (deadline - Date.now() < MIN_RPC_BUDGET_MS) {
      budgetExceeded = true;
      note("warn", `时间预算 ${Math.round(budgetMs / 1000)}s 用完，剩余 ${task.steps.length - pc} 步未执行`);
      break;
    }
    lastExecutedStepIndex = index;
    try {
      switch (step.type) {
        case "text":
        case "random":
        case "number": {
          const text =
            step.type === "text"
              ? (step.text ?? "")
              : step.type === "number"
                ? (step.value ?? "")
                : pickRandom(step.options ?? []);
          if (!text) {
            fail(`步骤${stepNo} 内容为空，跳过`, "warn", "config");
            break;
          }
          const status = await runSendText(stepNo, index, text);
          if (status === "cancelled") return cancelledOutcome();
          break;
        }
        case "wait": {
          const seconds = Math.max(0, Math.min(600, step.seconds ?? 3));
          const remaining = Math.max(0, deadline - Date.now());
          const waitMs = Math.min(seconds * 1000, remaining);
          if (waitMs < seconds * 1000) {
            // 单步等待受整任务预算约束。
            budgetExceeded = true;
            note(
              "warn",
              `步骤${stepNo} 等待 ${seconds}s 会超出时间预算，只等 ${Math.round(waitMs / 1000)}s`,
            );
          } else {
            note("info", `步骤${stepNo} 等待 ${seconds}s`);
          }
          await sleep(waitMs);
          break;
        }
        case "click": {
          const status = await runClickStep(stepNo, index, step);
          if (status === "cancelled") return cancelledOutcome();
          break;
        }
        case "branch": {
          const needsButtons =
            typeof step.when?.buttonExists === "string" && step.when.buttonExists.trim().length > 0;
          const prepared = await prepareBranch(needsButtons);
          if (prepared.cancelled) return cancelledOutcome();
          interactive = prepared.menu;
          const evaluation = evaluateBranch(step, {
            replyText: prepared.replyText,
            buttons: prepared.buttons.map((button) => button.text),
          });
          if (prepared.replyText === null && prepared.buttons.length === 0) {
            note("warn", `步骤${stepNo} 没有上一步回复，条件按不命中处理`);
          }
          if (evaluation.matched) {
            note("info", `步骤${stepNo} 条件命中：${evaluation.conditionLabel} → ${evaluation.actionLabel}`);
          } else {
            note(
              "info",
              `步骤${stepNo} 条件未命中：${evaluation.conditionLabel}${evaluation.reason ? `（${evaluation.reason}）` : ""}`,
            );
          }
          if (!evaluation.matched) break;
          const action = step.then?.action;
          if (action === "stop-ok") {
            const snapshot = lastReplySnapshot();
            successGuard = true;
            if (stepFailures > 0) {
              const failureMessage = `执行失败：${stepFailures} 个步骤出错（${lastStepError || "见步骤日志"}）`;
              note("warn", failureMessage);
              return buildOutcome({
                ok: false,
                message: failureMessage,
                failureKind: lastFailureKind ?? "rejected",
                successGuard: true,
                ...snapshot,
              });
            }
            return buildOutcome({
              ok: true,
              message: `条件命中：${evaluation.conditionLabel}，判成功并停止`,
              successGuard: true,
              ...snapshot,
            });
          }
          if (action === "stop-fail") {
            const snapshot = lastReplySnapshot();
            return buildOutcome({
              ok: false,
              message: `条件命中：${evaluation.conditionLabel}，判失败并停止`,
              failureKind: "rejected",
              ...snapshot,
            });
          }
          if (action === "retry-task") {
            const snapshot = lastReplySnapshot();
            return buildOutcome({
              ok: false,
              message: `条件命中：${evaluation.conditionLabel}，按重试策略稍后重跑`,
              failureKind: "busy",
              retryRequested: true,
              ...snapshot,
            });
          }
          if (action === "skip-next") {
            if (index + 1 < task.steps.length) {
              note("info", `步骤${stepNo} 跳过步骤${index + 2}`);
              nextPc = index + 2;
            } else {
              note("info", `步骤${stepNo} 后面没有可跳过的步骤`);
            }
            skipDelay = true;
            break;
          }
          if (action === "click") {
            const clickStep: Step = {
              type: "click",
              ...((step.then?.text ?? step.text) ? { text: step.then?.text ?? step.text } : {}),
              ...((step.then?.row ?? step.row) !== undefined ? { row: step.then?.row ?? step.row } : {}),
              ...((step.then?.column ?? step.column) !== undefined
                ? { column: step.then?.column ?? step.column }
                : {}),
            };
            const status = await runClickStep(stepNo, index, clickStep);
            if (status === "cancelled") return cancelledOutcome();
            break;
          }
          if (action === "send") {
            const text = step.then?.text ?? step.text ?? "";
            if (!text) {
              fail(`步骤${stepNo} 条件动作内容为空`, "warn", "config");
              break;
            }
            const status = await runSendText(stepNo, index, text);
            if (status === "cancelled") return cancelledOutcome();
            break;
          }
          fail(`步骤${stepNo} 未知条件动作`, "warn", "config");
          break;
        }
        default:
          fail(`未知步骤类型 ${(step as Step).type}`, "warn", "config");
      }
    } catch (error) {
      const message = errorMessage(error);
      if (isBudgetExhaustedError(error)) {
        budgetExceeded = true;
        note("warn", `步骤${stepNo} 时间预算耗尽，RPC 未启动`);
        break;
      }
      fail(`步骤${stepNo} 失败：${message}`, "error", classifyFailureMessage(message));
    }

    if (stopSteps) break;

    // 步骤之间默认停一会儿，给机器人留出响应时间（wait 步骤本身就是等待，不叠加）
    if (!skipDelay && nextPc < task.steps.length && step.type !== "wait" && stepDelayMs > 0) {
      const remainingBudget = deadline - Date.now();
      if (remainingBudget < MIN_RPC_BUDGET_MS) {
        budgetExceeded = true;
        note("warn", "时间预算不足，停止后续步骤");
        break;
      }
      const waitMs = Math.min(stepDelayMs, Math.max(0, remainingBudget - MIN_RPC_BUDGET_MS));
      if (waitMs > 0) {
        note("info", `步骤间等待 ${Math.round(waitMs / 1000)}s`);
        await sleep(waitMs);
      }
    }
    pc = nextPc;
  }

  if (isCancelled()) return cancelledOutcome();
  if (stopSteps) {
    const message = `执行失败：${stepFailures} 个步骤出错（${lastStepError || "见步骤日志"}）`;
    note("warn", message);
    return buildOutcome({
      ok: false,
      message,
      failureKind: lastFailureKind ?? classifyFailureMessage(lastStepError || message),
    });
  }
  if (budgetExceeded) {
    return buildOutcome({ ok: false, message: "超出时间预算，未跑完所有步骤", failureKind: "timeout" });
  }

  // ---------- 最后一步之后的回复 ----------
  // 三步走：① 点完按钮后机器人可能已经发了新消息（新菜单或文字结果）→ 直接用它
  //         ② 否则轮询「对方的第一条消息」（关键词判定 / 文本类最后一步都用这条）
  //         ③ 最后一步是点击、又没有关键词时，也短暂补抓一次，别让多步骤任务"看不到回复"
  const lastStepIndex = Math.max(
    0,
    lastActionStepIndex ?? (lastExecutedStepIndex >= 0 ? lastExecutedStepIndex : task.steps.length - 1),
  );
  const lastStep = task.steps[lastStepIndex];
  const wantsKeyword = Boolean(task.successKeywords?.length);
  const textLikeLastStep =
    lastStep === undefined ||
    lastStep.type === "text" ||
    lastStep.type === "random" ||
    lastStep.type === "number" ||
    (lastStep.type === "branch" && lastStep.then?.action === "send");

  let replyText: string | null = null;
  let replyId: number | null = null;
  let replyFullText: string | null = null;
  const applyReplyMessage = (message: Api.Message, noteNew: boolean): boolean => {
    const raw = String(message.message ?? "").trim();
    if (!raw) return false;
    const changed = replyId !== message.id;
    replyId = message.id;
    replyText = oneLine(raw);
    replyFullText = raw;
    if (noteNew && changed) noteReply("info", `收到${peerLabel}回复 #${message.id}：`, raw);
    return true;
  };
  const applyLastPeerReply = (messages: Api.Message[], noteNew: boolean): boolean => {
    const last = [...messages].reverse().find((message) => String(message.message ?? "").trim());
    return last ? applyReplyMessage(last, noteNew) : false;
  };

  /** 最后一条回复归属的动作步骤（末步是 wait 时归到上一个真实动作） */
  const finalStepIndex = lastActionStepIndex ?? lastStepIndex;
  let collectedPeer = await collectPeerMessages(finalStepIndex, actionFloor);
  if (isCancelled()) return cancelledOutcome();

  // ① 交互消息里已经有对方的文本（点击后机器人发来的新菜单/结果）
  //    条件里用 cursorId 而不是 baseline：点击失败时 interactive 还停在被点的那条菜单上，
  //    那不是"最后一步之后的回复"。
  if (interactive && interactive.message.id > Math.max(baseline, cursorId, actionFloor)) {
    const text = (interactive.message.message ?? "").trim();
    if (text) {
      collectedPeer = mergePeerMessages(collectedPeer, [interactive.message]);
      recordReply(finalStepIndex, text, interactive.message.id);
    }
  }
  applyLastPeerReply(collectedPeer, true);

  // 点击后原地编辑已被识别且没有更新的消息：直接作为最终回复（不依赖成功关键词配置）
  const editedReply = editedState.last;
  if (!replyId && editedReply && editedReply.stepIndex === finalStepIndex) {
    replyId = editedReply.msgId;
    replyText = oneLine(editedReply.text);
    replyFullText = editedReply.text;
    noteReply("info", `收到${peerLabel}回复 #${replyId}：`, editedReply.text);
  }

  const hasCollectedPeer = collectedPeer.some((message) => String(message.message ?? "").trim());
  if (!replyId || hasCollectedPeer) {
    // ② 文本类最后一步 / 配了关键词：等到超时为止；③ 纯点击收尾：短补抓 3 秒
    const fullDeadline = Math.min(interactiveDeadline(), stepWaitDeadline(), deadline);
    const shortDeadline = Math.min(fullDeadline, Date.now() + Math.min(3_000, stepDelayMs + 2_000));
    const replyDeadline = textLikeLastStep || wantsKeyword ? fullDeadline : shortDeadline;

    const found = await waitForPeerReplies(
      client,
      entity,
      actionFloor,
      replyDeadline,
      hooks,
      {
        pollIntervalMs: Math.max(10, Number(options.pollIntervalMs) || pollIntervalMs),
        threadId: topicId,
        isCancelled: options.isCancelled,
      },
    );
    if (isCancelled()) return cancelledOutcome();
    if (found.length) {
      const fresh = await collectPeerMessages(finalStepIndex, actionFloor);
      collectedPeer = mergePeerMessages(collectedPeer, fresh, found);
      for (const message of found) recordReply(finalStepIndex, message.message, message.id);
      applyLastPeerReply(collectedPeer, true);
    } else if (wantsKeyword) {
      note("warn", `等待 ${Math.round((options.stepWaitMs ?? 30_000) / 1000)}s 没等到回复`);
    }
  }

  // 等待期间也可能发生原地编辑：再重读一次，补记到该步骤与最终回复
  const pendingEdit = preClickEdit as { msgId: number; text: string } | null;
  if (pendingEdit) {
    const lateEdited = await editedClickReply(client, entity, pendingEdit);
    if (isCancelled()) return cancelledOutcome();
    for (const text of lateEdited) {
      recordEditedReply(finalStepIndex, text, pendingEdit.msgId);
      if (!replyText) {
        replyId = pendingEdit.msgId;
        replyText = oneLine(text);
        replyFullText = text;
        noteReply("info", `收到${peerLabel}回复 #${replyId}：`, text);
      }
    }
  }

  // callback 弹窗也是机器人的回应：没有新消息时用它作为最终回复
  if (!replyText && lastCallbackText) {
    replyText = oneLine(lastCallbackText);
    replyFullText = lastCallbackText;
  }
  if (lastCallbackText) recordCallbackReply(finalStepIndex, lastCallbackText);

  // ---------- 判定成功 ----------
  let ok = true;
  let message = "执行完成";
  let finalFailureKind: FailureKind | undefined;
  /** 扫描最后一个动作之后的回复（含原地编辑与 callback 文本），判定是否命中成功关键词 */
  const scanSuccessKeywords = async (): Promise<{ cancelled: boolean; texts: string[]; hit: string | null }> => {
    if (isCancelled()) return { cancelled: true, texts: [], hit: null };
    const messages = await fetchRecent(client, entity, 30, topicId).catch(() => [] as Api.Message[]);
    if (isCancelled()) return { cancelled: true, texts: [], hit: null };
    const fresh = pickPeerReplies(messages, actionFloor);
    for (const item of fresh) recordReply(finalStepIndex, item.message, item.id);
    const edited = preClickEdit
      ? await editedClickReply(client, entity, preClickEdit)
      : [];
    if (isCancelled()) return { cancelled: true, texts: [], hit: null };
    if (preClickEdit) {
      for (const text of edited) recordEditedReply(finalStepIndex, text, preClickEdit.msgId);
    }
    if (lastCallbackText) recordCallbackReply(finalStepIndex, lastCallbackText);
    collectedPeer = mergePeerMessages(collectedPeer, fresh);
    applyLastPeerReply(collectedPeer, true);
    const texts = [
      ...fresh.map((item) => (item.message ?? "").trim()),
      ...edited,
      ...(lastCallbackText ? [oneLine(lastCallbackText)] : []),
    ].filter(Boolean);
    const keywords = task.successKeywords ?? [];
    const hit = keywords.find((keyword) => texts.some((text) => text.includes(keyword))) ?? null;
    return { cancelled: false, texts, hit };
  };
  if (stepFailures > 0) {
    // 步骤失败优先：任一步骤出错即任务失败 —— 关键词/回复命中不能掩盖失败的动作；
    // 但仍要扫描关键词：命中说明任务可能已经生效，标记成功护栏避免自动重试重复执行
    ok = false;
    message = `执行失败：${stepFailures} 个步骤出错（${lastStepError || "见步骤日志"}）`;
    finalFailureKind = lastFailureKind ?? classifyFailureMessage(lastStepError || message);
    note("warn", message);
    if (task.successKeywords?.length) {
      const scanned = await scanSuccessKeywords();
      if (scanned.cancelled) return cancelledOutcome();
      if (scanned.hit) {
        successGuard = true;
        note("info", `已命中关键词「${scanned.hit}」（仍有步骤失败，按失败处理且不再自动重试）`);
      }
    }
  } else if (task.successKeywords?.length) {
    // 用「最后一个动作之后」的回复判定（回复可能分好几条）：
    // actionFloor 在文本发送 / 点击时推进，动作之前的历史消息不算
    const scanned = await scanSuccessKeywords();
    if (scanned.cancelled) return cancelledOutcome();
    if (scanned.hit) {
      successGuard = true;
      message = `命中关键词「${scanned.hit}」`;
      note("info", message);
    } else {
      ok = false;
      finalFailureKind = scanned.texts.length ? classifyReplyFailure(scanned.texts) : "no-reply";
      message = `未匹配到关键词（${task.successKeywords.join(" / ")}）`;
      const preview = scanned.texts.slice(-2).join(" | ");
      note("warn", preview ? `${message}；最近回复：${preview.slice(0, 300)}` : message);
    }
  } else if (replyText) {
    message = `执行完成 · 收到回复「${oneLine(replyText, 40)}」`;
  }

  return buildOutcome({
    ok,
    message,
    replyText,
    replyId,
    replyFullText,
    ...(ok ? {} : { failureKind: finalFailureKind ?? "rejected" }),
    successGuard,
  });
}
