/**
 * 日报：什么时候发、发什么（纯函数，便于单测）。
 *
 * 只统计「本地日」的数据，时区跟设置一致。
 */
import type { ExtractRule, LogEntry, MetricPoint, Task } from "../types";
import { localDayStart, localParts } from "../schedule/time";
import { finalizeNotifyContent, inlineCode, stripInlineCodeMarkup } from "./content";
import { notifyEventTone, type NotifyTone } from "./events";
import { formatMetricValue, roundMetric } from "../metrics";

export interface DigestMetricItem {
  taskId?: number | null;
  taskName: string;
  ruleId?: string | null;
  ruleName: string;
  targetLabel?: string | null;
  /** sum=区间累计（累计求和规则）；缺省 total=取最新值 */
  aggregate?: "total" | "sum";
  /** 最新值 / 区间新增（已格式化，含单位） */
  value: string;
  /** sum 规则：全部保留点累计总数（含单位） */
  total?: string | null;
  /** sum 规则：当前本地日新增（含单位） */
  today?: string | null;
  /** sum 规则：今日新增紧凑写法（带正负号、不带单位，如 +15 / -5 / +0） */
  todayDelta?: string | null;
  /** 上周最新值（周报对比用，能算就算） */
  previous?: string | null;
  /** 变化（周报对比用） */
  change?: string | null;
}

export interface DigestMetricsSummary {
  /** 区间内提取条数 */
  count: number;
  /** 指标告警触发次数（日报用） */
  alerts?: number;
  items: DigestMetricItem[];
}

export interface DigestMetricPointsInput {
  current: MetricPoint[];
  previous?: MetricPoint[];
  tasks: Task[];
  includePrevious?: boolean;
  /** 多目标时给目标标签；不传则只按任务/规则展示 */
  targetLabel?: (task: Task, targetKey: string) => string | null;
}

export interface DigestMetricGroup {
  latest: MetricPoint;
  sum: number;
  numericCount: number;
  /** sum 规则：全部保留点累计总数 */
  lifetimeSum?: number;
  /** sum 规则：当前本地日新增 */
  todaySum?: number;
}

export interface DigestMetricGroupsInput {
  current: DigestMetricGroup[];
  previous?: DigestMetricGroup[];
  tasks: Task[];
  includePrevious?: boolean;
  /** 多目标时给目标标签；不传则只按任务/规则展示 */
  targetLabel?: (task: Task, targetKey: string) => string | null;
}

/** 把区间内原始点按「任务 + 目标 + 规则」聚合成最新值 + 数值总和（供纯函数测试与内存调用） */
export function groupDigestMetricPoints(points: MetricPoint[]): DigestMetricGroup[] {
  const groups = new Map<string, DigestMetricGroup>();
  for (const point of points) {
    const key = `${point.taskId}:${point.targetKey}:${point.ruleId}`;
    const existing = groups.get(key);
    if (!existing) {
      groups.set(key, {
        latest: point,
        sum: point.valueNum ?? 0,
        numericCount: point.valueNum !== null ? 1 : 0,
      });
    } else {
      existing.latest = point;
      if (point.valueNum !== null) {
        existing.sum += point.valueNum;
        existing.numericCount += 1;
      }
    }
  }
  return [...groups.values()];
}

/**
 * 指标点 → 摘要条目（纯函数）：
 * - total 规则取区间内最新值；sum 规则对区间内数值点求和
 * - 周报对比按「任务 + 目标 + 规则」各自取值，互不串值
 * - 同一任务同一规则多个目标仍各占一条，但周报规则数按 taskId + ruleId 去重
 */
export function buildDigestMetricItems(input: DigestMetricPointsInput): DigestMetricItem[] {
  return buildDigestMetricItemsFromGroups({
    ...input,
    current: groupDigestMetricPoints(input.current),
    previous: groupDigestMetricPoints(input.previous ?? []),
  });
}

