/**
 * 任务模板库：模板包 schema 校验、变量替换、脱敏导出、导入预览与旧版迁移。
 *
 * 纯函数集中在这里便于单测；SQL 读写封装在 Store（db.ts），
 * HTTP 路由编排在 agent.ts。
 *
 * 安全边界：模板是纯数据（无脚本字段），所有字段走白名单；导入文件 ≤64 KB、
 * 条目 ≤50；任务配置必须通过 normalizeTaskInput（覆盖 branch、extractRules、
 * retryPolicy.allowSideEffectRetry 与正则安全校验）并做 DSL 往返校验。
 */
import type {
  ExtractRule,
  NormalizedTaskInput,
  RetryPolicy,
  Schedule,
  Step,
  Task,
  TaskInput,
  Target,
} from "./types";
import { normalizeTaskInput } from "./task";
import { taskToCommand } from "./schedule/command";
import { parseTrigger, stripTriggerPrefix } from "./schedule/dsl";
import { isNewerVersion } from "./util/version";
import { BUILD } from "./version";
import { normalizeExtractRules } from "./metrics";
import {
  BRANCH_ACTIONS,
  RETRY_ON_VALUES,
  normalizeRetryPolicy,
} from "./flow";
import { BUILTIN_TEMPLATE_PACKAGES } from "./templates/builtin/index";

export const TEMPLATE_SCHEMA = "cf-tg-checkin/template@1" as const;
/** 我的模板上限 */
export const MAX_USER_TEMPLATES = 50;
/** 导入文件大小上限（字节） */
export const MAX_TEMPLATE_IMPORT_BYTES = 64 * 1024;
/** 单次导入条目上限 */
export const MAX_TEMPLATE_IMPORT_ITEMS = 50;
export const MAX_TEMPLATE_VARIABLES = 20;
/** 旧版设置模板迁移标记 */
export const TEMPLATES_MIGRATED_KEY = "templates:migrated";

export interface TemplateVariable {
  key: string;
  label: string;
  default?: string;
  description?: string;
}

export interface TemplateTask {
  name: string;
  targetHint?: string;
  schedule: Schedule;
  steps: Step[];
  successKeywords?: string[];
  timeoutSeconds?: number;
  stepDelaySeconds?: number;
  deleteAfterSeconds?: number;
  cleanupPrevious?: boolean;
  retryPolicy?: RetryPolicy;
  extractRules?: ExtractRule[];
  group?: string;
  threadId?: number | null;
}

export interface TaskTemplatePackage {
  schema: typeof TEMPLATE_SCHEMA;
  id: string;
  name: string;
  description: string;
  author: string;
  version: string;
  minAppVersion: string;
  category: string;
  tags: string[];
  variables: TemplateVariable[];
  task: TemplateTask;
}

export type TemplateSource = "builtin" | "mine" | "import";

export interface StoredTaskTemplate extends TaskTemplatePackage {
  source: "mine" | "import";
  createdAt: number;
  updatedAt: number;
}

export interface PublicTemplate extends TaskTemplatePackage {
  source: TemplateSource;
  createdAt?: number;
  updatedAt?: number;
}

export interface TemplateValidationOptions {
  /** 当前应用版本（默认取构建注入的 BUILD.version；单测显式传入） */
  currentVersion?: string;
}

export type TemplateValidationResult =
  | { ok: true; template: TaskTemplatePackage; warnings: string[] }
  | { ok: false; error: string };

export interface TemplateApplyResult {
  ok: true;
  task: TaskInput;
  targetHint: string;
  variables: Record<string, string>;
  warnings: string[];
}

const TEMPLATE_KEYS = [
  "schema",
  "id",
  "name",
  "description",
  "author",
  "version",
  "minAppVersion",
  "category",
  "tags",
  "variables",
  "task",
];
const TASK_KEYS = [
  "name",
  "targetHint",
  "schedule",
  "steps",
  "successKeywords",
  "timeoutSeconds",
  "stepDelaySeconds",
  "deleteAfterSeconds",
  "cleanupPrevious",
  "retryPolicy",
  "extractRules",
  "group",
  "threadId",
];
const SCHEDULE_KEYS = ["kind", "time", "windowEnd", "intervalMinutes", "jitterSeconds"];
const STEP_KEYS = ["type", "text", "options", "row", "column", "value", "seconds", "when", "then"];
const WHEN_KEYS = ["contains", "notContains", "regex", "buttonExists"];
const THEN_KEYS = ["action", "text", "row", "column"];
const RETRY_KEYS = ["maxAttempts", "backoffMinutes", "retryOn", "allowSideEffectRetry"];
const EXTRACT_KEYS = ["id", "name", "kind", "pattern", "aggregate", "thresholdBasis", "unit", "alert"];
const ALERT_KEYS = ["onChange", "thresholdAbove", "thresholdBelow", "deltaAtLeast"];
const VARIABLE_KEYS = ["key", "label", "default", "description"];
const STEP_TYPES = ["text", "random", "click", "number", "wait", "branch"];
const SCHEDULE_KINDS = ["daily", "window", "interval", "once"];
const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{1,47}$/;
const VARIABLE_KEY_PATTERN = /^[a-z][a-zA-Z0-9_]{0,31}$/;
const USERNAME_HINT_PATTERN = /^@(?=[A-Za-z0-9_]*[A-Za-z_])[A-Za-z0-9_]{2,64}$/;
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
/** `\{{` 是模板里的字面量 `{{` 转义（迁移/导出文本里出现字面花括号时使用） */
const PLACEHOLDER_PATTERN = /(?<!\\)\{\{\s*([a-zA-Z][a-zA-Z0-9_]*)\s*\}\}/g;
const LEFT_OVER_PLACEHOLDER = /(?<!\\)\{\{[^}]*\}\}/;
const LEGACY_MAP_KEY = "templates:legacyMap";
const LEGACY_ORIGIN_KEY = "templates:legacyOriginIds";
/** /api/templates/* 下被静态路由占用的 ID，用户模板不能使用 */
export const RESERVED_TEMPLATE_IDS = ["catalog", "import", "apply", "from-task", "copy"] as const;
const RESERVED_TEMPLATE_ID_SET = new Set<string>(RESERVED_TEMPLATE_IDS);

export function isReservedTemplateId(id: string): boolean {
  return RESERVED_TEMPLATE_ID_SET.has(id);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function unknownKeys(record: Record<string, unknown>, allowed: string[]): string[] {
  const set = new Set(allowed);
  return Object.keys(record).filter((key) => !set.has(key));
}

function rejectUnknown(record: Record<string, unknown>, allowed: string[], where: string): string | null {
  const extra = unknownKeys(record, allowed);
  return extra.length ? `${where}包含不允许的字段：${extra.join("、")}` : null;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function resolvedVersion(options: TemplateValidationOptions = {}): string {
  return options.currentVersion ?? BUILD.version;
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/* ------------------------------ 变量 ------------------------------ */

function validateVariables(raw: unknown): { ok: true; variables: TemplateVariable[] } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, variables: [] };
  if (!Array.isArray(raw)) return { ok: false, error: "variables 必须是数组" };
  if (raw.length > MAX_TEMPLATE_VARIABLES) {
    return { ok: false, error: `模板变量最多 ${MAX_TEMPLATE_VARIABLES} 个` };
  }
  const seen = new Set<string>();
  const variables: TemplateVariable[] = [];
  for (const [index, item] of raw.entries()) {
    if (!isRecord(item)) return { ok: false, error: `第 ${index + 1} 个变量必须是对象` };
    const extra = rejectUnknown(item, VARIABLE_KEYS, `第 ${index + 1} 个变量`);
    if (extra) return { ok: false, error: extra };
    const key = typeof item.key === "string" ? item.key.trim() : "";
    if (!VARIABLE_KEY_PATTERN.test(key)) {
      return { ok: false, error: `第 ${index + 1} 个变量的 key 不合法（小写字母开头，仅字母数字下划线）` };
    }
    if (seen.has(key)) return { ok: false, error: `模板变量 key 重复：${key}` };
    seen.add(key);
    const label = typeof item.label === "string" ? item.label.trim() : "";
    if (!label || label.length > 40) {
      return { ok: false, error: `变量 ${key} 的 label 必须是 1–40 个字符的文本` };
    }
    if (item.default !== undefined && (typeof item.default !== "string" || item.default.length > 300)) {
      return { ok: false, error: `变量 ${key} 的 default 必须是不超过 300 个字符的文本` };
    }
    if (item.description !== undefined && (typeof item.description !== "string" || item.description.length > 120)) {
      return { ok: false, error: `变量 ${key} 的 description 必须是不超过 120 个字符的文本` };
    }
    variables.push({
      key,
      label,
      ...(typeof item.default === "string" ? { default: item.default } : {}),
      ...(typeof item.description === "string" && item.description.trim()
        ? { description: item.description.trim() }
        : {}),
    });
  }
  return { ok: true, variables };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 校验阶段按字段上下文给缺省变量提供安全样例；不依赖变量 key / 标签猜类型 */
function sampleValueForPath(variable: TemplateVariable, path: string[]): string {
  if (variable.default !== undefined) return variable.default;
  const field = path[path.length - 1] ?? "";
  if (path[0] === "schedule" && field === "time") return "09:30";
  if (path[0] === "schedule" && field === "windowEnd") return "10:30";
  if (path[0] === "schedule" && field === "kind") return "daily";
  if (field === "pattern") return "(示例)";
  return "示例";
}

/** 按字段路径替换模板变量（校验用）：目标按占位符前是否已有 @ 选裸用户名或 @example_bot、时间恒用 09:30 */
function substituteWithContext(
  value: unknown,
  declared: Map<string, TemplateVariable>,
  path: string[] = [],
): { ok: true; value: unknown } | { ok: false; error: string } {
  if (typeof value === "string") {
    const field = path[path.length - 1] ?? "";
    let failed: string | null = null;
    const replaced = value.replace(PLACEHOLDER_PATTERN, (full, key: string, offset: number, whole: string) => {
      const variable = declared.get(key);
      if (!variable) {
        failed = key;
        return full;
      }
      if (variable.default !== undefined) return variable.default;
      if (field === "targetHint") {
        return whole.slice(0, offset).endsWith("@") ? "example_bot" : "@example_bot";
      }
      return sampleValueForPath(variable, path);
    });
    if (failed) return { ok: false, error: `任务中使用了未定义的变量：${failed}` };
    if (LEFT_OVER_PLACEHOLDER.test(replaced)) {
      return { ok: false, error: "变量替换后仍有未替换的占位符（变量值里不要嵌套 {{...}}）" };
    }
    return { ok: true, value: unescapeTemplateValue(replaced) };
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const [index, item] of value.entries()) {
      const next = substituteWithContext(item, declared, [...path, String(index)]);
      if (!next.ok) return next;
      out.push(next.value);
    }
    return { ok: true, value: out };
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      const next = substituteWithContext(item, declared, [...path, key]);
      if (!next.ok) return next;
      out[key] = next.value;
    }
    return { ok: true, value: out };
  }
  return { ok: true, value };
}

