/**
 * 触发消息解析器 —— 在收藏夹（或配置的控制会话）里发一条消息就能建任务。
 *
 * 语法：`[时间] [动作...] [修饰符...]`
 *   时间：9.30 / 09:30 / 21：05 / 0930；窗口 9.30-10.30；间隔 每30分 每2小时 2h
 *   动作：普通文本（带空格用引号）/ btn:按钮文本 / btn:0,1 / num:1 / wait:5 / rand:a|b|c / say:文本
 *   修饰：#kw:成功|已签到、#jitter:120、#once、#delete:30、#timeout:40、#delay:3、#thread:12、#name:xxx、#clean
 *   目标：@username 或 到:-1001234567890（否则取转发来源 / 设置里的 defaultTarget）
 *   命令：列表 / 立即 1 / 开启 1 / 关闭 1 / 删除 1 / 帮助
 */
import type {
  BranchAction,
  BranchThen,
  BranchWhen,
  ExtractKind,
  ExtractRule,
  RetryPolicy,
  Schedule,
  Step,
  Target,
  TaskInput,
} from "../types";
import {
  findExtractPreset,
  MAX_EXTRACT_NAME,
  validateExtractPattern,
} from "../metrics";
import {
  DEFAULT_RETRY_ON,
  MAX_BRANCH_STEPS,
  MAX_RETRY_ATTEMPTS,
  MAX_RETRY_BACKOFF_ITEMS,
  MAX_RETRY_BACKOFF_MINUTES,
  RETRY_ON_VALUES,
  describeBranchAction,
  describeBranchCondition,
  normalizeRetryPolicy,
  validateBranchRegex,
} from "../flow";
import { formatTimeOfDay, parseTimeOfDay } from "./time";
import { usernameFromLink } from "../telegram/targets";

export type CommandKind = "create" | "list" | "run" | "enable" | "disable" | "delete" | "help";

export interface ParsedTrigger {
  kind: CommandKind;
  argument?: string;
  task?: TaskInput;
  explanation?: string;
  /** 任务名是自动生成的（没写 #name:）—— 补全目标后应该用最终目标重新生成 */
  autoName?: boolean;
}

export interface TriggerContext {
  defaultTarget?: string;
  /** 触发消息的转发 / 分享来源（分享机器人到收藏夹时会带上） */
  forwarded?: Target | null;
  /** 触发消息所在会话（self = 收藏夹） */
  sourceChat?: Target | null;
  /** 管理界面的「试算」用：允许解析不到目标 */
  allowMissingTarget?: boolean;
}

export type ParseResult = { ok: true; result: ParsedTrigger } | { ok: false; error: string };

const TIME_PREFIX = /^(\d{1,2})[:.：](\d{1,2})-(\d{1,2})[:.：](\d{1,2})$/;
const INTERVAL_PREFIX = /^(?:每|every|interval)(\d+)(秒|s|sec|分钟|分|min|m|小时|h|钟头)$/i;
const SHORT_INTERVAL = /^(\d+)(m|h)$/i;
const ONCE_WORDS = new Set(["once", "一次", "仅一次", "只一次"]);
const DELETE_WORDS = new Set(["删除", "delete", "del", "移除"]);

/** 只包含目标（链接 / @handle）的一行：可以放在带前缀的指令行之前当来源 */
function isTargetOnlyLine(line: string): boolean {
  const tokens = tokenize(line);
  return (
    tokens.length > 0 &&
    tokens.every((token) => usernameFromLink(token) !== null || /^@[A-Za-z0-9_]{3,}$/.test(token))
  );
}

/**
 * 触发前缀（可选）。设置后只有「以它开头的行」才当配置解析，
 * 收藏夹里顺手记的笔记就不会被误解析。
 *
 * 前缀既可以写在消息开头，也可以写在后续行的开头（常见写法：第一行贴机器人链接，
 * 第二行写 `tg 7.10 btn:每日签到`）。指令行之前只保留目标链接 / @handle，其余行丢弃，
 * 避免把备注混进要发送的步骤里。
 *
 * @example stripTriggerPrefix("tg 9.30 签到", "tg") → { matched: true, rest: "9.30 签到" }
 * @example stripTriggerPrefix("https://t.me/bot\ntg 9.30 签到", "tg") → { matched: true, rest: "https://t.me/bot\n9.30 签到" }
 */
export function stripTriggerPrefix(
  text: string,
  prefix: string,
): { matched: boolean; rest: string } {
  const cleanedPrefix = prefix.trim();
  if (!cleanedPrefix) return { matched: true, rest: text };
  const lowerPrefix = cleanedPrefix.toLowerCase();
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trimStart();
    if (!line.toLowerCase().startsWith(lowerPrefix)) continue;
    const restOfLine = line.slice(cleanedPrefix.length).trimStart();
    const preamble = lines.slice(0, index).filter(isTargetOnlyLine);
    return {
      matched: true,
      rest: [...preamble, restOfLine, ...lines.slice(index + 1)].join("\n").trimStart(),
    };
  }
  return { matched: false, rest: text };
}