/** 直接使用 Store 的 SQL 聚合分组（不受 raw 点列表 limit 限制） */
export function buildDigestMetricItemsFromGroups(input: DigestMetricGroupsInput): DigestMetricItem[] {
  const taskMap = new Map(input.tasks.map((task) => [task.id, task]));
  const keyOf = (group: DigestMetricGroup) =>
    `${group.latest.taskId}:${group.latest.targetKey}:${group.latest.ruleId}`;
  const groupMap = (groups: DigestMetricGroup[]) => new Map(groups.map((group) => [keyOf(group), group]));
  const currentGroups = groupMap(input.current);
  const previousGroups = groupMap(input.previous ?? []);
  const formatValue = (point: MetricPoint, task: Task | undefined): string => {
    const rule = task?.extractRules?.find((item) => item.id === point.ruleId);
    if (rule) return formatMetricValue(rule, point);
    if (point.valueNum !== null) return String(roundMetric(point.valueNum));
    return point.valueText ?? "—";
  };
  const formatSum = (sum: number, rule: ExtractRule | undefined): string => {
    if (rule) return formatMetricValue(rule, { valueNum: roundMetric(sum), valueText: null });
    return String(roundMetric(sum));
  };
  const formatSignedNumber = (sum: number): string => {
    const rounded = roundMetric(sum);
    return rounded < 0 ? String(rounded) : `+${rounded === 0 ? 0 : rounded}`;
  };

  const entries = [...currentGroups.entries()].map(([key, group]) => {
    const latest = group.latest;
    const task = taskMap.get(latest.taskId);
    const rule = task?.extractRules?.find((item) => item.id === latest.ruleId);
    const isSum = rule?.kind === "number" && rule.aggregate === "sum";
    const unitSuffix = rule?.unit ? ` ${rule.unit}` : "";
    let previousText: string | null = null;
    let changeText: string | null = null;
    if (input.includePrevious) {
      const prev = previousGroups.get(key);
      if (prev) {
        if (isSum) {
          if (prev.numericCount > 0) {
            previousText = formatSum(prev.sum, rule);
            if (group.numericCount > 0) {
              const delta = roundMetric(group.sum - prev.sum);
              changeText = `${delta > 0 ? "+" : ""}${delta}${unitSuffix}`;
            }
          }
        } else {
          const prevTask = taskMap.get(prev.latest.taskId);
          previousText = formatValue(prev.latest, prevTask);
          if (latest.valueNum !== null && prev.latest.valueNum !== null) {
            const delta = roundMetric(latest.valueNum - prev.latest.valueNum);
            changeText = `${delta > 0 ? "+" : ""}${delta}${unitSuffix}`;
          }
        }
      }
    }
    const targetLabel =
      task && task.targets && task.targets.length > 1
        ? input.targetLabel?.(task, latest.targetKey) ?? null
        : null;
    const value =
      isSum && group.numericCount > 0 ? formatSum(group.sum, rule) : formatValue(latest, task);
    const total = isSum ? formatSum(group.lifetimeSum ?? group.sum, rule) : null;
    const todaySum = group.todaySum ?? group.sum;
    const today = isSum ? formatSum(todaySum, rule) : null;
    const todayDelta = isSum ? formatSignedNumber(todaySum) : null;
    return {
      at: latest.at,
      item: {
        taskId: latest.taskId,
        taskName: task?.name ?? `任务 #${latest.taskId}`,
        ruleId: latest.ruleId,
        ruleName: rule?.name ?? latest.ruleName,
        ...(targetLabel ? { targetLabel } : {}),
        ...(isSum ? { aggregate: "sum" as const, total, today, todayDelta } : {}),
        value,
        ...(previousText ? { previous: previousText } : {}),
        ...(changeText ? { change: changeText } : {}),
      } satisfies DigestMetricItem,
    };
  });
  return entries.sort((a, b) => b.at - a.at).map((entry) => entry.item);
}

/** 指标行前缀：任务名带 ID 避免重名，多目标才带目标标签 */
function metricPrefix(item: DigestMetricItem): string {
  const hasId = item.taskId !== undefined && item.taskId !== null;
  const task = hasId ? `${item.taskName}（#${item.taskId}）` : item.taskName;
  const target = item.targetLabel ? `（${item.targetLabel}）` : "";
  return `${task}${hasId ? "· " : " · "}${item.ruleName}${target}：`;
}