/**
 * 用保形单字符标记（私用区字符，不出现在原文里）替换占位符：
 * 每个标记仅 1 个字符且互不相同，不会因字段长度上限被截断，也不存在前缀重叠。
 */
function createMarkerMap(
  keys: string[],
  rawTask: unknown,
): { map: Map<string, string>; reverse: Map<string, string>; chars: string[] } | null {
  const serialized = (() => {
    try {
      return JSON.stringify(rawTask) ?? "";
    } catch {
      return "";
    }
  })();
  const map = new Map<string, string>();
  const reverse = new Map<string, string>();
  const chars: string[] = [];
  let code = 0xe000;
  for (const key of keys) {
    while (code <= 0xf8ff && serialized.includes(String.fromCharCode(code))) code += 1;
    if (code > 0xf8ff) return null;
    const marker = String.fromCharCode(code);
    code += 1;
    map.set(key, marker);
    reverse.set(marker, key);
    chars.push(marker);
  }
  return { map, reverse, chars };
}

function substituteWithMarkers(
  value: unknown,
  markers: { map: Map<string, string> },
  path: string[] = [],
): { ok: true; value: unknown } | { ok: false; error: string } {
  if (typeof value === "string") {
    const field = path[path.length - 1] ?? "";
    let failed: string | null = null;
    const replaced = value.replace(PLACEHOLDER_PATTERN, (full, key: string) => {
      const marker = markers.map.get(key);
      if (!marker) {
        failed = key;
        return full;
      }
      // 提取正则要求捕获组，校验阶段给标记包一层括号；还原时去括号还原成占位符
      return field === "pattern" ? `(${marker})` : marker;
    });
    if (failed) return { ok: false, error: `任务中使用了未定义的变量：${failed}` };
    if (LEFT_OVER_PLACEHOLDER.test(replaced)) {
      return { ok: false, error: "变量替换后仍有未替换的占位符（变量值里不要嵌套 {{...}}）" };
    }
    return { ok: true, value: replaced };
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const [index, item] of value.entries()) {
      const next = substituteWithMarkers(item, markers, [...path, String(index)]);
      if (!next.ok) return next;
      out.push(next.value);
    }
    return { ok: true, value: out };
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      const next = substituteWithMarkers(item, markers, [...path, key]);
      if (!next.ok) return next;
      out[key] = next.value;
    }
    return { ok: true, value: out };
  }
  return { ok: true, value };
}

function markerClass(chars: string[]): string {
  return chars.map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
}

/** 还原保形标记（单次正则，不按变量顺序 split/join）；仅提取规则 pattern 字段去掉校验时临时加的捕获组括号 */
function restoreMarkers(
  value: unknown,
  markers: { reverse: Map<string, string>; chars: string[] },
  path: string[] = [],
): unknown {
  if (!markers.chars.length) return value;
  const cls = `[${markerClass(markers.chars)}]`;
  if (typeof value === "string") {
    const isPatternField = path[0] === "extractRules" && path[path.length - 1] === "pattern";
    const pattern = isPatternField ? new RegExp(`\\(${cls}\\)|${cls}`, "g") : new RegExp(cls, "g");
    return value.replace(pattern, (full: string) => {
      const marker = full.length === 3 && full.startsWith("(") ? full[1] : full;
      const key = marker ? markers.reverse.get(marker) : undefined;
      return key ? `{{${key}}}` : full;
    });
  }
  if (Array.isArray(value)) {
    return value.map((item, index) => restoreMarkers(item, markers, [...path, String(index)]));
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = restoreMarkers(item, markers, [...path, key]);
    }
    return out;
  }
  return value;
}

function hasResidualMarkers(value: unknown, chars: string[]): boolean {
  if (!chars.length) return false;
  const pattern = new RegExp(`[${markerClass(chars)}]`);
  if (typeof value === "string") return pattern.test(value);
  if (Array.isArray(value)) return value.some((item) => hasResidualMarkers(item, chars));
  if (isRecord(value)) return Object.values(value).some((item) => hasResidualMarkers(item, chars));
  return false;
}

