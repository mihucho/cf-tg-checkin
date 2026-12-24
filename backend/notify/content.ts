/**
 * 通知事件内容模型：所有事件统一生成 { title, text, card }。
 *
 * 纯函数：时间统一在 finalize 阶段追加（text 末尾一次、卡片备注一次），
 * 这样 Telegram 私聊、通用 Webhook 与钉钉/企微/飞书卡片看到的是同一份内容，
 * 也不会出现「标题里一次、正文里又一次」的重复时间。
 */
import type { DigestCard, DigestCardRow } from "./digest";
import { describeLowRate, type TaskRate } from "./rate";
import { formatInTimezone } from "../schedule/time";
import { notifyEventTone, type NotifyTone } from "./events";

/** 正文（标题 + 换行 + text）总长上限，超出截断 */
export const NOTIFY_TEXT_LIMIT = 1500;

export interface NotifyContent {
  title: string;
  text: string;
  card: DigestCard;
  tone: NotifyTone;
}

export interface NotifyContentDraft {
  title: string;
  tone?: NotifyTone;
  summary?: string;
  rows?: DigestCardRow[];
  bullets?: string[];
  quote?: string;
  footnotes?: string[];
  /** 不传时按 summary + bullets + quote + footnotes 拼正文；正文追加时间在 finalize 里统一做 */
  text?: string;
}

/** 把结构化草稿拼成三件套（不含时间） */
export function draftToContent(draft: NotifyContentDraft): NotifyContent {
  const bullets = draft.bullets ?? [];
  const footnotes = draft.footnotes ?? [];
  const quote = draft.quote?.trim() || undefined;
  const lines = draft.text !== undefined
    ? [draft.text]
    : [draft.summary, ...bullets, quote, ...footnotes];
  const text = lines
    .map((line) => (line ? stripInlineCodeMarkup(line) : ""))
    .filter((line) => Boolean(line && line.trim()))
    .join("\n");
  return {
    title: draft.title,
    text,
    tone: draft.tone ?? "info",
    card: {
      title: draft.title,
      summary: draft.summary,
      rows: draft.rows ?? [],
      bullets,
      ...(quote ? { quote } : {}),
      footnotes,
    },
  };
}

/** 给内容补上唯一的一次时间，并把标题 + 正文总长截断到上限 */
export function finalizeNotifyContent(
  content: NotifyContent,
  options: { now: number; timezone: number },
): NotifyContent {
  const timeLine = `时间：${formatInTimezone(options.now, options.timezone)}`;
  const hasTime = /(^|\n)时间：/.test(content.text);
  const body = hasTime
    ? content.text.trim()
    : [content.text.trim(), timeLine].filter(Boolean).join("\n");
  const footnotes = hasTime ? content.card.footnotes : [...content.card.footnotes, timeLine];

  const maxText = Math.max(0, NOTIFY_TEXT_LIMIT - content.title.length - 1);
  let text = body;
  if (body.length > maxText) {
    if (body.endsWith(timeLine) && maxText > timeLine.length) {
      const room = maxText - timeLine.length - 1;
      text = `${body.slice(0, Math.max(0, room - 1))}…\n${timeLine}`;
    } else {
      text = maxText > 0 ? `${body.slice(0, Math.max(0, maxText - 1))}…` : "";
    }
  }

  return {
    title: content.title,
    text,
    tone: content.tone,
    card: { ...content.card, footnotes },
  };
}

/** 行内代码标记（私有区字符，避免与用户来源文本里的反引号混淆） */
export const INLINE_CODE_OPEN = "\uE000";
export const INLINE_CODE_CLOSE = "\uE001";

/** 生成一个结构化的行内代码片段；各渠道渲染时再决定用行内代码 / 加粗 / 纯文本 */
export function inlineCode(text: string): string {
  const clean = String(text ?? "").replace(/[\uE000\uE001]/g, "");
  return `${INLINE_CODE_OPEN}${clean}${INLINE_CODE_CLOSE}`;
}

/** 去掉结构化标记，只留纯文本内容 */
export function stripInlineCodeMarkup(text: string): string {
  return String(text ?? "").replace(/\uE000([\s\S]*?)\uE001/g, "$1");
}