export interface DigestMonitorItem {
  name: string;
  hits: number;
  /** 上周命中数（周报对比用） */
  previousHits?: number;
}

export interface DigestMonitorSummary {
  hits: number;
  forwarded: number;
  /** 未转发 / 待核对数（日报用） */
  unforwarded?: number;
  previousHits?: number;
  previousForwarded?: number;
  top: DigestMonitorItem[];
}

export interface DigestStats {
  /** 当天执行次数（成功 / 失败） */
  ok: number;
  fail: number;
  /** 当天失败的任务名（去重、最多 5 个） */
  failedTasks: string[];
  /** 任务总数 / 启用数 */
  totalTasks: number;
  enabledTasks: number;
  /** 下一次执行时间（ms） */
  nextRunAt: number | null;
  /** 最近一次执行结果（给日报补一句上下文） */
  lastMessage?: string | null;
  /** 当天指标提取与告警摘要（无数据时省略整段） */
  metrics?: DigestMetricsSummary;
  /** 当天监控命中摘要（无数据时省略整段） */
  monitors?: DigestMonitorSummary;
}

/** 日报/周报的结构化内容：纯文本给 Telegram，卡片给钉钉/飞书 */
export interface DigestCardRow {
  label: string;
  value: string;
}

export interface DigestCard {
  title: string;
  /** 一行汇总（钉钉/企业微信这类只支持有限 markdown 的渠道用它，比两列堆叠好读） */
  summary?: string;
  /** 两列「指标 → 数值」，飞书卡片渲染成字段 */
  rows: DigestCardRow[];
  /** 需要逐条列出的内容（失败任务等） */
  bullets: string[];
  /** 长文本引用（机器人回复、失败原因等）：各渠道按自己的引用样式渲染 */
  quote?: string;
  /** 末尾的灰字备注 */
  footnotes: string[];
}

export interface DigestContent {
  title: string;
  text: string;
  card: DigestCard;
  tone: NotifyTone;
}

/**
 * 距离下一次该发日报还有多久（毫秒）；已经过了今天的时间点就算明天。
 * 返回值用绝对时间戳，便于直接塞进 DO alarm。
 */
export function nextDigestAt(hour: number, minute: number, now: number, timezone: number): number {
  const safeHour = Math.max(0, Math.min(23, Math.floor(hour)));
  const safeMinute = Math.max(0, Math.min(59, Math.floor(minute)));
  const dayMs = 86_400_000;
  const shift = timezone * 3_600_000;
  const dayStart = Math.floor((now + shift) / dayMs) * dayMs - shift;
  let at = dayStart + safeHour * 3_600_000 + safeMinute * 60_000;
  while (at <= now) at += dayMs;
  return at;
}

/** 今天这个点是否该发日报了（用 lastAt 保证一天只发一次） */
export function shouldSendDigest(options: {
  now: number;
  hour: number;
  minute: number;
  timezone: number;
  lastSentAt: number | null;
}): boolean {
  const { now, hour, minute, timezone, lastSentAt } = options;
  const today = localParts(now, timezone);
  const scheduled = nextDigestAt(hour, minute, now - 86_400_000, timezone);
  const scheduledParts = localParts(scheduled, timezone);
  // 今天的日报时间点已过？
  if (scheduledParts.day !== today.day) return false;
  if (now < scheduled) return false;
  if (!lastSentAt) return true;
  const last = localParts(lastSentAt, timezone);
  // 同一天发过就不再发
  return !(last.year === today.year && last.month === today.month && last.day === today.day);
}