function countPlaceholders(value: unknown): Map<string, number> {
  const counts = new Map<string, number>();
  const visit = (item: unknown): void => {
    if (typeof item === "string") {
      for (const match of item.matchAll(PLACEHOLDER_PATTERN)) {
        const key = match[1];
        if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      return;
    }
    if (Array.isArray(item)) {
      for (const child of item) visit(child);
      return;
    }
    if (isRecord(item)) {
      for (const child of Object.values(item)) visit(child);
    }
  };
  visit(value);
  return counts;
}

function samePlaceholderCounts(a: Map<string, number>, b: Map<string, number>): boolean {
  if (a.size !== b.size) return false;
  for (const [key, count] of a) {
    if (b.get(key) !== count) return false;
  }
  return true;
}

function scanPlaceholders(value: unknown, out: Set<string>): void {
  if (typeof value === "string") {
    for (const match of value.matchAll(PLACEHOLDER_PATTERN)) {
      if (match[1]) out.add(match[1]);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) scanPlaceholders(item, out);
    return;
  }
  if (isRecord(value)) {
    for (const item of Object.values(value)) scanPlaceholders(item, out);
  }
}

/** 把文本里的字面 `{{` 转义成 `\{{`，避免被模板引擎当成变量占位符；已声明变量占位符保持原样 */
const TEMPLATE_BRACE_FRAGMENT = /\\?\{\{[^{}]*\}\}/g;
function escapeTemplateValue(value: unknown, declaredKeys?: Set<string>): unknown {
  if (typeof value === "string") {
    return value.replace(TEMPLATE_BRACE_FRAGMENT, (fragment) => {
      if (declaredKeys) {
        const placeholder = /^\{\{\s*([a-zA-Z][a-zA-Z0-9_]*)\s*\}\}$/.exec(fragment);
        if (placeholder && placeholder[1] && declaredKeys.has(placeholder[1])) return fragment;
      }
      return fragment.replace(/\{\{/g, "\\{{");
    });
  }
  if (Array.isArray(value)) return value.map((item) => escapeTemplateValue(item, declaredKeys));
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = escapeTemplateValue(item, declaredKeys);
    return out;
  }
  return value;
}

/** 还原模板字符串里的字面 `\{{`（只用于最终输出，不用于规范化存储） */
function unescapeTemplateValue(value: string): string {
  return value.replace(/\\(\{\{)/g, "$1");
}

function substituteValue(
  value: unknown,
  lookup: (key: string) => string | undefined,
  options: { unescape?: boolean } = {},
): { ok: true; value: unknown } | { ok: false; error: string } {
  if (typeof value === "string") {
    let failed: string | null = null;
    const replaced = value.replace(PLACEHOLDER_PATTERN, (_full, key: string) => {
      const next = lookup(key);
      if (next === undefined) {
        failed = key;
        return _full;
      }
      return next;
    });
    if (failed) return { ok: false, error: `任务中使用了未定义的变量：${failed}` };
    if (LEFT_OVER_PLACEHOLDER.test(replaced)) {
      return { ok: false, error: "变量替换后仍有未替换的占位符（变量值里不要嵌套 {{...}}）" };
    }
    return { ok: true, value: options.unescape === false ? replaced : unescapeTemplateValue(replaced) };
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      const next = substituteValue(item, lookup, options);
      if (!next.ok) return next;
      out.push(next.value);
    }
    return { ok: true, value: out };
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      const next = substituteValue(item, lookup, options);
      if (!next.ok) return next;
      out[key] = next.value;
    }
    return { ok: true, value: out };
  }
  return { ok: true, value };
}

/* ------------------------------ 任务字段严格校验 ------------------------------ */

function validateCoordinate(value: unknown, label: string): string | null {
  if (value === undefined) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < 0 || value > 99) {
    return `${label}必须是从 0 到 99 的整数`;
  }
  return null;
}

function validateStep(raw: unknown, index: number): string | null {
  const where = `第 ${index + 1} 步`;
  if (!isRecord(raw)) return `${where}必须是对象`;
  const extra = rejectUnknown(raw, STEP_KEYS, where);
  if (extra) return extra;
  const type = raw.type;
  if (typeof type !== "string" || !STEP_TYPES.includes(type)) {
    return `${where}的类型不合法（只允许 ${STEP_TYPES.join(" / ")}）`;
  }
  const textError = (field: string, value: unknown) =>
    value !== undefined && typeof value !== "string" ? `${where}的 ${field} 必须是文本` : null;

  if (type === "text") {
    const err = textError("text", raw.text);
    if (err) return err;
    if (typeof raw.text !== "string" || !raw.text.trim()) return `${where}缺少文本内容`;
    return null;
  }
  if (type === "random") {
    if (!isStringArray(raw.options) || !raw.options.length) {
      return `${where}的 options 必须是非空文本数组`;
    }
    if (raw.options.length > 10) return `${where}的候选项最多 10 个`;
    return null;
  }
  if (type === "number") {
    if (typeof raw.value !== "string" && typeof raw.value !== "number") {
      return `${where}的 value 必须是文本或数字`;
    }
    if (String(raw.value ?? "").trim() === "") return `${where}缺少数字内容`;
    return null;
  }
  if (type === "wait") {
    if (raw.seconds !== undefined && (typeof raw.seconds !== "number" || !Number.isFinite(raw.seconds))) {
      return `${where}的 seconds 必须是数字`;
    }
    return null;
  }
  if (type === "click") {
    const err = textError("text", raw.text);
    if (err) return err;
    const rowErr = validateCoordinate(raw.row, `${where}的 row `);
    if (rowErr) return rowErr;
    const colErr = validateCoordinate(raw.column, `${where}的 column `);
    if (colErr) return colErr;
    const hasText = typeof raw.text === "string" && raw.text.trim().length > 0;
    const hasPos = raw.row !== undefined && raw.column !== undefined;
    if (!hasText && !hasPos) return `${where}需要按钮文本或行列位置`;
    return null;
  }
  // branch
  const err = textError("text", raw.text);
  if (err) return err;
  const rowErr = validateCoordinate(raw.row, `${where}的 row `);
  if (rowErr) return rowErr;
  const colErr = validateCoordinate(raw.column, `${where}的 column `);
  if (colErr) return colErr;
  if (!isRecord(raw.when)) return `${where}缺少 when 条件`;
  const when = raw.when;
  const whenExtra = rejectUnknown(when, WHEN_KEYS, `${where}的 when `);
  if (whenExtra) return whenExtra;
  const conditions = WHEN_KEYS.filter(
    (key) => typeof when[key] === "string" && String(when[key]).trim().length > 0,
  );
  for (const key of WHEN_KEYS) {
    const value = when[key];
    if (value !== undefined && typeof value !== "string") return `${where}的 when.${key} 必须是文本`;
  }
  if (conditions.length !== 1) {
    return `${where}必须有且只有一个条件（contains / notContains / regex / buttonExists）`;
  }
  if (!isRecord(raw.then)) return `${where}缺少 then 动作`;
  const thenExtra = rejectUnknown(raw.then, THEN_KEYS, `${where}的 then `);
  if (thenExtra) return thenExtra;
  if (typeof raw.then.action !== "string" || !BRANCH_ACTIONS.includes(raw.then.action as never)) {
    return `${where}的 then.action 必须是 ${BRANCH_ACTIONS.join(" / ")}`;
  }
  const thenTextErr = textError("then.text", raw.then.text);
  if (thenTextErr) return thenTextErr;
  const thenRowErr = validateCoordinate(raw.then.row, `${where}的 then.row `);
  if (thenRowErr) return thenRowErr;
  const thenColErr = validateCoordinate(raw.then.column, `${where}的 then.column `);
  if (thenColErr) return thenColErr;
  if (raw.then.action === "click") {
    const hasText = typeof raw.then.text === "string" && raw.then.text.trim().length > 0;
    const hasPos = raw.then.row !== undefined && raw.then.column !== undefined;
    if (!hasText && !hasPos) return `${where}的 click 动作需要按钮文本或行列位置`;
  }
  if (raw.then.action === "send" && !(typeof raw.then.text === "string" && raw.then.text.trim())) {
    return `${where}的 send 动作需要发送文本`;
  }
  return null;
}

function validateSchedule(raw: unknown): string | null {
  if (!isRecord(raw)) return "task.schedule 必须是对象";
  const extra = rejectUnknown(raw, SCHEDULE_KEYS, "task.schedule ");
  if (extra) return extra;
  if (typeof raw.kind !== "string" || !SCHEDULE_KINDS.includes(raw.kind)) {
    return `task.schedule.kind 必须是 ${SCHEDULE_KINDS.join(" / ")}`;
  }
  for (const key of ["time", "windowEnd"] as const) {
    if (raw[key] !== undefined && typeof raw[key] !== "string") return `task.schedule.${key} 必须是文本`;
  }
  if (raw.intervalMinutes !== undefined && (typeof raw.intervalMinutes !== "number" || !Number.isFinite(raw.intervalMinutes))) {
    return "task.schedule.intervalMinutes 必须是数字";
  }
  if (raw.jitterSeconds !== undefined && (typeof raw.jitterSeconds !== "number" || !Number.isFinite(raw.jitterSeconds))) {
    return "task.schedule.jitterSeconds 必须是数字";
  }
  return null;
}

function validateRetryPolicyStrict(raw: unknown): string | null {
  if (!isRecord(raw)) return "task.retryPolicy 必须是对象";
  const extra = rejectUnknown(raw, RETRY_KEYS, "task.retryPolicy ");
  if (extra) return extra;
  if (
    raw.maxAttempts !== undefined &&
    (typeof raw.maxAttempts !== "number" || !Number.isFinite(raw.maxAttempts) || !Number.isInteger(raw.maxAttempts))
  ) {
    return "task.retryPolicy.maxAttempts 必须是整数";
  }
  if (raw.backoffMinutes !== undefined) {
    if (
      !Array.isArray(raw.backoffMinutes) ||
      !raw.backoffMinutes.length ||
      raw.backoffMinutes.some((item) => typeof item !== "number" || !Number.isFinite(item) || item < 0)
    ) {
      return "task.retryPolicy.backoffMinutes 必须是非负数字数组";
    }
  }
  if (raw.retryOn !== undefined) {
    if (
      !Array.isArray(raw.retryOn) ||
      !raw.retryOn.length ||
      raw.retryOn.some((item) => typeof item !== "string" || !RETRY_ON_VALUES.includes(item as never))
    ) {
      return `task.retryPolicy.retryOn 只能包含 ${RETRY_ON_VALUES.join(" / ")}`;
    }
  }
  if (raw.allowSideEffectRetry !== undefined && typeof raw.allowSideEffectRetry !== "boolean") {
    return "task.retryPolicy.allowSideEffectRetry 必须是布尔值";
  }
  return null;
}

function validateExtractRulesStrict(raw: unknown): string | null {
  if (raw === undefined) return null;
  if (!Array.isArray(raw)) return "task.extractRules 必须是数组";
  if (raw.length > 8) return "提取规则最多 8 条";
  for (const [index, item] of raw.entries()) {
    const where = `第 ${index + 1} 条提取规则`;
    if (!isRecord(item)) return `${where}必须是对象`;
    const extra = rejectUnknown(item, EXTRACT_KEYS, where);
    if (extra) return extra;
    if (typeof item.name !== "string") return `${where}的 name 必须是文本`;
    if (typeof item.kind !== "string" || (item.kind !== "number" && item.kind !== "text")) {
      return `${where}的 kind 必须是 number 或 text`;
    }
    if (typeof item.pattern !== "string") return `${where}的 pattern 必须是文本`;
    if (item.id !== undefined && typeof item.id !== "string") return `${where}的 id 必须是文本`;
    if (
      item.aggregate !== undefined &&
      item.aggregate !== null &&
      item.aggregate !== "total" &&
      item.aggregate !== "sum"
    ) {
      return `${where}的 aggregate 必须是 total 或 sum`;
    }
    if (
      item.thresholdBasis !== undefined &&
      item.thresholdBasis !== null &&
      item.thresholdBasis !== "single" &&
      item.thresholdBasis !== "day"
    ) {
      return `${where}的 thresholdBasis 必须是 single 或 day`;
    }
    if (item.unit !== undefined && item.unit !== null && typeof item.unit !== "string") {
      return `${where}的 unit 必须是文本`;
    }
    if (item.alert !== undefined && item.alert !== null) {
      if (!isRecord(item.alert)) return `${where}的 alert 必须是对象`;
      const alertExtra = rejectUnknown(item.alert, ALERT_KEYS, `${where}的 alert `);
      if (alertExtra) return alertExtra;
      if (item.alert.onChange !== undefined && typeof item.alert.onChange !== "boolean") {
        return `${where}的 alert.onChange 必须是布尔值`;
      }
      for (const key of ["thresholdAbove", "thresholdBelow", "deltaAtLeast"] as const) {
        const value = item.alert[key];
        if (value !== undefined && value !== null && (typeof value !== "number" || !Number.isFinite(value))) {
          return `${where}的 alert.${key} 必须是数字或 null`;
        }
      }
    }
  }
  return null;
}

function validateTaskRaw(raw: unknown): string | null {
  if (!isRecord(raw)) return "task 必须是对象";
  const extra = rejectUnknown(raw, TASK_KEYS, "task ");
  if (extra) return extra;
  if (typeof raw.name !== "string" || !raw.name.trim()) return "task.name 必须是非空文本";
  if (raw.targetHint !== undefined && typeof raw.targetHint !== "string") return "task.targetHint 必须是文本";
  const scheduleErr = validateSchedule(raw.schedule);
  if (scheduleErr) return scheduleErr;
  if (!Array.isArray(raw.steps)) return "task.steps 必须是数组";
  if (!raw.steps.length) return "task.steps 不能为空";
  if (raw.steps.length > 20) return "task.steps 最多 20 步";
  for (const [index, step] of raw.steps.entries()) {
    const err = validateStep(step, index);
    if (err) return err;
  }
  if (raw.successKeywords !== undefined) {
    if (!isStringArray(raw.successKeywords)) return "task.successKeywords 必须是文本数组";
    if (raw.successKeywords.length > 20) return "task.successKeywords 最多 20 个";
  }
  for (const key of ["timeoutSeconds", "stepDelaySeconds", "deleteAfterSeconds"] as const) {
    if (raw[key] !== undefined && (typeof raw[key] !== "number" || !Number.isFinite(raw[key]))) {
      return `task.${key} 必须是数字`;
    }
  }
  for (const key of ["cleanupPrevious"] as const) {
    if (raw[key] !== undefined && typeof raw[key] !== "boolean") return `task.${key} 必须是布尔值`;
  }
  if (raw.group !== undefined && typeof raw.group !== "string") return "task.group 必须是文本";
  if (
    raw.threadId !== undefined &&
    raw.threadId !== null &&
    (typeof raw.threadId !== "number" || !Number.isFinite(raw.threadId) || raw.threadId < 0)
  ) {
    return "task.threadId 必须是数字或 null";
  }
  if (raw.retryPolicy !== undefined) {
    const err = validateRetryPolicyStrict(raw.retryPolicy);
    if (err) return err;
  }
  const extractErr = validateExtractRulesStrict(raw.extractRules);
  if (extractErr) return extractErr;
  return null;
}

function validateTargetHint(hint: unknown): string | null {
  if (hint === undefined) return null;
  if (typeof hint !== "string") return "task.targetHint 必须是文本";
  const trimmed = hint.trim();
  if (!trimmed) return null;
  if (!USERNAME_HINT_PATTERN.test(trimmed)) {
    return "task.targetHint 只允许 @username 或留空（模板不保存数字目标 ID）";
  }
  return null;
}

function validationTarget(targetHint: string | undefined): Target {
  const hint = (targetHint ?? "").trim();
  if (!hint) return { kind: "user", id: "123456789" };
  if (hint.startsWith("@")) {
    const username = hint.slice(1);
    return { kind: "user", id: username, username };
  }
  // 仅用于校验阶段替换变量时的哨兵/示例值，公开模板的 targetHint 在替换后仍会被 validateTargetHint 限制为 @username 或空
  const kind: Target["kind"] = hint.startsWith("-100") ? "channel" : hint.startsWith("-") ? "chat" : "user";
  return { kind, id: hint };
}

function draftTarget(targetHint: string | undefined, threadId?: number): Target {
  const hint = (targetHint ?? "").trim();
  let target: Target;
  if (!hint) {
    target = { kind: "user", id: "" };
  } else if (hint.startsWith("@")) {
    const username = hint.slice(1);
    target = { kind: "user", id: "", username, title: hint };
  } else {
    throw new Error("模板目标提示不合法：只允许 @username 或留空");
  }
  if (threadId && threadId > 0) target.threadId = threadId;
  return target;
}

function buildTaskInput(task: TemplateTask, target: Target): TaskInput {
  return {
    name: task.name,
    enabled: true,
    target,
    threadId: task.threadId ?? null,
    schedule: task.schedule,
    steps: task.steps,
    successKeywords: task.successKeywords ?? [],
    timeoutSeconds: task.timeoutSeconds ?? 30,
    stepDelaySeconds: task.stepDelaySeconds ?? 3,
    deleteAfterSeconds: task.deleteAfterSeconds ?? 0,
    cleanupPrevious: task.cleanupPrevious !== false,
    ...(task.retryPolicy ? { retryPolicy: task.retryPolicy } : {}),
    ...(task.extractRules ? { extractRules: task.extractRules } : {}),
    ...(task.group ? { group: task.group } : {}),
    source: "ui",
  } as TaskInput;
}

function canonicalTask(normalized: TaskInput, targetHint: string | undefined): TemplateTask {
  const hint = (targetHint ?? "").trim();
  const task: TemplateTask = {
    name: normalized.name,
    schedule: normalized.schedule,
    steps: normalized.steps,
    successKeywords: normalized.successKeywords,
    timeoutSeconds: normalized.timeoutSeconds,
    stepDelaySeconds: normalized.stepDelaySeconds,
    deleteAfterSeconds: normalized.deleteAfterSeconds,
    cleanupPrevious: normalized.cleanupPrevious,
    ...(hint ? { targetHint: hint } : {}),
    ...(normalized.retryPolicy ? { retryPolicy: normalized.retryPolicy } : {}),
    ...(normalized.extractRules ? { extractRules: normalized.extractRules } : {}),
    ...(normalized.group ? { group: normalized.group } : {}),
    ...(normalized.threadId ? { threadId: normalized.threadId } : {}),
  };
  return task;
}

function extractExecutable(rules: ExtractRule[] | undefined) {
  return (rules ?? []).map((rule) => ({ name: rule.name, kind: rule.kind, pattern: rule.pattern }));
}

function canonicalStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalStringify(item)).join(",")}]`;
  if (isRecord(value)) {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalStringify(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** DSL 往返校验：任务必须能被 taskToCommand 编码并被 parseTrigger 解析回等价的可执行配置 */
function verifyDslRoundtrip(task: TemplateTask): string | null {
  const target = validationTarget(task.targetHint);
  let normalized: NormalizedTaskInput;
  try {
    normalized = normalizeTaskInput(buildTaskInput(task, target));
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  const command = taskToCommand(normalized, "");
  const parsed = parseTrigger(command, { allowMissingTarget: true });
  if (!parsed.ok || parsed.result.kind !== "create" || !parsed.result.task) {
    return `任务无法转换为指令并往返：${parsed.ok ? "解析结果不是任务" : parsed.error}`;
  }
  let roundtrip: NormalizedTaskInput;
  try {
    roundtrip = normalizeTaskInput(parsed.result.task);
  } catch (error) {
    return `指令往返后校验失败：${error instanceof Error ? error.message : String(error)}`;
  }
  const same = (a: unknown, b: unknown) => canonicalStringify(a) === canonicalStringify(b);
  if (!same(roundtrip.schedule, normalized.schedule)) return "任务调度无法用指令往返一致";
  if (!same(roundtrip.steps, normalized.steps)) return "任务步骤无法用指令往返一致";
  if (!same(roundtrip.successKeywords, normalized.successKeywords)) return "成功关键词无法用指令往返一致";
  if (!same(normalized.extractRules ? extractExecutable(normalized.extractRules) : [], extractExecutable(roundtrip.extractRules))) {
    return "提取规则无法用指令往返一致";
  }
  if (!same(normalized.retryPolicy ?? null, roundtrip.retryPolicy ?? null)) {
    return "重试策略无法用指令往返一致";
  }
  if (roundtrip.name !== normalized.name) return "任务名称无法用指令往返一致";
  if ((roundtrip.threadId ?? null) !== (normalized.threadId ?? null)) return "话题编号无法用指令往返一致";
  if ((roundtrip.group ?? "") !== (normalized.group ?? "")) return "任务分组无法用指令往返一致";
  if (roundtrip.timeoutSeconds !== normalized.timeoutSeconds) return "等待超时无法用指令往返一致";
  if (roundtrip.stepDelaySeconds !== normalized.stepDelaySeconds) return "步骤间隔无法用指令往返一致";
  if (roundtrip.deleteAfterSeconds !== normalized.deleteAfterSeconds) return "延迟删除无法用指令往返一致";
  if (roundtrip.cleanupPrevious !== normalized.cleanupPrevious) return "清理旧消息开关无法用指令往返一致";
  const identity = (item: Target) => `${(item.username || item.id || "").toLowerCase()}#${item.threadId ?? ""}`;
  if (identity(roundtrip.target) !== identity(normalized.target)) return "任务目标无法用指令往返一致";
  return null;
}