/** 兜底：只有 title + text 时生成一张最小卡片（所有渠道都能渲染） */
export function simpleContent(title: string, text: string, tone: NotifyTone = "info"): NotifyContent {
  const lines = String(text ?? "")
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => Boolean(line.trim()));
  return draftToContent({ title, tone, bullets: lines });
}

/**
 * Telegram 私聊纯文本版式（parseMode: false，不做 HTML/Markdown 转义）：
 * 首行标题 + 空行 + `• 明细`，引用长文本用 `┃ ` 前缀，时间放在末尾。
 */
export function renderTelegramText(content: NotifyContent): string {
  const lines: string[] = [content.title];
  const body: string[] = [];
  if (content.card.summary) body.push(stripInlineCodeMarkup(content.card.summary));
  for (const bullet of content.card.bullets) body.push(`• ${stripInlineCodeMarkup(bullet)}`);
  if (content.card.quote) {
    for (const line of content.card.quote.split("\n")) body.push(`┃ ${stripInlineCodeMarkup(line)}`);
  }
  const timeLines = content.card.footnotes
    .filter((line) => /^时间：/.test(line))
    .map(stripInlineCodeMarkup);
  const extras = content.card.footnotes
    .filter((line) => !/^时间：/.test(line))
    .map(stripInlineCodeMarkup);
  for (const line of extras) body.push(`• ${line}`);
  const sections = [content.title];
  if (body.length) sections.push(body.join("\n"));
  if (timeLines.length) sections.push(timeLines.join("\n"));
  const text = sections.join("\n\n");
  if (text.length <= NOTIFY_TEXT_LIMIT) return text;
  const room = Math.max(0, NOTIFY_TEXT_LIMIT - timeLines.join("\n").length - 2);
  return `${text.slice(0, Math.max(0, room - 1))}…\n${timeLines.join("\n")}`;
}

/** 截断并压成一行（用于摘要类字段） */
export function clipLine(text: string, limit: number): string {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
}

/** 截断但保留换行（机器人回复可能多行） */
function clipMultiline(text: string, limit: number): string {
  const clean = String(text ?? "").trim();
  return clean.length > limit ? `${clean.slice(0, limit)}…` : clean;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value < 10 && unit > 0 ? 1 : 0)} ${units[unit]}`;
}

export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)} 毫秒`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} 秒`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes} 分 ${seconds} 秒`;
}

function nextRunLabel(nextRunAt: number | null | undefined, timezone: number): string | null {
  return nextRunAt ? `下次执行：${formatInTimezone(nextRunAt, timezone)}` : null;
}

/* ---------------------------------------------------------------- 任务执行 */

export interface RunFailedContentInput {
  taskName: string;
  taskId?: number | null;
  /** 失败的目标标签（多目标时只列失败的那些） */
  failedTargets: string[];
  totalTargets?: number;
  reason: string;
  reply?: string | null;
  /** 含本次在内的连续失败次数 */
  streak: number;
  durationMs?: number;
  nextRunAt?: number | null;
  /** 本次是不是自动重试后仍然失败 */
  retried?: boolean;
  timezone: number;
}