/** 日报正文（纯函数，给定数据就能算出来） */
export function buildDigest(stats: DigestStats, options: { timezone: number; now: number }): DigestContent {
  const parts = localParts(options.now, options.timezone);
  const date = `${parts.month}/${parts.day}`;
  const total = stats.ok + stats.fail;
  const title = `📊 签到日报 ${date}`;
  const rows: DigestCardRow[] = [];
  const bullets: string[] = [];
  const footnotes: string[] = [];
  const lines: string[] = [];
  let summary = "今天没有任务执行记录。";

  if (!total) {
    lines.push("今天没有任务执行记录。");
  } else {
    const rate = Math.round((stats.ok / total) * 100);
    summary = `执行 ${total} 次：成功 ${stats.ok} · 失败 ${stats.fail}（成功率 ${rate}%）`;
    lines.push(summary);
    rows.push({ label: "执行次数", value: String(total) });
    rows.push({ label: "成功 / 失败", value: `${stats.ok} / ${stats.fail}` });
    rows.push({ label: "成功率", value: `${rate}%` });
  }

  if (stats.failedTasks.length) {
    const shown = stats.failedTasks.slice(0, 5);
    const line = `失败任务：${shown.join("、")}${stats.failedTasks.length > shown.length ? " 等" : ""}`;
    lines.push(line);
    bullets.push(line);
  }

  lines.push(`任务 ${stats.totalTasks} 个（启用 ${stats.enabledTasks}）`);
  footnotes.push(`任务 ${stats.totalTasks} 个（启用 ${stats.enabledTasks}）`);
  if (stats.nextRunAt) {
    const next = localParts(stats.nextRunAt, options.timezone);
    const text = `${next.month}/${next.day} ${String(next.hour).padStart(2, "0")}:${String(next.minute).padStart(2, "0")}`;
    lines.push(`下次执行：${text}`);
    footnotes.push(`下次执行 ${text}`);
  }
  if (stats.lastMessage) {
    lines.push(`最近一次：${stats.lastMessage.slice(0, 80)}`);
    footnotes.push(`最近一次：${stats.lastMessage.slice(0, 80)}`);
  }

  const metrics = stats.metrics;
  if (metrics && (metrics.count > 0 || (metrics.alerts ?? 0) > 0)) {
    const alerts = metrics.alerts ?? 0;
    const parts: string[] = [];
    if (metrics.count > 0) parts.push(`提取 ${metrics.count} 条`);
    if (alerts > 0) parts.push(`告警 ${alerts} 次`);
    const headline = `指标：${parts.join(" · ")}`;
    lines.push(headline);
    bullets.push(headline);
    if (metrics.count > 0) rows.push({ label: "指标提取", value: `${metrics.count} 条` });
    if (alerts > 0) rows.push({ label: "指标告警", value: `${alerts} 次` });
    const shown = metrics.items.slice(0, 5);
    for (const item of shown) {
      const line =
        item.aggregate === "sum"
          ? `${metricPrefix(item)} ${item.total ?? item.value} ${inlineCode(item.todayDelta ?? "+0")}`
          : `${metricPrefix(item)}${item.value}`;
      lines.push(stripInlineCodeMarkup(line));
      bullets.push(line);
    }
    if (metrics.items.length > shown.length) {
      const more = `其余 ${metrics.items.length - shown.length} 项指标未列出`;
      lines.push(more);
      footnotes.push(more);
    }
  }

  const monitors = stats.monitors;
  if (monitors && monitors.hits > 0) {
    const unforwarded = monitors.unforwarded ?? Math.max(0, monitors.hits - monitors.forwarded);
    const headline =
      `监控：命中 ${monitors.hits} 次 · 已转发 ${monitors.forwarded} 次 · 未转发/待核对 ${unforwarded} 次`;
    lines.push(headline);
    bullets.push(headline);
    rows.push({ label: "监控命中", value: `${monitors.hits} 次` });
    rows.push({ label: "已转发", value: `${monitors.forwarded} 次` });
    const top = monitors.top.slice(0, 2);
    if (top.length) {
      const line = `监控命中最多：${top.map((item) => `${item.name}（${item.hits} 次）`).join("、")}`;
      lines.push(line);
      bullets.push(line);
    }
  }

  return finalizeNotifyContent(
    {
      title,
      tone: notifyEventTone("daily_digest"),
      text: lines.join("\n"),
      card: { title, summary, rows, bullets, footnotes },
    },
    { now: options.now, timezone: options.timezone },
  );
}