interface SubstitutedTaskCheck {
  ok: boolean;
  normalized?: TaskInput;
  templateTask?: TemplateTask;
  targetHint?: string;
  error?: string;
}

/** 校验已替换完变量的任务配置：字段校验、normalizeTaskInput、DSL 往返 */
function validateSubstitutedTask(taskRaw: Record<string, unknown>): SubstitutedTaskCheck {
  const taskErr = validateTaskRaw(taskRaw);
  if (taskErr) return { ok: false, error: taskErr };
  const hintError = validateTargetHint(taskRaw.targetHint);
  if (hintError) return { ok: false, error: hintError };
  const targetHint = typeof taskRaw.targetHint === "string" ? taskRaw.targetHint.trim() : "";
  let normalized: TaskInput;
  try {
    normalized = normalizeTaskInput(buildTaskInput(taskRaw as unknown as TemplateTask, validationTarget(targetHint)));
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  if (!normalized.steps.length) return { ok: false, error: "任务至少需要一个有效步骤" };
  const templateTask = canonicalTask(normalized, targetHint);
  const roundtripError = verifyDslRoundtrip(templateTask);
  if (roundtripError) return { ok: false, error: roundtripError };
  return { ok: true, normalized, templateTask, targetHint };
}

/* ------------------------------ 模板包校验 ------------------------------ */

/**
 * 校验并规范化模板包：字段白名单、类型、变量定义、minAppVersion、
 * normalizeTaskInput 与 DSL 往返。返回的 template 是清理后的标准形态。
 */
export function validateTemplatePackage(
  raw: unknown,
  options: TemplateValidationOptions = {},
): TemplateValidationResult {
  if (!isRecord(raw)) return { ok: false, error: "模板必须是 JSON 对象" };
  const extra = rejectUnknown(raw, TEMPLATE_KEYS, "模板");
  if (extra) return { ok: false, error: extra };
  try {
    if (byteLength(JSON.stringify(raw)) > MAX_TEMPLATE_IMPORT_BYTES) {
      return { ok: false, error: "模板内容不能超过 64 KB" };
    }
  } catch {
    return { ok: false, error: "模板内容无法序列化" };
  }
  if (raw.schema !== TEMPLATE_SCHEMA) {
    return { ok: false, error: `schema 必须是 ${TEMPLATE_SCHEMA}` };
  }
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!ID_PATTERN.test(id)) {
    return { ok: false, error: "模板 id 不合法（2–48 位小写字母、数字、连字符或下划线，小写字母或数字开头）" };
  }
  if (isReservedTemplateId(id)) {
    return { ok: false, error: `模板 id「${id}」是保留名称，请换一个` };
  }
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name || name.length > 60) return { ok: false, error: "模板 name 必须是 1–60 个字符的文本" };
  if (raw.description !== undefined && (typeof raw.description !== "string" || raw.description.length > 300)) {
    return { ok: false, error: "模板 description 必须是不超过 300 个字符的文本" };
  }
  if (raw.author !== undefined && (typeof raw.author !== "string" || raw.author.length > 40)) {
    return { ok: false, error: "模板 author 必须是不超过 40 个字符的文本" };
  }
  if (typeof raw.version !== "string" || !SEMVER_PATTERN.test(raw.version) || raw.version.length > 20) {
    return { ok: false, error: "模板 version 必须是 x.y.z 格式" };
  }
  if (typeof raw.minAppVersion !== "string" || !SEMVER_PATTERN.test(raw.minAppVersion) || raw.minAppVersion.length > 20) {
    return { ok: false, error: "模板 minAppVersion 必须是 x.y.z 格式" };
  }
  const currentVersion = resolvedVersion(options);
  if (isNewerVersion(raw.minAppVersion, currentVersion)) {
    return {
      ok: false,
      error: `模板需要应用版本 ${raw.minAppVersion} 或更高，当前为 ${currentVersion}`,
    };
  }
  if (raw.category !== undefined && (typeof raw.category !== "string" || !raw.category.trim() || raw.category.length > 20)) {
    return { ok: false, error: "模板 category 必须是 1–20 个字符的文本" };
  }
  if (raw.tags !== undefined) {
    if (!isStringArray(raw.tags)) return { ok: false, error: "模板 tags 必须是文本数组" };
    if (raw.tags.length > 10) return { ok: false, error: "模板 tags 最多 10 个" };
    if (raw.tags.some((tag) => !tag.trim() || tag.length > 20)) {
      return { ok: false, error: "每个 tag 必须是 1–20 个字符的文本" };
    }
  }
  const variablesResult = validateVariables(raw.variables);
  if (!variablesResult.ok) return { ok: false, error: variablesResult.error };
  const variables = variablesResult.variables;

  const taskErr = validateTaskRaw(raw.task);
  if (taskErr) return { ok: false, error: taskErr };
  const rawTask = raw.task as Record<string, unknown>;
  const rawPlaceholders = countPlaceholders(rawTask);
  const used = new Set<string>();
  scanPlaceholders(rawTask, used);
  const declared = new Map(variables.map((variable) => [variable.key, variable]));
  for (const key of used) {
    if (!declared.has(key)) return { ok: false, error: `任务中使用了未定义的变量：${key}` };
  }

  // 第一遍：按字段上下文用安全样例替换后走 normalizeTaskInput 与往返校验
  const substituted = substituteWithContext(rawTask, declared);
  if (!substituted.ok) return { ok: false, error: substituted.error };
  const concrete = validateSubstitutedTask(substituted.value as Record<string, unknown>);
  if (!concrete.ok) return { ok: false, error: concrete.error ?? "任务配置不合法" };

  // 第二遍：用保形单字符标记规范化（标记短于占位符，不会被字段长度上限截断），
  // 单次正则还原后检查残留并重新执行与 applyTemplate 相同的校验
  const markers = createMarkerMap(
    variables.map((variable) => variable.key),
    rawTask,
  );
  if (!markers) return { ok: false, error: "模板内容无法安全校验，请重试" };
  const sentinelSubstituted = substituteWithMarkers(rawTask, markers);
  if (!sentinelSubstituted.ok) return { ok: false, error: sentinelSubstituted.error };
  const sentinelTask = sentinelSubstituted.value as Record<string, unknown>;
  const sentinelHintRaw = typeof sentinelTask.targetHint === "string" ? sentinelTask.targetHint.trim() : undefined;
  let sentinelNormalized: TaskInput;
  try {
    sentinelNormalized = normalizeTaskInput(
      buildTaskInput(sentinelTask as unknown as TemplateTask, validationTarget(sentinelHintRaw)),
    );
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  if (!sentinelNormalized.steps.length) return { ok: false, error: "任务至少需要一个有效步骤" };
  const canonical = canonicalTask(sentinelNormalized, sentinelHintRaw);
  const placeholderTask = restoreMarkers(canonical, markers) as TemplateTask;
  if (
    hasResidualMarkers(placeholderTask, markers.chars) ||
    !samePlaceholderCounts(rawPlaceholders, countPlaceholders(placeholderTask))
  ) {
    return { ok: false, error: "模板字段超过长度上限，占位符无法完整保留" };
  }
  const reverifiedSub = substituteWithContext(placeholderTask, declared);
  if (!reverifiedSub.ok) return { ok: false, error: reverifiedSub.error };
  const reverified = validateSubstitutedTask(reverifiedSub.value as Record<string, unknown>);
  if (!reverified.ok) return { ok: false, error: reverified.error ?? "默认值套用校验失败" };

  const template: TaskTemplatePackage = {
    schema: TEMPLATE_SCHEMA,
    id,
    name,
    description: typeof raw.description === "string" ? raw.description.trim() : "",
    author: typeof raw.author === "string" && raw.author.trim() ? raw.author.trim() : "匿名",
    version: raw.version,
    minAppVersion: raw.minAppVersion,
    category: typeof raw.category === "string" && raw.category.trim() ? raw.category.trim() : "通用",
    tags: Array.isArray(raw.tags) ? raw.tags.map((tag) => tag.trim()) : [],
    variables,
    task: placeholderTask,
  };
  if (variables.every((variable) => variable.default !== undefined)) {
    const applied = applyTemplate(template, { currentVersion });
    if (!applied.ok) return { ok: false, error: `模板默认值套用校验失败：${applied.error}` };
  }
  return { ok: true, template, warnings: [] };
}