export interface TokenDetail {
  /** 去掉引号与转义后的值（其他语法继续用值） */
  value: string;
  /** 原始片段（保留引号与转义，提取规则用来做无歧义解析） */
  raw: string;
}

export function tokenizeDetailed(input: string): TokenDetail[] {
  const tokens: TokenDetail[] = [];
  let current = "";
  let quote: string | null = null;
  let tokenStart = -1;

  const flush = (endIndex: number) => {
    if (tokenStart >= 0) {
      if (current) tokens.push({ value: current, raw: input.slice(tokenStart, endIndex).trim() });
      tokenStart = -1;
      current = "";
    }
  };

  for (let i = 0; i < input.length; i += 1) {
    const char = input[i] as string;

    // 反斜杠转义：`\"` → 字面量引号，`\\` → 字面量反斜杠（指令里要能表示引号）
    if (char === "\\") {
      if (tokenStart < 0) tokenStart = i;
      const next = input[i + 1];
      if (next !== undefined) {
        current += next;
        i += 1;
        continue;
      }
      current += char;
      continue;
    }

    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'" || char === "“" || char === "「") {
      if (tokenStart < 0) tokenStart = i;
      quote = char === "“" ? "”" : char === "「" ? "」" : char;
      continue;
    }
    if (char === "”" || char === "」") continue;
    if (/\s/.test(char)) {
      flush(i);
      continue;
    }
    if (tokenStart < 0) tokenStart = i;
    current += char;
  }
  flush(input.length);
  return tokens;
}

export function tokenize(input: string): string[] {
  return tokenizeDetailed(input).map((token) => token.value);
}

export interface TimeToken {
  schedule: Schedule;
  label: string;
}

export function parseTimeToken(token: string): TimeToken | null {
  const window = TIME_PREFIX.exec(token);
  if (window) {
    const start = { hour: Number(window[1]), minute: Number(window[2]) };
    const end = { hour: Number(window[3]), minute: Number(window[4]) };
    if (start.hour < 24 && start.minute < 60 && end.hour < 24 && end.minute < 60) {
      const time = formatTimeOfDay(start.hour, start.minute);
      const windowEnd = formatTimeOfDay(end.hour, end.minute);
      return { schedule: { kind: "window", time, windowEnd }, label: `${time}–${windowEnd} 随机` };
    }
    return null;
  }

  const interval = INTERVAL_PREFIX.exec(token) ?? SHORT_INTERVAL.exec(token);
  if (interval) {
    const amount = Number(interval[1]);
    const unit = (interval[2] ?? "m").toLowerCase();
    const minutes = /h|小时|钟头/.test(unit) ? amount * 60 : /秒|sec|^s$/.test(unit) ? Math.max(1, Math.round(amount / 60)) : amount;
    if (minutes < 1) return null;
    return { schedule: { kind: "interval", intervalMinutes: minutes }, label: `每 ${minutes} 分钟` };
  }

  const time = parseTimeOfDay(token);
  if (time) {
    const label = formatTimeOfDay(time.hour, time.minute);
    return { schedule: { kind: "daily", time: label }, label: `每天 ${label}` };
  }
  return null;
}

/**
 * 在 token 序列里找时间表达式（不要求出现在第一个位置）。
 * 用户可以写 `https://t.me/xxx 9 /start ...` 或 `@bot 9.30 签到`。
 */
export function findTimeToken(tokens: string[]): { index: number; time: TimeToken } | null {
  for (let index = 0; index < tokens.length; index++) {
    const time = parseTimeToken(tokens[index]);
    if (time) return { index, time };
  }
  return null;
}

/**
 * 目标身份 key（去重 / sent 记录 / 前端横幅统一用）：`(username || id).toLowerCase()#<生效话题 id>`。
 * 话题取「目标自己的 threadId，否则继承任务级 threadId」——同一账号的不同话题是不同目标。
 */
export function targetIdentityKey(target: Target | null | undefined, inheritedThreadId?: number | null): string {
  if (!target) return "";
  const handle = String(target.username || target.id || "").toLowerCase();
  const threadId = target.threadId ?? inheritedThreadId ?? "";
  return `${handle}#${threadId}`;
}

/** rand: 的选项只用 `|` 分隔（选项本身可能含逗号，比如「早上好，今天也要开心」） */
function splitOptions(value: string): string[] {
  return value
    .split("|")
    .map((part) => part.trim())
    .filter(Boolean);
}