/** 从当天日志里挑出失败的任务名（去重，保留最近的顺序；只算执行日志） */
export function failedTaskNames(logs: LogEntry[], limit = 8): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const log of logs) {
    if (log.ok) continue;
    if (log.source !== "auto" && log.source !== "manual") continue;
    const name = (log.taskName ?? "").trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
    if (names.length >= limit) break;
  }
  return names;
}

/** 统计任务级别的「启用/总数」，日报里用 */
export function countTasks(tasks: Task[]): { total: number; enabled: number } {
  return { total: tasks.length, enabled: tasks.filter((task) => task.enabled).length };
}

/* ---------------------------------------------------------------- 周报 */

export interface WeeklyStats {
  /** 本周执行次数（成功 / 失败） */
  ok: number;
  fail: number;
  /** 上周同样的数字，用来做对比 */
  prevOk: number;
  prevFail: number;
  /** 失败最多的任务：名字 + 次数（降序，最多 5 个） */
  topFailed: Array<{ name: string; count: number }>;
  totalTasks: number;
  enabledTasks: number;
  nextRunAt: number | null;
  /** 本周指标摘要（无数据时省略整段） */
  metrics?: DigestMetricsSummary;
  /** 本周监控摘要（无数据时省略整段） */
  monitors?: DigestMonitorSummary;
}

/** 本周的起点（本地周一 00:00）在真实时间轴上的毫秒值 */
export function weekStart(ms: number, timezone: number): number {
  const shift = timezone * 3_600_000;
  const dayMs = 86_400_000;
  const dayStart = Math.floor((ms + shift) / dayMs) * dayMs - shift;
  // getUTCDay：0=周日，挪成 0=周一
  const weekday = (new Date(dayStart + shift).getUTCDay() + 6) % 7;
  return dayStart - weekday * dayMs;
}

/** 下一次该发周报的时间戳 */
export function nextWeeklyAt(weekday: number, hour: number, minute: number, now: number, timezone: number): number {
  const target = Math.max(0, Math.min(6, Math.floor(weekday))); // 0=周一 … 6=周日
  const start = weekStart(now, timezone);
  let at = start + target * 86_400_000 + Math.max(0, Math.min(23, hour)) * 3_600_000 + Math.max(0, Math.min(59, minute)) * 60_000;
  while (at <= now) at += 7 * 86_400_000;
  return at;
}

/** 本周这个点是否该发周报（同一周只发一次） */
export function shouldSendWeeklyDigest(options: {
  now: number;
  weekday: number;
  hour: number;
  minute: number;
  timezone: number;
  lastSentAt: number | null;
}): boolean {
  const { now, weekday, hour, minute, timezone, lastSentAt } = options;
  const thisWeek = weekStart(now, timezone);
  // 本周的周报时间点
  const scheduled = thisWeek + Math.max(0, Math.min(6, Math.floor(weekday))) * 86_400_000
    + Math.max(0, Math.min(23, hour)) * 3_600_000
    + Math.max(0, Math.min(59, minute)) * 60_000;
  if (now < scheduled) return false;
  if (!lastSentAt) return true;
  return weekStart(lastSentAt, timezone) !== thisWeek;
}

/** 失败原因没变时不重复刷日志；但达到当天上限时必须记下最终放弃日志 */
export function shouldLogDigestFailure(options: {
  prev: number;
  lastLoggedReason: string | null;
  reason: string;
  maxAttemptsPerDay: number;
}): boolean {
  if (options.lastLoggedReason !== options.reason) return true;
  return options.prev === options.maxAttemptsPerDay;
}

/** 日报/周报失败日志文案（达到当天上限时明确不再自动重试） */
export function digestFailureMessage(options: {
  kind: "digest" | "weekly";
  prev: number;
  reason: string;
  maxAttemptsPerDay: number;
  retryMs: number;
}): string {
  const label = options.kind === "digest" ? "日报" : "周报";
  const retryHint =
    options.prev >= options.maxAttemptsPerDay
      ? "当天重试已达上限，不再自动重试"
      : `${Math.round(options.retryMs / 60_000)} 分钟后重试`;
  return `${label}发送失败（第 ${options.prev} 次，${retryHint}）：${options.reason}`;
}