/** 从存储记录里取出纯模板包字段（去掉 source / 时间戳） */
export function packageOf(template: TaskTemplatePackage | StoredTaskTemplate): TaskTemplatePackage {
  return {
    schema: template.schema,
    id: template.id,
    name: template.name,
    description: template.description,
    author: template.author,
    version: template.version,
    minAppVersion: template.minAppVersion,
    category: template.category,
    tags: [...template.tags],
    variables: template.variables.map((item) => ({ ...item })),
    task: template.task,
  };
}

/* ------------------------------ 内置目录 ------------------------------ */

/** 当前版本下可用的内置模板目录（内置只读，source = builtin） */
export function listBuiltinTemplates(options: TemplateValidationOptions = {}): PublicTemplate[] {
  const out: PublicTemplate[] = [];
  for (const raw of BUILTIN_TEMPLATE_PACKAGES) {
    const result = validateTemplatePackage(raw, options);
    if (!result.ok) continue;
    out.push({ ...result.template, source: "builtin" });
  }
  return out;
}

export function findBuiltinTemplate(id: string, options: TemplateValidationOptions = {}): PublicTemplate | null {
  return listBuiltinTemplates(options).find((item) => item.id === id) ?? null;
}

/* ------------------------------ 变量套用 ------------------------------ */

function describeMissingVariables(missing: TemplateVariable[]): string {
  return `缺少模板变量：${missing.map((item) => `${item.key}（${item.label}）`).join("、")}`;
}

function resolveVariables(
  variables: TemplateVariable[],
  input: unknown,
): { ok: true; values: Record<string, string> } | { ok: false; error: string } {
  if (input !== undefined && input !== null && !isRecord(input)) {
    return { ok: false, error: "variables 必须是对象" };
  }
  const provided = isRecord(input) ? input : {};
  const values: Record<string, string> = {};
  const missing: TemplateVariable[] = [];
  for (const variable of variables) {
    const rawValue = provided[variable.key];
    if (rawValue !== undefined && rawValue !== null) {
      if (typeof rawValue !== "string") {
        return { ok: false, error: `变量 ${variable.key} 必须是文本` };
      }
      if (rawValue.length > 1000) {
        return { ok: false, error: `变量 ${variable.key} 不能超过 1000 个字符` };
      }
      if (!rawValue.trim()) {
        // 空串 / 纯空白：有默认值回落默认值；没有默认值的必填变量视为未填
        if (variable.default !== undefined) {
          values[variable.key] = variable.default;
          continue;
        }
        missing.push(variable);
        continue;
      }
      values[variable.key] = rawValue;
      continue;
    }
    if (variable.default !== undefined) {
      values[variable.key] = variable.default;
      continue;
    }
    missing.push(variable);
  }
  if (missing.length) return { ok: false, error: describeMissingVariables(missing) };
  return { ok: true, values };
}

/**
 * 套用模板：按「传入值 → 默认值 → 报错」解析变量，替换 task 中的 {{key}}，
 * 再做 normalizeTaskInput + DSL 往返校验，返回可预填任务编辑器的草稿。
 */
export function applyTemplate(
  template: TaskTemplatePackage,
  options: TemplateValidationOptions & { variables?: unknown } = {},
): TemplateApplyResult | { ok: false; error: string } {
  const currentVersion = resolvedVersion(options);
  if (isNewerVersion(template.minAppVersion, currentVersion)) {
    return {
      ok: false,
      error: `模板需要应用版本 ${template.minAppVersion} 或更高，当前为 ${currentVersion}`,
    };
  }
  const variableResult = resolveVariables(template.variables, options.variables);
  if (!variableResult.ok) return variableResult;
  const substituted = substituteValue(template.task, (key) => variableResult.values[key]);
  if (!substituted.ok) return substituted;
  const checked = validateSubstitutedTask(substituted.value as Record<string, unknown>);
  if (!checked.ok || !checked.normalized || !checked.templateTask) {
    return { ok: false, error: checked.error ?? "任务配置不合法" };
  }
  const { normalized, templateTask: canonical } = checked;
  const targetHint = checked.targetHint ?? "";

  const effectiveThreadId =
    canonical.threadId && canonical.threadId > 0
      ? canonical.threadId
      : normalized.threadId && normalized.threadId > 0
        ? normalized.threadId
        : undefined;
  let draft: TaskInput;
  try {
    const draftInput = buildTaskInput(canonical, draftTarget(targetHint, effectiveThreadId));
    // 话题写入 target.threadId（编辑器按 @目标#话题 回填并展示）；不留隐藏的顶层 threadId
    draftInput.threadId = null;
    draft = normalizeTaskInput(draftInput);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  const warnings = targetHint ? [] : ["模板没有预设目标，请在编辑器里填写要发送的机器人或群组"];
  return { ok: true, task: draft, targetHint, variables: variableResult.values, warnings };
}

/* ------------------------------ 脱敏导出 ------------------------------ */

const SECRET_KEY_NAMES =
  "access[_-]?token|refresh[_-]?token|api[_-]?key|apikey|api[_-]?hash|access[_-]?hash|secret[_-]?key|client[_-]?secret|secret|token|password|passwd|pwd|authorization|auth|session(?:[_-]?key)?";

/** 对不含模板占位符的纯文本脱敏 */
function scrubPlainTemplateText(value: string): string {
  let text = String(value ?? "");
  // Bearer 必须先去（否则 Authorization: Bearer xxx 的值只吃到 Bearer）
  text = text.replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 ***");
  // JSON 风格："token": "xxx"
  text = text.replace(
    new RegExp(`(["'](?:${SECRET_KEY_NAMES})["']\\s*[:=]\\s*["'])[^"'\\n]*(["'])`, "gi"),
    "$1***$2",
  );
  // 键值对 / URL 查询参数：token=xxx、api_key: xxx、password=xxx
  text = text.replace(
    new RegExp(
      `\\b([A-Za-z0-9_.-]*(?:${SECRET_KEY_NAMES}))(\\s*[:=：]\\s*)(?:"[^"\\n]*"|'[^'\\n]*'|[^\\s&,;，；]+)`,
      "gi",
    ),
    "$1$2***",
  );
  // 中文键名：密码 / 口令 / 密钥 / 令牌
  text = text.replace(
    /(密码|口令|密钥|秘钥|令牌)(\s*[:=：]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s&,;，；]+)/g,
    "$1$2***",
  );
  text = text.replace(/\bAKIA[0-9A-Z]{16}\b/g, "***");
  text = text.replace(/\b(?:sk|ghp|gho|ghs|xox[baprs])-[A-Za-z0-9_-]{12,}\b/gi, "***");
  // 手机号（支持 +86 / 空格 / 连字符）
  text = text.replace(/(?<!\d)(?:\+?86[\s-]?)?1[3-9]\d[\s-]?\d{4}[\s-]?\d{4}(?!\d)/g, "***");
  return text;
}