export function buildRunFailedContent(input: RunFailedContentInput): NotifyContent {
  const targetText = input.failedTargets.length ? input.failedTargets.join("、") : "—";
  const total = input.totalTargets ?? input.failedTargets.length;
  const targetDetail =
    total > input.failedTargets.length && input.failedTargets.length
      ? `${targetText}（共 ${total} 个目标，失败 ${input.failedTargets.length} 个）`
      : targetText;
  const reason = clipMultiline(input.reason, 300);
  const reply = clipMultiline(input.reply ?? "", 500);
  const quote = reply ? `失败原因：${reason}\n机器人回复：${reply}` : `失败原因：${reason}`;
  const bullets = [`目标：${targetDetail}`];
  bullets.push(`连续失败：${input.streak} 次`);
  bullets.push(`自动重试：${input.retried ? "已自动重试，仍失败" : "未触发自动重试"}`);
  if (input.durationMs !== undefined) bullets.push(`耗时：${formatDurationMs(input.durationMs)}`);
  const next = nextRunLabel(input.nextRunAt, input.timezone);
  const rows: DigestCardRow[] = [
    { label: "任务", value: input.taskId ? `${input.taskName}（#${input.taskId}）` : input.taskName },
    { label: "目标", value: targetDetail },
    { label: "连续失败", value: `${input.streak} 次` },
  ];
  if (next) rows.push({ label: "下次执行", value: next.replace(/^下次执行：/, "") });
  return draftToContent({
    title: input.retried ? `⚠️ 任务「${input.taskName}」自动重试后仍失败` : `⚠️ 任务「${input.taskName}」执行失败`,
    tone: notifyEventTone("run_failed"),
    summary: input.retried ? `任务「${input.taskName}」自动重试后仍失败` : `任务「${input.taskName}」执行失败`,
    rows,
    bullets,
    quote,
    footnotes: next ? [next] : [],
  });
}

export interface RunSuccessContentInput {
  taskName: string;
  taskId?: number | null;
  result: string;
  durationMs?: number;
  nextRunAt?: number | null;
  timezone: number;
}

export function buildRunSuccessContent(input: RunSuccessContentInput): NotifyContent {
  const result = clipMultiline(input.result, 300);
  const bullets = [`结果：${result}`];
  if (input.durationMs !== undefined) bullets.push(`耗时：${formatDurationMs(input.durationMs)}`);
  const next = nextRunLabel(input.nextRunAt, input.timezone);
  const rows: DigestCardRow[] = [
    { label: "任务", value: input.taskId ? `${input.taskName}（#${input.taskId}）` : input.taskName },
    { label: "结果", value: result },
  ];
  if (input.durationMs !== undefined) rows.push({ label: "耗时", value: formatDurationMs(input.durationMs) });
  if (next) rows.push({ label: "下次执行", value: next.replace(/^下次执行：/, "") });
  return draftToContent({
    title: `✅ 任务「${input.taskName}」执行成功`,
    tone: notifyEventTone("run_success"),
    summary: `任务「${input.taskName}」执行成功`,
    rows,
    bullets,
    footnotes: next ? [next] : [],
  });
}

export interface RunRecoveredContentInput {
  taskName: string;
  taskId?: number | null;
  previousStreak: number;
  result: string;
  durationMs?: number;
  nextRunAt?: number | null;
  timezone: number;
}

export function buildRunRecoveredContent(input: RunRecoveredContentInput): NotifyContent {
  const result = clipMultiline(input.result, 300);
  const bullets = [
    `之前连续失败：${input.previousStreak} 次`,
    `本次结果：${result}`,
  ];
  if (input.durationMs !== undefined) bullets.push(`耗时：${formatDurationMs(input.durationMs)}`);
  const next = nextRunLabel(input.nextRunAt, input.timezone);
  const rows: DigestCardRow[] = [
    { label: "任务", value: input.taskId ? `${input.taskName}（#${input.taskId}）` : input.taskName },
    { label: "之前连续失败", value: `${input.previousStreak} 次` },
    { label: "本次结果", value: result },
  ];
  if (next) rows.push({ label: "下次执行", value: next.replace(/^下次执行：/, "") });
  return draftToContent({
    title: `✅ 任务「${input.taskName}」恢复正常`,
    tone: notifyEventTone("run_recovered"),
    summary: `连续失败 ${input.previousStreak} 次后恢复，本次执行成功`,
    rows,
    bullets,
    footnotes: next ? [next] : [],
  });
}

export interface AutoPausedContentInput {
  taskName: string;
  taskId?: number | null;
  streak: number;
  reason: string;
}