/**
 * 日报 / 周报失败后的下一次重试唤醒时间。
 *
 * 必须与发送入口保持同一套资格判断：没有可用通道、当天已过发送时间点（例如用户把
 * digestHour / digestWeekday 改晚）、当天次数到上限或已经成功时都返回 null，
 * 否则 `scheduleNextAlarm` 会不断安排 `now + 5s` 的 alarm 空转。
 */
export function nextDigestRetryAt(options: {
  kind: "digest" | "weekly";
  now: number;
  timezone: number;
  digestHour: number;
  digestWeekday: number;
  weeklyHour: number;
  lastSentAt: number | null;
  lastAttemptAt: number | null;
  failDay: string | null;
  failCount: number;
  maxAttemptsPerDay: number;
  retryMs: number;
  hasChannel: boolean;
}): number | null {
  const {
    kind,
    now,
    timezone,
    lastSentAt,
    lastAttemptAt,
    failDay,
    failCount,
    maxAttemptsPerDay,
    retryMs,
    hasChannel,
  } = options;
  if (!lastAttemptAt) return null;
  if ((lastSentAt ?? 0) >= lastAttemptAt) return null; // 最近一次尝试已成功
  if (!hasChannel) return null;
  // 失败发生在今天才算待重试：跨天后旧记录作废（否则次日 failCount 归零会让 alarm 空转）
  if (failDay !== String(localDayStart(now, timezone))) return null;
  if (failCount >= maxAttemptsPerDay) return null;
  const due =
    kind === "digest"
      ? shouldSendDigest({
          now,
          hour: options.digestHour,
          minute: 0,
          timezone,
          lastSentAt,
        })
      : shouldSendWeeklyDigest({
          now,
          weekday: options.digestWeekday,
          hour: options.weeklyHour,
          minute: 0,
          timezone,
          lastSentAt,
        });
  if (!due) return null;
  const next = lastAttemptAt + retryMs;
  return next > now ? next : now + 1_000;
}