/** 匹配字面花括号片段（普通 {{...}} 或已转义 \{{...}}） */
const SCRUB_BRACE_FRAGMENT = /\\?\{\{[^{}]*\}\}/g;

/**
 * 处理一段不含已声明变量占位符的文本：
 * - 字面花括号片段（非变量名或已转义 \{{...}}）先脱敏括号内部内容，再替换成临时标记参与上下文脱敏
 *   （例如 apiHash={{密钥}} 会整体擦除成 apiHash=***），最后把仍保留的标记还原成 {{脱敏后内容}}
 * - 普通文本直接脱敏
 */
function scrubLiteralBraceSegments(
  segment: string,
  state: { code: number; text: string },
): string {
  if (!segment) return segment;
  const tokens = new Map<string, string>();
  const replaced = segment.replace(SCRUB_BRACE_FRAGMENT, (fragment) => {
    const escaped = fragment.startsWith("\\");
    const inner = fragment.slice(escaped ? 3 : 2, -2);
    const scrubbedInner = scrubPlainTemplateText(inner);
    const reconstructed = `${escaped ? "\\" : ""}{{${scrubbedInner}}}`;
    while (state.code <= 0xf8ff && state.text.includes(String.fromCharCode(state.code))) state.code += 1;
    if (state.code > 0xf8ff) return scrubbedInner;
    const token = String.fromCharCode(state.code);
    state.code += 1;
    tokens.set(token, reconstructed);
    return token;
  });
  const scrubbed = scrubPlainTemplateText(replaced);
  if (!tokens.size) return scrubbed;
  const cls = `[${Array.from(tokens.keys())
    .map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`)
    .join("")}]`;
  return scrubbed.replace(new RegExp(cls, "g"), (token) => tokens.get(token) ?? token);
}

/**
 * 自由文本脱敏：
 * - 只对 `declaredVariables` 里已声明的变量占位符整体豁免（如 token={{token}} 不会被吞成 token=***）
 * - 其他字面花括号（{{123}}、已转义 \{{...}}、未声明花括号）仍会脱敏括号内部与上下文，再保留花括号
 */
export function scrubTemplateText(value: string, declaredVariables?: ReadonlySet<string>): string {
  const text = String(value ?? "");
  if (!text) return text;
  const declared = declaredVariables && declaredVariables.size ? declaredVariables : null;
  const state = { code: 0xe000, text };
  let out = "";
  let last = 0;
  if (declared) {
    for (const match of text.matchAll(PLACEHOLDER_PATTERN)) {
      const key = match[1] ?? "";
      if (!declared.has(key)) continue;
      const index = match.index ?? 0;
      out += scrubLiteralBraceSegments(text.slice(last, index), state);
      out += match[0];
      last = index + match[0].length;
    }
  }
  out += scrubLiteralBraceSegments(text.slice(last), state);
  return out;
}

function scrubTaskStrings(value: unknown, declaredVariables?: ReadonlySet<string>, key?: string): unknown {
  if (typeof value === "string") {
    if (key === "targetHint") return value;
    return scrubTemplateText(value, declaredVariables);
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubTaskStrings(item, declaredVariables));
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [childKey, child] of Object.entries(value)) {
      out[childKey] = scrubTaskStrings(child, declaredVariables, childKey);
    }
    return out;
  }
  return value;
}

function scrubJsonStrings(value: unknown, skipKeys: Set<string> = new Set()): unknown {
  if (typeof value === "string") return scrubTemplateText(value);
  if (Array.isArray(value)) return value.map((item) => scrubJsonStrings(item, skipKeys));
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = skipKeys.has(key) ? item : scrubJsonStrings(item, skipKeys);
    }
    return out;
  }
  return value;
}

/** 正则类字段（提取 pattern / 条件 regex）无法安全脱敏时返回字段位置 */
function findSensitiveRegexField(
  value: unknown,
  declaredVariables?: ReadonlySet<string>,
  path = "task",
): string | null {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = findSensitiveRegexField(item, declaredVariables, `${path}[${index}]`);
      if (found) return found;
    }
    return null;
  }
  if (isRecord(value)) {
    for (const [key, item] of Object.entries(value)) {
      if ((key === "pattern" || key === "regex") && typeof item === "string") {
        if (scrubTemplateText(item, declaredVariables) !== item) return `${path}.${key}`;
        continue;
      }
      const found = findSensitiveRegexField(item, declaredVariables, `${path}.${key}`);
      if (found) return found;
    }
  }
  return null;
}

export interface FromTaskOptions {
  name?: unknown;
  description?: unknown;
  author?: unknown;
  category?: unknown;
  tags?: unknown;
  variables?: unknown;
  id?: string;
  now?: number;
}

/**
 * 从任务生成模板包（不落库）：
 * - 字段白名单只取可执行配置，accessHash / 手机号 / token / 日志 / 指标 / 运行态字段全部剥离
 * - 目标只保留 @username；没有 username 时省略数字 ID 并给出提示
 * - 自由文本里的手机号与密钥样式内容做脱敏
 */
export function templateFromTask(
  task: Task,
  options: FromTaskOptions & TemplateValidationOptions = {},
): { ok: true; template: TaskTemplatePackage; warnings: string[] } | { ok: false; error: string } {
  const warnings: string[] = [];
  const username = String(task.target?.username ?? "").trim().replace(/^@/, "");
  let targetHint = "";
  if (username) {
    targetHint = `@${username}`.slice(0, 80);
  } else if (String(task.target?.id ?? "").trim()) {
    warnings.push("原任务目标没有 @username，已省略数字目标 ID，套用模板后请手动填写目标");
  }
  const targetThreadId = task.target?.threadId && task.target.threadId > 0 ? task.target.threadId : undefined;
  const taskThreadId = task.threadId && task.threadId > 0 ? task.threadId : undefined;
  const effectiveThreadId = targetThreadId ?? taskThreadId;
  if (task.targets && task.targets.length > 1) {
    warnings.push("模板只保留主目标，附加目标请在保存任务时重新添加");
  }
  const now = options.now ?? Date.now();
  const rawName =
    typeof options.name === "string" && options.name.trim() ? options.name.trim() : `${task.name || "任务"} 模板`;
  const name = scrubTemplateText(rawName).slice(0, 60);
  const descriptionRaw =
    typeof options.description === "string"
      ? options.description
      : `由任务「${scrubTemplateText(task.name || "未命名")}」生成`;
  const categoryRaw = typeof options.category === "string" && options.category.trim() ? options.category.trim() : "通用";
  const authorRaw = typeof options.author === "string" && options.author.trim() ? options.author.trim() : "匿名";
  const requestedId = typeof options.id === "string" ? options.id.trim() : "";
  const id =
    requestedId && ID_PATTERN.test(requestedId) && !isReservedTemplateId(requestedId)
      ? requestedId
      : `custom-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

  const rawVariables = options.variables === undefined ? [] : options.variables;
  const declaredKeys = new Set<string>();
  if (Array.isArray(rawVariables)) {
    for (const item of rawVariables) {
      if (isRecord(item) && typeof item.key === "string") declaredKeys.add(item.key.trim());
    }
  }

  const retryPolicy = task.retryPolicy ?? undefined;
  const rawTask: Record<string, unknown> = {
    name: task.name || "未命名任务",
    ...(targetHint ? { targetHint } : {}),
    schedule: task.schedule,
    steps: task.steps,
    successKeywords: task.successKeywords ?? [],
    timeoutSeconds: task.timeoutSeconds,
    stepDelaySeconds: task.stepDelaySeconds,
    deleteAfterSeconds: task.deleteAfterSeconds,
    cleanupPrevious: task.cleanupPrevious,
    ...(retryPolicy ? { retryPolicy } : {}),
    ...(task.extractRules && task.extractRules.length ? { extractRules: task.extractRules } : {}),
    ...(task.group ? { group: task.group } : {}),
    ...(effectiveThreadId ? { threadId: effectiveThreadId } : {}),
  };
  const sensitiveRegex = findSensitiveRegexField(rawTask, declaredKeys);
  if (sensitiveRegex) {
    return {
      ok: false,
      error: `任务里的正则字段（${sensitiveRegex}）包含手机号或密钥样式内容，无法安全脱敏，请修改后再导出`,
    };
  }
  let scrubbedTask = scrubTaskStrings(rawTask, declaredKeys) as Record<string, unknown>;
  scrubbedTask.name = String(scrubbedTask.name ?? "").trim() || "未命名任务";
  // 字面 {{...}}（非变量名或已转义 \{{...}}）统一转义保存；已声明变量占位符保持原样
  scrubbedTask = escapeTemplateValue(scrubbedTask, declaredKeys) as Record<string, unknown>;
  const scrubbedVariables = scrubJsonStrings(rawVariables, new Set(["key"]));
  const scrubbedTags = scrubJsonStrings(options.tags === undefined ? [] : options.tags);
  const currentVersion = resolvedVersion(options);
  const minAppVersion = SEMVER_PATTERN.test(currentVersion) ? currentVersion : "0.24.0";
  const packageRaw: Record<string, unknown> = {
    schema: TEMPLATE_SCHEMA,
    id,
    name,
    description: scrubTemplateText(descriptionRaw).trim().slice(0, 300),
    author: scrubTemplateText(authorRaw).trim().slice(0, 40) || "匿名",
    version: "1.0.0",
    minAppVersion,
    category: scrubTemplateText(categoryRaw).trim().slice(0, 20) || "通用",
    tags: scrubbedTags,
    variables: scrubbedVariables,
    task: scrubbedTask,
  };
  const result = validateTemplatePackage(packageRaw, { currentVersion });
  if (!result.ok) return { ok: false, error: result.error };
  return { ok: true, template: result.template, warnings: [...warnings, ...result.warnings] };
}