function splitList(value: string): string[] {
  return value
    .split(/[|,，、]/)
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * 目标里的 `#12` 后缀表示话题 id：`@group#12`、`-1001234#12`。
 * 返回目标本体 + 话题 id（没写就是 undefined）。
 */
function splitThread(value: string): { value: string; threadId?: number } {
  const match = /^(.*?)#(\d{1,12})$/.exec(value.trim());
  if (!match) return { value: value.trim() };
  const threadId = Number(match[2]);
  return { value: match[1].trim(), threadId: Number.isFinite(threadId) && threadId > 0 ? threadId : undefined };
}

function targetFromId(value: string, source?: Target | null): Target {
  const base = value.trim().replace(/^到[:：]/, "").replace(/^(to|at)[:：]/, "");
  const { value: cleaned, threadId } = splitThread(base);
  const linkUsername = usernameFromLink(cleaned);
  if (linkUsername) {
    return { kind: "user", id: linkUsername, username: linkUsername, ...(threadId ? { threadId } : {}) };
  }
  if (cleaned.startsWith("@")) {
    return { kind: "user", id: cleaned.slice(1), username: cleaned.slice(1), ...(threadId ? { threadId } : {}) };
  }
  const kind: Target["kind"] = cleaned.startsWith("-100") ? "channel" : cleaned.startsWith("-") ? "chat" : "user";
  return { kind, id: cleaned, ...(threadId ? { threadId } : {}) };
}

const QUOTE_PAIRS: Record<string, string> = {
  '"': '"',
  "'": "'",
  "“": "”",
  "「": "」",
};

/** 从原始片段读取带引号的一段（支持 `\\` 与 `\<引号>` 转义，保留正则里的 \d 等） */
function readQuotedSegment(raw: string, start: number): { value: string; end: number } | null {
  const opener = raw[start];
  const closer = opener ? QUOTE_PAIRS[opener] : undefined;
  if (!closer) return null;
  let out = "";
  for (let i = start + 1; i < raw.length; i += 1) {
    const ch = raw[i] as string;
    if (ch === "\\") {
      const next = raw[i + 1];
      if (next === undefined) {
        out += "\\";
        break;
      }
      if (next === "\\" || next === '"' || next === "'" || next === closer) {
        out += next;
      } else {
        out += `\\${next}`;
      }
      i += 1;
      continue;
    }
    if (ch === closer) return { value: out, end: i + 1 };
    out += ch;
  }
  return null;
}

/**
 * 解析 `#extract:` 之后的原始片段：
 *  - 预设简写：`积分`
 *  - 完整写法：`"名称":number="/正则/"`（名称含空格/引号/冒号时必须加引号，正则以 `"/.../"` 包裹）
 * 直接基于 raw 解析，名称里的 `:number=` 等分隔符不会和 kind/pattern 边界混淆。
 */
function parseExtractSpec(
  restRaw: string,
  index: number,
): { ok: true; rule: ExtractRule } | { ok: false; error: string } {
  const raw = restRaw.trim();
  if (!raw) {
    return {
      ok: false,
      error: '提取规则不能为空，例如 #extract:积分 或 #extract:"名称":number="/正则/"',
    };
  }

  const readPattern = (wrappedRaw: string): { ok: true; pattern: string } | { ok: false; error: string } => {
    let wrapped = wrappedRaw.trim();
    if (wrapped.startsWith('"') || wrapped.startsWith("'") || wrapped.startsWith("“") || wrapped.startsWith("「")) {
      const quoted = readQuotedSegment(wrapped, 0);
      if (!quoted || wrapped.slice(quoted.end).trim()) {
        return { ok: false, error: "提取规则的正则引号未闭合" };
      }
      wrapped = quoted.value;
    }
    if (!wrapped.startsWith("/") || !wrapped.endsWith("/") || wrapped.length < 2) {
      return { ok: false, error: "提取规则的正则表达式要用 / 包裹，例如 /当前积分[：:]\\s*([\\d,]+)/" };
    }
    return { ok: true, pattern: wrapped.slice(1, -1) };
  };

  const finish = (
    nameRaw: string,
    kindRaw: string,
    patternRaw: string,
  ): { ok: true; rule: ExtractRule } | { ok: false; error: string } => {
    const name = nameRaw.trim();
    if (!name) return { ok: false, error: "提取规则名称不能为空" };
    if (name.length > MAX_EXTRACT_NAME) {
      return { ok: false, error: `提取规则名称不能超过 ${MAX_EXTRACT_NAME} 个字符` };
    }
    const kind = kindRaw.toLowerCase() as ExtractKind;
    const patternResult = readPattern(patternRaw);
    if (!patternResult.ok) return { ok: false, error: `提取规则「${name}」：${patternResult.error}` };
    const validated = validateExtractPattern(patternResult.pattern);
    if (!validated.ok) return { ok: false, error: `提取规则「${name}」：${validated.error}` };
    return { ok: true, rule: { id: `r_${index + 1}`, name, kind, pattern: validated.pattern } };
  };

  // 1) 加引号的名称：`"名称":number="/正则/"`
  if (raw.startsWith('"') || raw.startsWith("'") || raw.startsWith("“") || raw.startsWith("「")) {
    const quoted = readQuotedSegment(raw, 0);
    if (!quoted) return { ok: false, error: "提取规则名称的引号未闭合" };
    const tail = raw.slice(quoted.end);
    const head = /^[:：](number|text)=([\s\S]*)$/i.exec(tail);
    if (!head) {
      return { ok: false, error: '提取规则格式应为 #extract:"名称":number|text="/正则/"' };
    }
    return finish(quoted.value, head[1] ?? "", head[2] ?? "");
  }

  // 2) 未加引号的完整写法（名称里不含冒号）：`名称:number="/正则/"`
  const unquoted = /^([^:：]+)[:：](number|text)=([\s\S]*)$/i.exec(raw);
  if (unquoted) {
    return finish(unquoted[1] ?? "", unquoted[2] ?? "", unquoted[3] ?? "");
  }

  // 3) 预设简写：名称与内置预设完全一致
  const preset = findExtractPreset(raw);
  if (!preset) {
    return {
      ok: false,
      error: `未知的提取预设「${raw.slice(0, 20)}」；自定义规则写成 #extract:"名称":number="/正则/"`,
    };
  }
  return {
    ok: true,
    rule: { id: `r_${index + 1}`, name: preset.name, kind: preset.kind, pattern: preset.pattern },
  };
}

function describeSteps(steps: Step[]): string {
  const parts: string[] = [];
  for (const step of steps) {
    switch (step.type) {
      case "text":
        parts.push(`发送「${step.text}」`);
        break;
      case "random":
        parts.push(`随机发送「${(step.options ?? []).join(" / ")}」`);
        break;
      case "click":
        parts.push(
          step.text !== undefined && step.text !== ""
            ? `点击「${step.text}」`
            : `点击按钮[${step.row ?? 0},${step.column ?? 0}]`,
        );
        break;
      case "number":
        parts.push(`发送数字 ${step.value}`);
        break;
      case "wait":
        parts.push(`等待 ${step.seconds ?? 3}s`);
        break;
      case "branch":
        parts.push(`如果${describeBranchCondition(step.when)}就${describeBranchAction(step.then)}`);
        break;
    }
  }
  return parts.join(" → ");
}

/* ---------- 条件步骤 / 重试策略 DSL ---------- */

function readBranchValue(
  raw: string,
  options: { preserveWhitespace?: boolean } = {},
): { ok: true; value: string } | { ok: false; error: string } {
  const text = raw.trim();
  if (!text) return { ok: false, error: "条件内容不能为空" };
  if (text.startsWith('"') || text.startsWith("'") || text.startsWith("“") || text.startsWith("「")) {
    const quoted = readQuotedSegment(text, 0);
    if (!quoted) return { ok: false, error: "条件内容的引号未闭合" };
    if (text.slice(quoted.end).trim()) return { ok: false, error: "条件内容引号后有多余字符" };
    if (!quoted.value.trim()) return { ok: false, error: "条件内容不能为空" };
    return { ok: true, value: options.preserveWhitespace ? quoted.value : quoted.value.trim() };
  }
  return { ok: true, value: text };
}

/**
 * 解析 `if:contains="文本"` / `if:not="文本"` / `if:regex="正则"` / `if:button="按钮文本"`。
 * 直接基于 raw token（tokenizer 会吞掉 `\d` 这类反斜杠，正则必须从 raw 里读）。
 */
function parseBranchConditionToken(
  rawToken: string,
): { ok: true; when: BranchWhen } | { ok: false; error: string } {
  const match = /^#?if[:：](contains|notcontains|not|regex|button)[=:：]([\s\S]*)$/i.exec(rawToken.trim());
  if (!match) {
    return {
      ok: false,
      error: '条件格式应为 if:contains="文本" / if:not="文本" / if:regex="正则" / if:button="按钮文本"',
    };
  }
  const kind = (match[1] ?? "").toLowerCase();
  const parsed = readBranchValue(match[2] ?? "", { preserveWhitespace: kind === "regex" });
  if (!parsed.ok) return parsed;
  if (kind === "regex") {
    const validated = validateBranchRegex(parsed.value);
    if (!validated.ok) return { ok: false, error: `条件正则不合法：${validated.error}` };
    return { ok: true, when: { regex: validated.pattern } };
  }
  if (kind === "button") return { ok: true, when: { buttonExists: parsed.value } };
  if (kind === "not" || kind === "notcontains") return { ok: true, when: { notContains: parsed.value } };
  return { ok: true, when: { contains: parsed.value } };
}

/** 解析 if: 后面的动作 token：stop-ok / stop-fail / btn:"…" / say:"…" / retry / skip */
function parseBranchActionToken(
  value: string,
  rawToken = "",
): { ok: true; then: BranchThen } | { ok: false; error: string } {
  const lower = value.trim().toLowerCase();
  if (lower === "stop-ok" || lower === "stop-fail" || lower === "retry" || lower === "skip") {
    const action: BranchAction =
      lower === "retry" ? "retry-task" : lower === "skip" ? "skip-next" : (lower as BranchAction);
    return { ok: true, then: { action } };
  }
  const match = /^(btn|按钮|say|说)[:：]([\s\S]*)$/i.exec(value.trim());
  if (match) {
    const text = (match[2] ?? "").trim();
    if (!text) return { ok: false, error: "条件动作的文本不能为空" };
    if (/^(btn|按钮)$/i.test(match[1] ?? "")) {
      // 只有未加引号的 btn:0,1 才是行列坐标；btn:"0,1" 是按钮文本
      const rawColon = rawToken.search(/[:：]/);
      const rawValue = rawColon >= 0 ? rawToken.slice(rawColon + 1).trim() : "";
      const quoted = /^["'“「]/.test(rawValue);
      const position = quoted ? null : /^(\d+)\s*,\s*(\d+)$/.exec(text);
      if (position) {
        return { ok: true, then: { action: "click", row: Number(position[1]), column: Number(position[2]) } };
      }
      return { ok: true, then: { action: "click", text } };
    }
    return { ok: true, then: { action: "send", text } };
  }
  return {
    ok: false,
    error:
      `if: 条件后面的动作无效：${value.trim().slice(0, 20)}` +
      '（应为 stop-ok / stop-fail / btn:"…" / say:"…" / retry / skip）',
  };
}

/**
 * 解析 `#retry:<maxAttempts>@<退避分钟列表>[:<retryOn 列表>]`。
 * 省略 retryOn 表示默认集合 timeout,no-reply,button-missing,busy；any 表示全部。
 */
function parseRetrySpec(specRaw: string): { ok: true; policy: RetryPolicy } | { ok: false; error: string } {
  const spec = specRaw.trim();
  const match = /^(\d+)\s*@\s*([^:：]*)(?:[:：]([\s\S]*))?$/.exec(spec);
  if (!match) {
    return { ok: false, error: "重试格式应为 #retry:<次数>@<退避分钟,逗号分隔>[:<重试条件,逗号分隔>]" };
  }
  const maxAttempts = Number(match[1]);
  if (!Number.isFinite(maxAttempts) || maxAttempts < 1 || maxAttempts > MAX_RETRY_ATTEMPTS) {
    return { ok: false, error: `重试次数必须在 1–${MAX_RETRY_ATTEMPTS} 之间` };
  }
  const backoffRaw = (match[2] ?? "").trim();
  if (!backoffRaw) return { ok: false, error: "重试退避列表不能为空，例如 0 或 5,15,45" };
  const backoffParts = backoffRaw.split(/[,，]/).map((item) => item.trim());
  if (backoffParts.length > MAX_RETRY_BACKOFF_ITEMS) {
    return { ok: false, error: `重试退避最多 ${MAX_RETRY_BACKOFF_ITEMS} 项` };
  }
  const backoffMinutes: number[] = [];
  for (const part of backoffParts) {
    const minutes = Number(part);
    if (!part || !Number.isFinite(minutes) || minutes < 0 || minutes > MAX_RETRY_BACKOFF_MINUTES) {
      return { ok: false, error: `重试退避分钟数不合法：${part.slice(0, 20)}` };
    }
    backoffMinutes.push(minutes);
  }
  const optionRaw = (match[3] ?? "").trim();
  let allowSideEffectRetry = false;
  let retryOnRaw = "";
  if (optionRaw) {
    const segments = optionRaw.split(/[:：]/).map((item) => item.trim());
    const last = (segments[segments.length - 1] ?? "").toLowerCase();
    const flagNames = ["allow-side-effect", "allow-side-effects", "side-effect", "allowsideeffect"];
    if (flagNames.includes(last)) {
      allowSideEffectRetry = true;
      segments.pop();
    }
    if (segments.length > 1) {
      return { ok: false, error: "重试条件用逗号分隔；允许副作用重试的选项写成 :allow-side-effect" };
    }
    retryOnRaw = segments[0] ?? "";
  }
  let retryOn: string[] = [...DEFAULT_RETRY_ON];
  if (retryOnRaw) {
    const parts = retryOnRaw.split(/[,，]/).map((item) => item.trim().toLowerCase()).filter(Boolean);
    if (!parts.length) return { ok: false, error: "重试条件列表不能为空" };
    for (const part of parts) {
      if (!RETRY_ON_VALUES.includes(part as (typeof RETRY_ON_VALUES)[number])) {
        return { ok: false, error: `未知的重试条件：${part.slice(0, 20)}` };
      }
    }
    retryOn = parts;
  }
  const policy = normalizeRetryPolicy({ maxAttempts, backoffMinutes, retryOn, allowSideEffectRetry });
  if (!policy) return { ok: false, error: "重试策略不合法" };
  return { ok: true, policy };
}

const COMMANDS: Array<{ kind: CommandKind; words: string[] }> = [
  { kind: "list", words: ["列表", "list", "任务列表", "签到列表"] },
  { kind: "help", words: ["帮助", "help", "?", "？", "说明"] },
  { kind: "run", words: ["立即", "执行", "run"] },
  { kind: "enable", words: ["开启", "启用", "enable", "on"] },
  { kind: "disable", words: ["关闭", "禁用", "disable", "off"] },
  { kind: "delete", words: ["删除", "delete", "del"] },
];

/** 裸目标 token（链接 / @handle）：用户把它写在命令前面时，不影响命令识别 */
function isBareTargetToken(token: string): boolean {
  return usernameFromLink(token) !== null || /^@[A-Za-z0-9_]{3,}$/.test(token);
}

function matchCommand(tokens: string[]): ParsedTrigger | null {
  if (!tokens.length) return null;
  let start = 0;
  while (start < tokens.length && isBareTargetToken(tokens[start])) start += 1;
  if (start >= tokens.length) return null;
  const head = tokens[start].toLowerCase();
  const found = COMMANDS.find((command) => command.words.includes(head));
  if (!found) return null;
  const argument = tokens.slice(start + 1).join(" ").trim();
  if (found.kind !== "list" && found.kind !== "help" && !argument) {
    return { kind: found.kind, argument: "" };
  }
  return { kind: found.kind, argument };
}

/**
 * 解析一条触发消息。
 * 返回的 TaskInput 还不含 id / nextRunAt，由 Agent 落库时补齐。
 */
export function parseTrigger(raw: string, ctx: TriggerContext = {}): ParseResult {
  const text = raw.replace(/\r\n/g, "\n").trim();
  if (!text) return { ok: false, error: "空消息" };

  const detailedTokens = tokenizeDetailed(text);
  const tokens = detailedTokens.map((item) => item.value);
  if (!tokens.length) return { ok: false, error: "空消息" };

  const command = matchCommand(tokens);
  if (command) return { ok: true, result: command };

  // 时间表达式可以出现在任意位置（链接/目标写在前面也认）
  const timeMatch = findTimeToken(tokens);
  const schedule: Schedule | null = timeMatch ? timeMatch.time.schedule : null;
  const scheduleLabel = timeMatch ? timeMatch.time.label : "";
  const timeIndex = timeMatch ? timeMatch.index : -1;
  let index = 0;

  const steps: Step[] = [];
  const successKeywords: string[] = [];
  const extractRules: ExtractRule[] = [];
  let retryPolicy: RetryPolicy | undefined;
  let pendingBranch: BranchWhen | null = null;
  let branchSteps = 0;
  let target: Target | null = null;
  const extraTargets: Target[] = [];

  /** `到:a|b` / `@a|b` → 多个目标 */
  const parseTargetList = (value: string): Target[] =>
    value
      .split("|")
      .map((item) => item.trim())
      .filter(Boolean)
      .map((item) => targetFromId(item));
  let threadId: number | null = null;
  let jitterSeconds = 0;
  let timeoutSeconds = 30;
  let stepDelaySeconds = 3;
  let deleteAfterSeconds = 0;
  let cleanupPrevious = true;
  let onlyOnce = false;
  let useHere = false;
  let nameOverride = "";
  let group: string | undefined;
  let pendingText = "";

  const pushText = (value: string) => {
    const trimmed = value.trim();
    if (!trimmed) return;
    pendingText = pendingText ? `${pendingText} ${trimmed}` : trimmed;
  };
  const flushText = () => {
    if (pendingText) {
      steps.push({ type: "text", text: pendingText });
      pendingText = "";
    }
  };

  for (; index < tokens.length; index++) {
    if (index === timeIndex) continue;
    const token = tokens[index];
    const lower = token.toLowerCase();
    // 提取规则放在通用 key:value 拆分之前：直接解析 raw token，名称/正则都不会被冒号或引号拆坏
    const rawToken = detailedTokens[index]?.raw ?? token;
    // 条件步骤的动作 token：紧跟在 if: 条件之后，先于普通步骤解析
    if (pendingBranch) {
      const action = parseBranchActionToken(token, rawToken);
      if (!action.ok) return { ok: false, error: action.error };
      branchSteps += 1;
      if (branchSteps > MAX_BRANCH_STEPS) {
        return { ok: false, error: `条件步骤最多 ${MAX_BRANCH_STEPS} 个` };
      }
      flushText();
      steps.push({ type: "branch", when: pendingBranch, then: action.then });
      pendingBranch = null;
      continue;
    }
    const branchCondition = /^#?if[:：]/i.exec(rawToken.trim());
    if (branchCondition) {
      const parsed = parseBranchConditionToken(rawToken);
      if (!parsed.ok) return { ok: false, error: parsed.error };
      flushText();
      pendingBranch = parsed.when;
      continue;
    }
    const retryMatch = /^#?(?:retry|重试)[:：]([\s\S]*)$/i.exec(rawToken.trim());
    if (retryMatch) {
      flushText();
      const parsed = parseRetrySpec(retryMatch[1] ?? "");
      if (!parsed.ok) return { ok: false, error: parsed.error };
      retryPolicy = parsed.policy;
      continue;
    }
    const extractMatch = /^#?(?:extract|提取)[:：]([\s\S]*)$/i.exec(rawToken);
    if (extractMatch) {
      flushText();
      const parsedExtract = parseExtractSpec(extractMatch[1] ?? "", extractRules.length);
      if (!parsedExtract.ok) return { ok: false, error: parsedExtract.error };
      if (extractRules.some((rule) => rule.name === parsedExtract.rule.name)) {
        return { ok: false, error: `提取规则名称重复：${parsedExtract.rule.name}` };
      }
      extractRules.push(parsedExtract.rule);
      continue;
    }
    const [rawKey, ...rest] = token.split(/[:：]/);
    // `#kw:` 和 `kw:` 等价
    const key = rawKey.replace(/^#/, "").toLowerCase();
    const value = rest.join(":").trim();
    const hasKey = rest.length > 0;

    if (ONCE_WORDS.has(lower.replace(/^#/, ""))) {
      onlyOnce = true;
      continue;
    }

    if (token.startsWith("#") && !hasKey) {
      const flag = lower.slice(1);
      if (flag === "clean") cleanupPrevious = true;
      if (flag === "keep") cleanupPrevious = false;
      if (ONCE_WORDS.has(flag)) onlyOnce = true;
      continue;
    }

    // @here / #here：发到当前这个会话（在群里发配置时最方便）
    if (/^(?:@|#)?(?:here|这里|当前|本群|当前群)$/i.test(token)) {
      useHere = true;
      continue;
    }

    // 裸链接 / @handle 先当目标处理。
    // 注意要放在 split(":") 之前：否则 "https://t.me/x" 会被当成键值对（key=https）
    if (/^(?:https?:\/\/|t\.me\/|telegram\.me\/|@)/i.test(token)) {
      const parsed = parseTargetList(token);
      target = parsed[0] ?? target;
      extraTargets.push(...parsed.slice(1));
      continue;
    }

    if (!hasKey) {
      // 裸的 t.me/xxx 链接直接当目标，而不是当成要发送的文本
      const linkUsername = usernameFromLink(token);
      if (linkUsername) {
        target = { kind: "user", id: linkUsername, username: linkUsername };
        continue;
      }
      pushText(token);
      continue;
    }

    switch (key) {
      case "btn":
      case "按钮": {
        flushText();
        const position = /^(\d+)\s*,\s*(\d+)$/.exec(value);
        if (position) {
          steps.push({ type: "click", row: Number(position[1]), column: Number(position[2]) });
        } else {
          steps.push({ type: "click", text: value });
        }
        break;
      }
      case "num":
      case "数字": {
        flushText();
        steps.push({ type: "number", value });
        break;
      }
      case "wait":
      case "等":
      case "sleep": {
        flushText();
        steps.push({ type: "wait", seconds: Math.max(0, Math.min(600, Number(value) || 3)) });
        break;
      }
      case "rand":
      case "随机": {
        flushText();
        const options = splitOptions(value);
        if (options.length) steps.push({ type: "random", options });
        break;
      }
      case "say":
      case "说":
      case "text":
      case "文本": {
        flushText();
        steps.push({ type: "text", text: value });
        break;
      }
      case "kw":
      case "关键词": {
        flushText();
        successKeywords.push(...splitList(value));
        break;
      }
      case "jitter":
      case "随机延迟": {
        flushText();
        jitterSeconds = Math.max(0, Math.min(3600, Number(value) || 0));
        break;
      }
      case "delete":
      case "删除": {
        flushText();
        deleteAfterSeconds = Math.max(0, Math.min(3600, Number(value) || 0));
        break;
      }
      case "delay":
      case "间隔": {
        flushText();
        stepDelaySeconds = Math.max(0, Math.min(60, Number(value) || 0));
        break;
      }
      case "timeout":
      case "超时": {
        flushText();
        timeoutSeconds = Math.max(5, Math.min(90, Number(value) || 30));
        break;
      }
      case "thread":
      case "话题": {
        flushText();
        threadId = Number(value) || null;
        break;
      }
      case "name":
      case "名称": {
        flushText();
        nameOverride = value;
        break;
      }
      case "group":
      case "分组": {
        flushText();
        group = value.trim().slice(0, 20) || undefined;
        break;
      }
      case "to":
      case "at":
      case "到": {
        flushText();
        const parsed = parseTargetList(value);
        target = parsed[0] ?? target;
        extraTargets.push(...parsed.slice(1));
        break;
      }
      case "clean": {
        flushText();
        cleanupPrevious = true;
        break;
      }
      default:
        pushText(token);
        break;
    }
  }
  flushText();
  if (pendingBranch) {
    return {
      ok: false,
      error: '条件 if:… 后面缺少动作（stop-ok / stop-fail / btn:"…" / say:"…" / retry / skip）',
    };
  }

  if (!schedule) {
    return { ok: false, error: "缺时间：在最前面写上几点执行，例如「9.30 签到」或「每2小时 签到」" };
  }
  if (!steps.length) {
    return { ok: false, error: "缺动作：时间后面写要发的内容，例如「9.30 签到」「9.30 /start」" };
  }

  if (useHere && !ctx.sourceChat && !ctx.allowMissingTarget) {
    return { ok: false, error: "@here 表示「发到当前这个会话」，只能在这个会话里用" };
  }

  const resolvedTarget: Target | null =
    target ??
    (useHere ? (ctx.sourceChat ?? null) : null) ??
    ctx.forwarded ??
    (ctx.defaultTarget ? targetFromId(ctx.defaultTarget) : null) ??
    // 试算/预填时允许还没定目标：占位目标不带标题，任务名就只由动作生成（不会出现「（待指定目标） 签到」）
    (ctx.allowMissingTarget ? { kind: "user", id: "" } : null);

  if (!resolvedTarget) {
    return {
      ok: false,
      error:
        "没找到目标：把机器人的消息转发到收藏夹，或在指令里写 @机器人 / 到:-100xxx；也可以在设置里填「默认目标」",
    };
  }

  if (onlyOnce) schedule.kind = "once";
  schedule.jitterSeconds = jitterSeconds;

  const label = nameOverride || defaultName(resolvedTarget, steps);

  // 去重 key 含生效话题（约束 20）：同账号不同话题是不同目标
  const seenTargetKeys = new Set<string>();
  const allTargets = [resolvedTarget, ...extraTargets].filter((item) => {
    if (!item) return false;
    const key = targetIdentityKey(item, threadId);
    if (seenTargetKeys.has(key)) return false;
    seenTargetKeys.add(key);
    return true;
  });

  const task: TaskInput = {
    name: label,
    enabled: true,
    target: resolvedTarget,
    targets: allTargets.length > 1 ? allTargets : undefined,
    threadId,
    schedule,
    steps,
    successKeywords,
    ...(retryPolicy ? { retryPolicy } : {}),
    extractRules: extractRules.length ? extractRules : undefined,
    timeoutSeconds,
    stepDelaySeconds,
    deleteAfterSeconds,
    cleanupPrevious,
    group,
    source: "trigger",
  };

  const targetLabel = resolvedTarget.title || (resolvedTarget.username ? `@${resolvedTarget.username}` : resolvedTarget.id);
  const keywords = successKeywords.length ? `，成功关键词：${successKeywords.join(" / ")}` : "";
  // 还没定目标（编辑器预填/试算）时不要渲染出「→ ：」这种空目标
  const targetPart = targetLabel ? ` → ${targetLabel}` : " → 目标待选";
  const explanation = `${scheduleLabel || "每天"}${targetPart}：${describeSteps(steps)}${keywords}`;

  return { ok: true, result: { kind: "create", task, explanation, autoName: !nameOverride } };
}

/**
 * 目标从"只有 @username"补全成"有显示名"之后，把当初按旧标签自动生成的任务名同步一下。
 * 只处理「名字以旧标签开头」的情况 —— 用户自己起的名字不动。
 */
export function renameForTarget(name: string, oldTarget: Target, newTarget: Target): string {
  const oldLabel = oldTarget.username ? `@${oldTarget.username}` : oldTarget.id;
  const newLabel = newTarget.title || (newTarget.username ? `@${newTarget.username}` : newTarget.id);
  if (!oldLabel || !newLabel || oldLabel === newLabel) return name;
  if (!newTarget.title) return name; // 只为了拿显示名才改名
  if (!name.startsWith(oldLabel)) return name;
  return `${newLabel}${name.slice(oldLabel.length)}`;
}

export function defaultName(target: Target, steps: Step[]): string {
  // 优先用群名 / 机器人显示名，其次 @username，最后才是数字 id
  const targetLabel = target.title || (target.username ? `@${target.username}` : target.id);
  const firstText = steps.find((step) => step.type === "text")?.text;
  const firstRandom = steps.find((step) => step.type === "random")?.options?.[0];
  const action = firstText || (firstRandom ? `随机消息` : "按键");
  const name = [targetLabel, action].filter(Boolean).join(" ");
  return name.length > 40 ? name.slice(0, 40) : name;
}

export { describeSteps };