export function buildAutoPausedContent(input: AutoPausedContentInput): NotifyContent {
  const reason = clipMultiline(input.reason || "执行失败", 200);
  return draftToContent({
    title: `⏸ 任务「${input.taskName}」已自动暂停`,
    tone: notifyEventTone("auto_paused"),
    summary: `连续失败 ${input.streak} 次，任务已自动停用`,
    rows: [
      { label: "任务", value: input.taskId ? `${input.taskName}（#${input.taskId}）` : input.taskName },
      { label: "连续失败", value: `${input.streak} 次` },
      { label: "最后失败原因", value: reason },
      { label: "状态", value: "已自动停用" },
    ],
    bullets: [
      `连续失败：${input.streak} 次`,
      "恢复指引：排查后到任务详情里重新启用；可在设置里关掉失败提醒。",
    ],
    quote: `最后失败原因：${reason}`,
  });
}

/* ---------------------------------------------------------------- 连接 / 会话 / 登录 */

export interface ConnectionProblemContentInput {
  taskName?: string | null;
  /** 受影响的任务数（整批失败时） */
  affectedCount?: number;
  reason: string;
}

export function buildConnectionProblemContent(
  type: "session_expired" | "connection_error",
  input: ConnectionProblemContentInput,
): NotifyContent {
  const scope = input.taskName
    ? `任务「${input.taskName}」`
    : input.affectedCount && input.affectedCount > 0
      ? `全部 ${input.affectedCount} 个任务`
      : "全部任务";
  const reason = clipMultiline(input.reason, 200);
  const session = type === "session_expired";
  const action = session
    ? "到「账号」页重新登录，恢复后到期的任务会继续执行"
    : "通常是网络/机房问题，稍后会自动重试，无需手动处理";
  return draftToContent({
    title: session ? "⚠️ Telegram 登录已失效" : "⚠️ 签到台连不上 Telegram",
    tone: notifyEventTone(type),
    summary: session ? "Telegram 登录已失效，任务已暂停执行" : "连不上 Telegram，到期任务未执行",
    rows: [
      { label: "影响范围", value: scope },
      { label: "原因", value: reason },
      { label: "后续动作", value: action },
    ],
    bullets: [`影响范围：${scope}`, `原因：${reason}`, `后续动作：${action}`],
  });
}

export function buildLoginFailedContent(detail: string): NotifyContent {
  const info = clipMultiline(detail, 300) || "有人多次输错管理界面口令，登录已被临时锁定。";
  return draftToContent({
    title: "🔒 管理界面登录被暂时锁定",
    tone: notifyEventTone("login_failed"),
    summary: "管理界面登录失败次数过多，已被临时锁定",
    rows: [{ label: "详情", value: info }],
    bullets: [`详情：${info}`, "后续动作：如非本人操作，请尽快检查管理口令。"],
  });
}

/* ---------------------------------------------------------------- 存储 / 成功率 */

export interface StorageWarningContentInput {
  bytes: number;
  percent: number;
  threshold: number;
  logCount: number;
  taskCount: number;
  monitorCount?: number;
}

export function buildStorageWarningContent(input: StorageWarningContentInput): NotifyContent {
  const used = formatBytes(input.bytes);
  const occupancy =
    `日志 ${input.logCount} 条 · 任务 ${input.taskCount} 个` +
    (input.monitorCount !== undefined ? ` · 监控 ${input.monitorCount} 个` : "");
  return draftToContent({
    title: "💾 存储用量偏高",
    tone: notifyEventTone("storage_warning"),
    summary: `已用 ${used}（约 ${input.percent}%，阈值 ${input.threshold}%）`,
    rows: [
      { label: "已用", value: used },
      { label: "百分比", value: `${input.percent}%` },
      { label: "阈值", value: `${input.threshold}%` },
      { label: "日志条数", value: `${input.logCount} 条` },
      { label: "任务数", value: `${input.taskCount} 个` },
      ...(input.monitorCount !== undefined ? [{ label: "监控数", value: `${input.monitorCount} 个` }] : []),
    ],
    bullets: [
      `当前占用：${occupancy}`,
      "建议：可以先清空日志，或减少任务数量；长期偏高说明该换更大额度了。",
    ],
  });
}

export interface SuccessRateLowContentInput {
  taskName: string;
  taskId?: number | null;
  rate: TaskRate;
  threshold: number;
  windowDays: number;
  nextRunAt?: number | null;
  timezone: number;
}