/* ------------------------------ 导入预览 ------------------------------ */

export interface ImportPreviewSuccessItem {
  index: number;
  ok: true;
  template: TaskTemplatePackage;
  exists: boolean;
  warnings: string[];
}

export interface ImportPreviewErrorItem {
  index: number;
  ok: false;
  name?: string;
  error: string;
}

export type ImportPreviewItem = ImportPreviewSuccessItem | ImportPreviewErrorItem;

export interface ImportPreviewResult {
  ok: true;
  items: ImportPreviewItem[];
  validCount: number;
  invalidCount: number;
}

export type ImportPreviewFailure = { ok: false; error: string; status: number };

/**
 * 导入预览：只解析与校验，不落库。支持单个模板对象、模板数组或 `{ templates: [...] }`。
 * 文本上限 64 KB、条目上限 50；非法条目逐条报告原因。
 */
export function previewTemplateImport(
  text: string,
  options: TemplateValidationOptions & { existingIds?: Iterable<string> } = {},
): ImportPreviewResult | ImportPreviewFailure {
  if (typeof text !== "string" || !text.trim()) {
    return { ok: false, error: "导入内容不能为空", status: 400 };
  }
  if (byteLength(text) > MAX_TEMPLATE_IMPORT_BYTES * 4) {
    return { ok: false, error: "导入内容不能超过 64 KB", status: 413 };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: "导入内容不是合法的 JSON 文件", status: 400 };
  }
  let compactJson: string;
  try {
    compactJson = JSON.stringify(parsed);
  } catch {
    return { ok: false, error: "导入内容无法序列化", status: 400 };
  }
  if (byteLength(compactJson) > MAX_TEMPLATE_IMPORT_BYTES) {
    return { ok: false, error: "导入内容不能超过 64 KB", status: 413 };
  }
  let list: unknown[];
  if (Array.isArray(parsed)) {
    list = parsed;
  } else if (isRecord(parsed) && Array.isArray(parsed.templates)) {
    list = parsed.templates;
  } else if (isRecord(parsed)) {
    list = [parsed];
  } else {
    return { ok: false, error: "模板必须是 JSON 对象或数组", status: 400 };
  }
  if (!list.length) return { ok: false, error: "没有可导入的模板", status: 400 };
  if (list.length > MAX_TEMPLATE_IMPORT_ITEMS) {
    return { ok: false, error: `一次最多导入 ${MAX_TEMPLATE_IMPORT_ITEMS} 个模板`, status: 400 };
  }
  const existing = new Set(options.existingIds ?? []);
  const items: ImportPreviewItem[] = [];
  let validCount = 0;
  let invalidCount = 0;
  for (const [index, raw] of list.entries()) {
    const result = validateTemplatePackage(raw, options);
    if (result.ok) {
      validCount += 1;
      items.push({
        index,
        ok: true,
        template: result.template,
        exists: existing.has(result.template.id),
        warnings: [
          ...result.warnings,
          ...(existing.has(result.template.id) ? ["已有同 ID 的模板，确认导入时会跳过"] : []),
        ],
      });
    } else {
      invalidCount += 1;
      const rawName = isRecord(raw) && typeof raw.name === "string" ? raw.name.trim().slice(0, 60) : undefined;
      items.push({ index, ok: false, ...(rawName ? { name: rawName } : {}), error: result.error });
    }
  }
  return { ok: true, items, validCount, invalidCount };
}

/* ------------------------------ 存储辅助 ------------------------------ */

export interface TemplateStoreLike {
  getKv(key: string): string | null;
  setKv(key: string, value: string): void;
  getSettings(): { templates?: Array<{ id?: string; name?: string; command?: string }>; triggerPrefix?: string };
  saveSettings(patch: { templates?: Array<{ id?: string; name?: string; command?: string }> }): unknown;
  listTemplates(): StoredTaskTemplate[];
  getTemplate(id: string): StoredTaskTemplate | null;
  countTemplates(): number;
  createTemplate(record: StoredTaskTemplate): StoredTaskTemplate;
  deleteTemplate(id: string): void;
  deleteTemplatesBySource(source: "mine" | "import"): void;
}

export type SaveTemplateResult =
  | { ok: true; template: StoredTaskTemplate }
  | { ok: false; error: string; status: number };

function builtinIdSet(): Set<string> {
  return new Set(
    BUILTIN_TEMPLATE_PACKAGES.filter((raw): raw is Record<string, unknown> => isRecord(raw))
      .map((raw) => (typeof raw.id === "string" ? raw.id : ""))
      .filter(Boolean),
  );
}

/**
 * 校验并写入一个模板包：拒绝与内置/已有模板 ID 冲突、超过上限。
 * `template` 应已经过 validateTemplatePackage。
 */
export function saveTemplatePackage(
  store: TemplateStoreLike,
  template: TaskTemplatePackage,
  options: { source: "mine" | "import"; now?: number },
): SaveTemplateResult {
  if (builtinIdSet().has(template.id)) {
    return { ok: false, error: "模板 ID 与内置模板冲突", status: 409 };
  }
  if (store.getTemplate(template.id)) {
    return { ok: false, error: "模板 ID 已存在", status: 409 };
  }
  if (store.countTemplates() >= MAX_USER_TEMPLATES) {
    return { ok: false, error: `我的模板已达上限（${MAX_USER_TEMPLATES} 个）`, status: 400 };
  }
  const now = options.now ?? Date.now();
  const record: StoredTaskTemplate = {
    ...packageOf(template),
    source: options.source,
    createdAt: now,
    updatedAt: now,
  };
  return { ok: true, template: store.createTemplate(record) };
}

/** 批量确认导入：逐条重新校验并落库，跳过冲突 / 超限 / 非法条目并报告 */
export function commitTemplateImport(
  store: TemplateStoreLike,
  rawList: unknown[],
  options: TemplateValidationOptions & { source?: "mine" | "import"; now?: number } = {},
): { created: Array<{ id: string; name: string }>; skipped: Array<{ id?: string; name?: string; reason: string }> } {
  const created: Array<{ id: string; name: string }> = [];
  const skipped: Array<{ id?: string; name?: string; reason: string }> = [];
  const now = options.now ?? Date.now();
  for (const raw of rawList) {
    const validated = validateTemplatePackage(raw, options);
    if (!validated.ok) {
      const rawName = isRecord(raw) && typeof raw.name === "string" ? raw.name.trim().slice(0, 60) : undefined;
      const rawId = isRecord(raw) && typeof raw.id === "string" ? raw.id.slice(0, 48) : undefined;
      skipped.push({ ...(rawId ? { id: rawId } : {}), ...(rawName ? { name: rawName } : {}), reason: validated.error });
      continue;
    }
    const saved = saveTemplatePackage(store, validated.template, { source: options.source ?? "import", now });
    if (!saved.ok) {
      skipped.push({ id: validated.template.id, name: validated.template.name, reason: saved.error });
      continue;
    }
    created.push({ id: saved.template.id, name: saved.template.name });
  }
  return { created, skipped };
}

/* ------------------------------ 旧版迁移 ------------------------------ */

function legacyCandidateId(raw: unknown): string {
  const candidate =
    typeof raw === "string" ? raw.trim().toLowerCase().replace(/[^a-z0-9_-]/g, "-").slice(0, 40) : "";
  return ID_PATTERN.test(candidate) ? candidate : "";
}

function legacyId(raw: unknown, index: number, taken: Set<string>): string {
  const base = legacyCandidateId(raw) || `legacy-${index + 1}`;
  let id = base;
  let suffix = 2;
  while (taken.has(id) || isReservedTemplateId(id)) {
    id = `${base}-${suffix}`.slice(0, 48);
    suffix += 1;
  }
  taken.add(id);
  return id;
}

/** 把一条旧版 { id, name, command } 转成模板包；失败返回 null（调用方保留原条目） */
function legacyEntryToPackage(
  item: Record<string, unknown>,
  index: number,
  taken: Set<string>,
  options: TemplateValidationOptions & { prefix?: string },
): TaskTemplatePackage | null {
  const currentVersion = resolvedVersion(options);
  const minAppVersion = SEMVER_PATTERN.test(currentVersion) ? currentVersion : "0.24.0";
  const prefix = options.prefix ?? "";
  const command = typeof item.command === "string" ? item.command.trim().slice(0, 500) : "";
  if (!command) return null;
  const nameRaw = typeof item.name === "string" ? item.name.trim().slice(0, 60) : "";
  const id = legacyId(item.id, index, taken);
  const stripped = prefix ? stripTriggerPrefix(command, prefix) : { matched: false, rest: command };
  const parseText = stripped.matched ? stripped.rest : command;
  const parsed = parseTrigger(parseText, { allowMissingTarget: true });
  let taskRaw: Record<string, unknown> | null = null;
  if (parsed.ok && parsed.result.kind === "create" && parsed.result.task) {
    try {
      const parsedTask = normalizeTaskInput({
        ...parsed.result.task,
        name: nameRaw || parsed.result.task.name || `模板 ${index + 1}`,
      });
      const username = String(parsedTask.target.username ?? "").trim().replace(/^@/, "");
      const effectiveThreadId =
        parsedTask.target.threadId && parsedTask.target.threadId > 0
          ? parsedTask.target.threadId
          : parsedTask.threadId && parsedTask.threadId > 0
            ? parsedTask.threadId
            : undefined;
      taskRaw = {
        name: nameRaw || parsedTask.name,
        ...(username ? { targetHint: `@${username}` } : {}),
        schedule: parsedTask.schedule,
        steps: parsedTask.steps,
        successKeywords: parsedTask.successKeywords,
        timeoutSeconds: parsedTask.timeoutSeconds,
        stepDelaySeconds: parsedTask.stepDelaySeconds,
        deleteAfterSeconds: parsedTask.deleteAfterSeconds,
        cleanupPrevious: parsedTask.cleanupPrevious,
        ...(parsedTask.retryPolicy ? { retryPolicy: parsedTask.retryPolicy } : {}),
        ...(parsedTask.extractRules ? { extractRules: parsedTask.extractRules } : {}),
        ...(parsedTask.group ? { group: parsedTask.group } : {}),
        ...(effectiveThreadId ? { threadId: effectiveThreadId } : {}),
      };
    } catch {
      taskRaw = null;
    }
  }
  const attempts: Array<Record<string, unknown>> = [];
  if (taskRaw) attempts.push(taskRaw);
  attempts.push({
    name: scrubTemplateText(nameRaw || "旧版模板").slice(0, 80) || "旧版模板",
    schedule: { kind: "daily", time: "09:00", jitterSeconds: 0 },
    steps: [{ type: "text", text: scrubTemplateText(command).slice(0, 500) }],
    successKeywords: [],
  });
  for (const task of attempts) {
    // 旧指令里的字面 {{...}} 是普通文本，转义后存进模板；套用时会还原成字面量
    const escapedTask = escapeTemplateValue(task) as Record<string, unknown>;
    const result = validateTemplatePackage(
      {
        schema: TEMPLATE_SCHEMA,
        id,
        name: scrubTemplateText(nameRaw || `模板 ${index + 1}`).slice(0, 60) || `模板 ${index + 1}`,
        description: "从旧版自定义模板迁移",
        author: "匿名",
        version: "1.0.0",
        minAppVersion,
        category: "通用",
        tags: [],
        variables: [],
        task: escapedTask,
      },
      { currentVersion },
    );
    if (result.ok) return result.template;
  }
  return null;
}