/** 周报正文：本周 vs 上周 + 失败最多的任务 */
export function buildWeeklyDigest(stats: WeeklyStats, options: { timezone: number; now: number }): DigestContent {
  const start = weekStart(options.now, options.timezone);
  const from = localParts(start, options.timezone);
  const to = localParts(options.now, options.timezone);
  const title = `📈 签到周报 ${from.month}/${from.day}–${to.month}/${to.day}`;

  const total = stats.ok + stats.fail;
  const prevTotal = stats.prevOk + stats.prevFail;
  const lines: string[] = [];
  const rows: DigestCardRow[] = [];
  const bullets: string[] = [];
  const footnotes: string[] = [];
  let summary = "本周没有任务执行记录。";

  if (!total && !prevTotal) {
    lines.push("本周没有任务执行记录。");
  } else {
    const rate = total ? Math.round((stats.ok / total) * 100) : 0;
    const prevRate = prevTotal ? Math.round((stats.prevOk / prevTotal) * 100) : null;
    summary = `本周执行 ${total} 次：成功 ${stats.ok} · 失败 ${stats.fail}（成功率 ${rate}%）`;
    lines.push(summary);
    rows.push({ label: "本周执行", value: `${total} 次` });
    rows.push({ label: "成功 / 失败", value: `${stats.ok} / ${stats.fail}` });
    rows.push({ label: "本周成功率", value: `${rate}%` });
    if (prevRate === null) {
      lines.push("上周没有执行记录，无法对比。");
    } else {
      const diff = rate - prevRate;
      const arrow = diff > 0 ? "↑" : diff < 0 ? "↓" : "→";
      lines.push(`上周 ${prevTotal} 次 · 成功率 ${prevRate}%（${arrow} ${Math.abs(diff)} 个百分点）`);
      rows.push({ label: "上周成功率", value: `${prevRate}%` });
      rows.push({ label: "变化", value: `${arrow} ${Math.abs(diff)} 个百分点` });
    }
  }

  if (stats.topFailed.length) {
    const list = stats.topFailed.slice(0, 5).map((item) => `${item.name}（${item.count} 次）`).join("、");
    lines.push(`失败最多的任务：${list}`);
    bullets.push(`失败最多：${list}`);
  }

  lines.push(`任务 ${stats.totalTasks} 个（启用 ${stats.enabledTasks}）`);
  footnotes.push(`任务 ${stats.totalTasks} 个（启用 ${stats.enabledTasks}）`);
  if (stats.nextRunAt) {
    const next = localParts(stats.nextRunAt, options.timezone);
    const text = `${next.month}/${next.day} ${String(next.hour).padStart(2, "0")}:${String(next.minute).padStart(2, "0")}`;
    lines.push(`下次执行：${text}`);
    footnotes.push(`下次执行 ${text}`);
  }

  const weeklyMetrics = stats.metrics;
  if (weeklyMetrics && weeklyMetrics.count > 0) {
    const ruleCount = new Set(
      weeklyMetrics.items.map((item) => `${item.taskId ?? ""}:${item.ruleId ?? item.ruleName}`),
    ).size;
    const headline = `指标：本周提取 ${weeklyMetrics.count} 条（涉及 ${ruleCount} 条规则）`;
    lines.push(headline);
    bullets.push(headline);
    rows.push({ label: "本周指标", value: `${weeklyMetrics.count} 条` });
    const shown = weeklyMetrics.items.slice(0, 5);
    for (const item of shown) {
      const weekDelta = item.value.startsWith("-") ? item.value : `+${item.value}`;
      let line =
        item.aggregate === "sum"
          ? `${metricPrefix(item)} ${item.total ?? item.value} 本周 ${weekDelta} 今日 ${inlineCode(item.todayDelta ?? "+0")}`
          : `${metricPrefix(item)}${item.value}`;
      if (item.previous) {
        line += `（上周 ${item.previous}${item.change ? `，${item.change}` : ""}）`;
      }
      lines.push(stripInlineCodeMarkup(line));
      bullets.push(line);
    }
    if (weeklyMetrics.items.length > shown.length) {
      const more = `其余 ${weeklyMetrics.items.length - shown.length} 项指标未列出`;
      lines.push(more);
      footnotes.push(more);
    }
  }

  const weeklyMonitors = stats.monitors;
  const prevHits = weeklyMonitors?.previousHits;
  const prevForwarded = weeklyMonitors?.previousForwarded;
  if (weeklyMonitors && (weeklyMonitors.hits > 0 || (prevHits ?? 0) > 0)) {
    let headline = `监控：本周命中 ${weeklyMonitors.hits} 次 · 已转发 ${weeklyMonitors.forwarded} 次`;
    if (prevHits !== undefined || prevForwarded !== undefined) {
      headline += `（上周命中 ${prevHits ?? 0} 次 · 转发 ${prevForwarded ?? 0} 次）`;
    }
    lines.push(headline);
    bullets.push(headline);
    rows.push({ label: "本周监控命中", value: `${weeklyMonitors.hits} 次` });
    rows.push({ label: "本周已转发", value: `${weeklyMonitors.forwarded} 次` });
    const top = weeklyMonitors.top.slice(0, 3);
    if (top.length) {
      const line =
        `监控命中最多：` +
        top
          .map((item) =>
            item.previousHits !== undefined
              ? `${item.name}（本周 ${item.hits} 次，上周 ${item.previousHits} 次）`
              : `${item.name}（${item.hits} 次）`,
          )
          .join("、");
      lines.push(line);
      bullets.push(line);
    }
  }

  return finalizeNotifyContent(
    {
      title,
      tone: notifyEventTone("weekly_digest"),
      text: lines.join("\n"),
      card: { title, summary, rows, bullets, footnotes },
    },
    { now: options.now, timezone: options.timezone },
  );
}

/** 从日志里统计「每个任务失败几次」，降序返回 */
export function topFailingTasks(
  logs: LogEntry[],
  limit = 5,
): Array<{ name: string; count: number }> {
  const counts = new Map<string, number>();
  for (const log of logs) {
    if (log.ok) continue;
    if (log.source !== "auto" && log.source !== "manual") continue;
    const name = (log.taskName ?? "").trim();
    if (!name) continue;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    .slice(0, limit);
}