export function buildSuccessRateLowContent(input: SuccessRateLowContentInput): NotifyContent {
  const stats = describeLowRate(input.rate, { threshold: input.threshold, windowDays: input.windowDays });
  const next = nextRunLabel(input.nextRunAt, input.timezone);
  const rows: DigestCardRow[] = [
    { label: "任务", value: input.taskId ? `${input.taskName}（#${input.taskId}）` : input.taskName },
    { label: "执行次数", value: String(input.rate.total) },
    { label: "成功 / 失败", value: `${input.rate.ok} / ${input.rate.fail}` },
    { label: "成功率", value: `${input.rate.rate}%` },
    { label: "阈值", value: `${input.threshold}%` },
  ];
  if (next) rows.push({ label: "下次执行", value: next.replace(/^下次执行：/, "") });
  return draftToContent({
    title: `📉 任务「${input.taskName}」成功率偏低`,
    tone: notifyEventTone("success_rate_low"),
    summary: `最近 ${input.windowDays} 天成功率 ${input.rate.rate}%（低于阈值 ${input.threshold}%）`,
    rows,
    bullets: [`统计：${stats}`],
    footnotes: next ? [next] : [],
  });
}

/* ---------------------------------------------------------------- 指标 */

export interface MetricAlertContentInput {
  kind: "metric_changed" | "metric_threshold";
  taskName: string;
  taskId?: number | null;
  ruleName: string;
  targetLabel: string;
  currentText: string;
  previousText?: string | null;
  deltaText?: string | null;
  /** 阈值类型与阈值文本（含单位）；仅 metric_threshold 有 */
  threshold?: { side: "above" | "below"; limitText: string } | null;
  /** 阈值依据：single=本次提取值（默认）；day=当日累计 */
  thresholdBasis?: "single" | "day";
  /** 阈值判定实际使用的数值文本（当日累计时与当前值不同） */
  thresholdActualText?: string | null;
  /** 累计求和规则：全部保留点累计总数（含单位） */
  totalText?: string | null;
  /** 累计求和规则：当前本地日新增（含单位） */
  todayText?: string | null;
}

export function buildMetricAlertContent(input: MetricAlertContentInput): NotifyContent {
  const previous = input.previousText ?? "—";
  const delta = input.deltaText ?? "";
  const rows: DigestCardRow[] = [
    { label: "任务", value: input.taskId ? `${input.taskName}（#${input.taskId}）` : input.taskName },
    { label: "目标", value: input.targetLabel },
    { label: "规则", value: input.ruleName },
    { label: "当前值", value: input.currentText },
    { label: "上次值", value: previous },
  ];
  if (delta) rows.push({ label: "变化", value: delta });
  const bullets = [`目标：${input.targetLabel}`];
  const thresholdBasis = input.thresholdBasis === "day" ? "day" : "single";
  const thresholdActual =
    thresholdBasis === "day" ? input.thresholdActualText ?? input.currentText : input.currentText;
  if (input.kind === "metric_threshold" && input.threshold) {
    const limitLabel = input.threshold.side === "above" ? "上限" : "下限";
    rows.push({ label: "阈值", value: `${limitLabel} ${input.threshold.limitText}` });
    rows.push({
      label: thresholdBasis === "day" ? "当日累计" : "本次提取",
      value: thresholdActual,
    });
    bullets.push(`阈值：${limitLabel} ${input.threshold.limitText}`);
    bullets.push(`判定依据：${thresholdBasis === "day" ? "当日累计" : "本次提取值"}`);
  }
  bullets.push(`当前值：${input.currentText}`);
  bullets.push(`上次值：${previous}`);
  if (delta) bullets.push(`变化：${delta}`);
  bullets.push(`定位：任务 #${input.taskId ?? "?"} / 规则「${input.ruleName}」`);

  const totalText = input.totalText?.trim() || null;
  const todayText = input.todayText?.trim() || null;
  const isThreshold = input.kind === "metric_threshold" && input.threshold;
  // thresholdBasis=day 时「当日累计」与「今日新增」是同一数值，只保留一条，避免重复
  const sameDayAndToday = Boolean(isThreshold && thresholdBasis === "day");
  const showToday = !sameDayAndToday && Boolean(todayText);
  if (totalText) {
    rows.push({ label: "累计总数", value: totalText });
    bullets.push(`累计总数：${totalText}`);
  }
  if (showToday && todayText) {
    rows.push({ label: "今日新增", value: todayText });
    bullets.push(`今日新增：${todayText}`);
  }
  let summary = isThreshold &&
    input.threshold
    ? `${thresholdBasis === "day" ? "当日累计" : "本次提取"}：${thresholdActual}（${input.threshold.side === "above" ? "高于上限" : "低于下限"} ${input.threshold.limitText}）`
    : `当前值 ${input.currentText}（上次 ${previous}${delta ? `，变化 ${delta}` : ""}）`;
  if (totalText || showToday) {
    const extras: string[] = [];
    if (totalText) extras.push(`累计总数：${totalText}`);
    if (showToday && todayText) extras.push(`今日新增：${todayText}`);
    if (extras.length) summary += `，${extras.join("，")}`;
  }
  return draftToContent({
    title:
      input.kind === "metric_threshold"
        ? `🚨 指标阈值告警：任务「${input.taskName}」· ${input.ruleName}`
        : `📊 指标变化：任务「${input.taskName}」· ${input.ruleName}`,
    tone: notifyEventTone(input.kind === "metric_threshold" ? "metric_threshold" : "metric_changed"),
    summary,
    rows,
    bullets,
  });
}