/**
 * 把旧版 Settings.templates（{id,name,command}）转换成模板包：
 * 指令通过 parseTrigger 解析成任务配置；解析失败时退化为发送原始文本的任务。
 */
export function legacyTemplatesToPackages(
  legacy: unknown,
  options: TemplateValidationOptions & { prefix?: string; now?: number } = {},
): TaskTemplatePackage[] {
  if (!Array.isArray(legacy)) return [];
  const taken = builtinIdSet();
  const out: TaskTemplatePackage[] = [];
  for (const [index, item] of legacy.slice(0, MAX_USER_TEMPLATES).entries()) {
    if (!isRecord(item)) continue;
    const pkg = legacyEntryToPackage(item, index, taken, options);
    if (pkg) out.push(pkg);
  }
  return out;
}

function parseLegacyMap(raw: string | null): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string") out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

function legacyEntryKey(item: Record<string, unknown>): string {
  return JSON.stringify([
    typeof item.id === "string" ? item.id : "",
    typeof item.name === "string" ? item.name : "",
    typeof item.command === "string" ? item.command : "",
  ]);
}

function readLegacyOriginIds(store: TemplateStoreLike): Set<string> {
  const result = new Set<string>();
  const raw = store.getKv(LEGACY_ORIGIN_KEY);
  if (raw !== null) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        for (const id of parsed) {
          if (typeof id === "string" && id) result.add(id);
        }
        return result;
      }
    } catch {
      /* 新键损坏时退回从 legacyMap 推导 */
    }
  }
  for (const id of Object.values(parseLegacyMap(store.getKv(LEGACY_MAP_KEY)))) {
    if (id) result.add(id);
  }
  return result;
}

function writeLegacyOriginIds(store: TemplateStoreLike, ids: Set<string>): void {
  store.setKv(LEGACY_ORIGIN_KEY, JSON.stringify([...ids].sort()));
}

/** 现代模板接口修改/删除模板后，不再把它当作可被旧 settings 写入清理的旧式条目 */
export function forgetLegacyTemplateOrigin(store: TemplateStoreLike, id: string): void {
  const ids = readLegacyOriginIds(store);
  if (ids.delete(id)) writeLegacyOriginIds(store, ids);
  const map = parseLegacyMap(store.getKv(LEGACY_MAP_KEY));
  let changed = false;
  for (const [key, value] of Object.entries(map)) {
    if (value === id) {
      delete map[key];
      changed = true;
    }
  }
  if (changed) store.setKv(LEGACY_MAP_KEY, JSON.stringify(map));
}

/**
 * 首次读取时把旧 Settings.templates 迁移到 templates 表：
 * - 逐条转换并保存；保存失败（冲突 / 上限）或转换失败的条目原样保留在旧字段里，下次读取继续重试
 * - 成功迁移的条目立即从旧列表移除；kv 映射命中时无条件跳过（即使模板后来被用户删除也不重建）
 * - 只有剩余条目为 0 时才打迁移完成标记
 * @returns 本次迁移的数量
 */
export function migrateLegacyTemplates(
  store: TemplateStoreLike,
  options: TemplateValidationOptions & { now?: number } = {},
): number {
  if (store.getKv(TEMPLATES_MIGRATED_KEY) === "1") return 0;
  const settings = store.getSettings();
  const legacy = Array.isArray(settings.templates) ? settings.templates : [];
  const now = options.now ?? Date.now();
  const currentVersion = resolvedVersion(options);
  const prefix = settings.triggerPrefix ?? "tg";
  const map = parseLegacyMap(store.getKv(LEGACY_MAP_KEY));
  const originIds = readLegacyOriginIds(store);
  const taken = new Set<string>(builtinIdSet());
  for (const existing of store.listTemplates()) taken.add(existing.id);

  let migrated = 0;
  const remaining: Array<{ id?: string; name?: string; command?: string }> = [];
  for (const [index, item] of legacy.entries()) {
    if (!isRecord(item)) continue;
    const command = typeof item.command === "string" ? item.command.trim() : "";
    if (!command) continue;
    const key = legacyEntryKey(item);
    if (map[key] !== undefined) continue;
    const pkg = legacyEntryToPackage(item, index, taken, { prefix, currentVersion });
    if (!pkg) {
      remaining.push(item as { id?: string; name?: string; command?: string });
      continue;
    }
    const saved = saveTemplatePackage(store, pkg, { source: "mine", now });
    if (!saved.ok) {
      remaining.push(item as { id?: string; name?: string; command?: string });
      continue;
    }
    map[key] = saved.template.id;
    originIds.add(saved.template.id);
    store.setKv(LEGACY_MAP_KEY, JSON.stringify(map));
    migrated += 1;
  }
  writeLegacyOriginIds(store, originIds);
  store.saveSettings({ templates: remaining });
  if (remaining.length === 0) store.setKv(TEMPLATES_MIGRATED_KEY, "1");
  return migrated;
}

/** 旧版兼容输出：只把「我的模板」转回 Settings.templates 的 { id, name, command } 形态（不截断丢失占位符） */
export function legacySettingsTemplates(
  templates: StoredTaskTemplate[],
): Array<{ id: string; name: string; command: string }> {
  const out: Array<{ id: string; name: string; command: string }> = [];
  for (const record of templates) {
    if (record.source !== "mine") continue;
    try {
      const task = packageOf(record).task;
      const normalized = normalizeTaskInput(buildTaskInput(task, validationTarget(task.targetHint)));
      const command = taskToCommand(normalized, "");
      if (command) out.push({ id: record.id, name: record.name, command });
    } catch {
      /* 单条损坏不影响其它模板 */
    }
  }
  return out;
}

export interface LegacySettingsSyncResult {
  created: number;
  deleted: number;
  preserved: number;
}

/**
 * 旧版 /api/settings 的 templates 写入按 ID 增量合并：
 * - 已有同 ID（或迁移映射命中）的模板保留完整包、来源与时间戳，不用旧指令重建；
 * - 只清理「旧式来源」且本次列表确认缺失的模板；现代模板与 source=import 一律保留；
 * - 新条目按旧指令转换成 mine 模板，并记录旧式来源以便后续删除。
 */
export function syncLegacySettingsTemplates(
  store: TemplateStoreLike,
  legacy: unknown[],
  options: TemplateValidationOptions & { prefix?: string; now?: number } = {},
): LegacySettingsSyncResult {
  const result: LegacySettingsSyncResult = { created: 0, deleted: 0, preserved: 0 };
  const list = Array.isArray(legacy) ? legacy.slice(0, MAX_USER_TEMPLATES) : [];
  const now = options.now ?? Date.now();
  const currentVersion = resolvedVersion(options);
  const prefix = options.prefix ?? store.getSettings().triggerPrefix ?? "tg";
  const existing = store.listTemplates();
  const existingById = new Map(existing.map((record) => [record.id, record]));
  const legacyMap = parseLegacyMap(store.getKv(LEGACY_MAP_KEY));
  const originIds = readLegacyOriginIds(store);

  const resolvedIds = list.map((raw): string | null => {
    if (!isRecord(raw)) return null;
    const mapped = legacyMap[legacyEntryKey(raw)];
    if (mapped && existingById.has(mapped)) return mapped;
    const candidate = legacyCandidateId(raw.id);
    if (candidate && existingById.has(candidate)) return candidate;
    return null;
  });
  const presentIds = new Set(resolvedIds.filter((id): id is string => Boolean(id)));
  let mapChanged = false;
  for (const record of existing) {
    if (record.source !== "mine" || !originIds.has(record.id) || presentIds.has(record.id)) continue;
    store.deleteTemplate(record.id);
    originIds.delete(record.id);
    for (const [key, value] of Object.entries(legacyMap)) {
      if (value === record.id) {
        delete legacyMap[key];
        mapChanged = true;
      }
    }
    result.deleted += 1;
  }

  const taken = new Set<string>([
    ...builtinIdSet(),
    ...RESERVED_TEMPLATE_IDS,
    ...store.listTemplates().map((record) => record.id),
  ]);
  for (const [index, raw] of list.entries()) {
    if (!isRecord(raw)) continue;
    if (resolvedIds[index]) {
      result.preserved += 1;
      continue;
    }
    const pkg = legacyEntryToPackage(raw, index, taken, { prefix, currentVersion });
    if (!pkg) continue;
    const saved = saveTemplatePackage(store, pkg, { source: "mine", now });
    if (!saved.ok) continue;
    result.created += 1;
    originIds.add(saved.template.id);
    legacyMap[legacyEntryKey(raw)] = saved.template.id;
    mapChanged = true;
  }
  writeLegacyOriginIds(store, originIds);
  if (mapChanged) store.setKv(LEGACY_MAP_KEY, JSON.stringify(legacyMap));
  return result;
}