/* ---------------------------------------------------------------- 监控 */

export interface MonitorHitContentInput {
  monitorName: string;
  source: string;
  terms: string[];
  excerpt: string;
  link?: string | null;
  destination: string;
  delivery: {
    forwarded: boolean;
    via?: "forward" | "copy";
    status?: string;
    error?: string;
    limitReached?: boolean;
    deferred?: boolean;
  };
}

function monitorDeliveryText(input: MonitorHitContentInput): string {
  const delivery = input.delivery;
  if (delivery.forwarded) {
    return delivery.via === "copy" ? "来源禁止转发，已复制文本并附原消息链接" : "已转发";
  }
  const reason = delivery.error ? `（${clipLine(delivery.error, 120)}）` : "";
  if (delivery.limitReached) return "达到每日转发上限，未转发";
  if (delivery.deferred) return "时间预算不足，留待下一轮";
  if (delivery.status === "pending") return `等待重试${reason}`;
  if (delivery.status === "uncertain") return `状态不确定${reason}`;
  return `未转发${reason}`;
}

export function buildMonitorHitContent(input: MonitorHitContentInput): NotifyContent {
  const keywords = input.terms.join("、") || "—";
  const excerpt = clipLine(input.excerpt, 300) || "（无文本）";
  const delivery = monitorDeliveryText(input);
  const bullets = [
    `来源：${input.source}`,
    `关键词：${keywords}`,
    `内容：${excerpt}`,
  ];
  if (input.link) bullets.push(`原消息：${input.link}`);
  bullets.push(`去向：${input.destination}`);
  bullets.push(`转发结果：${delivery}`);
  return draftToContent({
    title: `🔔 监控命中：${input.monitorName}`,
    tone: notifyEventTone("monitor_hit"),
    summary: `命中「${keywords}」→ ${input.destination}`,
    rows: [
      { label: "来源", value: input.source },
      { label: "关键词", value: keywords },
      { label: "去向", value: input.destination },
      { label: "转发结果", value: delivery },
    ],
    bullets,
  });
}

export function buildMonitorAutoPauseContent(monitorName: string): NotifyContent {
  return draftToContent({
    title: `⏸️ 监控已自动暂停：${monitorName}`,
    tone: "warning",
    summary: "1 小时内命中超过 100 条，已自动暂停该监控",
    rows: [
      { label: "监控", value: monitorName },
      { label: "状态", value: "已自动暂停" },
    ],
    bullets: [
      "1 小时内命中超过 100 条，已自动暂停该监控。",
      "确认来源内容后可在任务页「监控」里重新启用（将重新建立基线）。",
    ],
  });
}
