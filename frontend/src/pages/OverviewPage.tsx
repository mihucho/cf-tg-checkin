import type { CSSProperties } from "react";
import { motion } from "motion/react";
import {
  copyText,
  openTaskDetail,
  runAll,
  runTick,
} from "@/app/actions";
import {
  controlChatLabel,
  describeSchedule,
  formatClock,
  formatCountdown,
  formatDateTime,
  formatFullTime,
  formatRelative,
  peerKindLabel,
  serverNow,
  targetLabel,
  timezoneOffset,
  toMillis,
} from "@/app/format";
import { Icon } from "@/app/icons";
import { useAppState } from "@/app/store";
import type { AppEvents, LogEntry, MetricOverviewCard, Settings, Task } from "@/app/types";
import { LOG_SOURCE_LABEL, isExecutionLog } from "@/features/logs/helpers";
import { openMetricChartDialog } from "@/features/metrics/MetricChartDialog";
import { MetricSparkline } from "@/features/metrics/MetricSparkline";
import { formatMetricChange, formatMetricValue, metricChangeTone } from "@/features/metrics/format";
import { Banner } from "@/components/PagePrimitives";
import { Button } from "@/components/ui/button";

const EASE_OUT: [number, number, number, number] = [0.16, 1, 0.3, 1];
const REVEAL = {
  initial: { opacity: 0, y: 26 },
  whileInView: { opacity: 1, y: 0 },
  viewport: { once: true, amount: 0.12 },
  transition: { duration: 0.55, ease: EASE_OUT },
};

function formatBytesText(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  return mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function formatDuration(durationMs: number | null | undefined): string | null {
  if (typeof durationMs !== "number" || durationMs <= 0) return null;
  return durationMs >= 1000 ? `${(durationMs / 1000).toFixed(1)}s` : `${durationMs}ms`;
}

/** 快速开始清单是否已全部完成（完成后面板不再展示，布局也不能给它留空列） */
function quickStartDone(
  account: { signedIn?: boolean },
  tasks: Task[],
  logs: LogEntry[],
): boolean {
  return Boolean(account.signedIn) && tasks.length > 0 && logs.some((log) => log.ok && isExecutionLog(log));
}

function QuickStartCard({ settings }: { settings: Settings }) {
  const data = useAppState((state) => state.data);
  const account = data?.account || {};
  const tasks = data?.tasks || [];
  const logs = data?.logs || [];
  const hasRun = logs.some((log) => log.ok && isExecutionLog(log));
  const example = `${settings.triggerPrefix || "tg"} 9.30 签到`;

  const steps = [
    {
      done: Boolean(account.signedIn),
      title: "登录 Telegram 账号",
      desc: "填应用 ID / 密钥和手机号，收验证码即可",
      action: { label: "去登录", href: "#/account", icon: "login" as const },
    },
    {
      done: tasks.length > 0,
      title: "创建第一个任务",
      desc: "在收藏夹发一条指令，或用「新建任务」表单",
      action: { label: "去任务页", href: "#/tasks", icon: "list" as const },
    },
    {
      done: hasRun,
      title: "执行一次试试",
      desc: `例如在收藏夹发「${example}」`,
      action: { label: "复制示例", copy: example },
    },
  ];

  const doneCount = steps.filter((step) => step.done).length;
  if (quickStartDone(account, tasks, logs)) return null;

  return (
    <section className="card">
      <header className="card-head">
        <div>
          <h2 className="card-title">快速开始</h2>
          <p className="card-desc">{`${doneCount} / ${steps.length} 步完成，全部完成后自动收起。`}</p>
        </div>
      </header>
      <div className="card-body">
        <ol className="ov-qs">
          {steps.map((step, index) => (
            <li key={step.title} className={`ov-qs-step${step.done ? " is-done" : ""}`}>
              <span className="ov-qs-index">
                {step.done ? <Icon name="check" size={12} strokeWidth={2.2} /> : String(index + 1)}
              </span>
              <span className="ov-qs-body">
                <span className="ov-qs-title">{step.title}</span>
                <span className="ov-qs-desc">{step.desc}</span>
              </span>
              {"href" in step.action ? (
                <Button asChild size="sm" variant="subtle">
                  <a href={step.action.href}>
                    <Icon name={step.action.icon ?? "copy"} size={14} />
                    <span>{step.action.label}</span>
                  </a>
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="subtle"
                  type="button"
                  onClick={() => void copyText(step.action.copy, "已复制，去收藏夹粘贴发送即可")}
                >
                  <Icon name="copy" size={14} />
                  <span>{step.action.label}</span>
                </Button>
              )}
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}

function TrendChart({ trend }: { trend: Array<{ date: string; ok: number; fail: number }> }) {
  if (!trend.length) {
    return <div className="ov-chart-empty">还没有执行记录，运行后显示近 7 天趋势。</div>;
  }
  const peak = Math.max(1, ...trend.map((point) => point.ok + point.fail));
  const maxVal = Math.max(3, Math.ceil((peak * 1.2) / 3) * 3);
  const tickTop = maxVal;
  const tickMid = (maxVal * 2) / 3;
  const tickLow = maxVal / 3;
  const totals = trend.map((point) => point.ok + point.fail);
  const avg = totals.reduce((sum, value) => sum + value, 0) / trend.length;
  const avgBottom = `${((avg / maxVal) * 100).toFixed(1)}%`;
  const columns = trend.length;

  return (
    <div
      className="ov-chart"
      role="img"
      aria-label={`近 ${columns} 天执行趋势：成功 ${trend.reduce((sum, p) => sum + p.ok, 0)} 次，失败 ${trend.reduce((sum, p) => sum + p.fail, 0)} 次`}
    >
      <div className="ov-chart-y" aria-hidden="true">
        <span>{tickTop}</span>
        <span>{tickMid}</span>
        <span>{tickLow}</span>
        <span>0</span>
      </div>
      <div className="ov-chart-plot">
        <div className="ov-chart-lines" aria-hidden="true">
          <i />
          <i />
          <i />
          <i />
        </div>
        {avg > 0 ? (
          <div className="ov-chart-avg" style={{ bottom: avgBottom }}>
            <span>{`平均 ${avg.toFixed(1)}`}</span>
          </div>
        ) : null}
        <div className="ov-chart-cols" style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}>
          {trend.map((point, index) => {
            const total = point.ok + point.fail;
            const isToday = index === trend.length - 1;
            const okPct = (point.ok / maxVal) * 100;
            const failPct = (point.fail / maxVal) * 100;
            const hPct = (total / maxVal) * 100;
            const label = point.date.replace("-", "/");
            return (
              <div
                key={point.date}
                className={`ov-ccol${isToday ? " is-today" : ""}`}
                style={{ "--i": index, "--h": hPct.toFixed(1) } as CSSProperties}
              >
                <div className="ov-col-hit">
                  <div className="ov-stack">
                    {point.fail > 0 ? <span className="ov-seg fail" style={{ height: `${failPct}%` }} /> : null}
                    {point.ok > 0 ? <span className="ov-seg ok" style={{ height: `${okPct}%` }} /> : null}
                  </div>
                </div>
                <div className="ov-tip">
                  <b>{label}</b>
                  <span>
                    <i className="ok" />
                    {`成功 ${point.ok}`}
                  </span>
                  <span>
                    <i className="fail" />
                    {`失败 ${point.fail}`}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      </div>
      <div
        className="ov-chart-x"
        aria-hidden="true"
        style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
      >
        {trend.map((point, index) => (
          <span key={point.date} className={index === trend.length - 1 ? "is-today" : undefined}>
            {index === trend.length - 1 ? "今天" : point.date.replace("-", "/")}
          </span>
        ))}
      </div>
    </div>
  );
}

function ActivityRow({ log, now, timezone }: { log: LogEntry; now: number; timezone: number }) {
  const at = toMillis(log.at);
  const dotClass = log.ok ? "ok" : log.level === "warn" ? "warn" : "fail";
  const sourceLabel = log.source ? LOG_SOURCE_LABEL[log.source] || null : null;
  const duration = formatDuration(log.durationMs);
  const meta = [log.taskName || "系统", sourceLabel, duration].filter(Boolean).join(" · ");
  return (
    <a className="ov-act-row" href="#/logs">
      <span className={`dot ${dotClass}`} />
      <span>
        <span className="ov-act-msg">{log.message || "（无消息）"}</span>
        <span className="ov-act-meta">{meta}</span>
      </span>
      <span className="ov-act-time num" title={formatFullTime(at, timezone)} data-relative={at ? String(at) : ""}>
        {at ? formatRelative(at, now) : "—"}
      </span>
    </a>
  );
}

export function OverviewPage({ now }: { now: number }) {
  const data = useAppState((state) => state.data) || {};
  const account = data.account || {};
  const settings = data.settings || {};
  const stats = data.stats || {};
  const runtime = data.runtime || {};
  const events: AppEvents | null = data.events || null;
  const tasks: Task[] = Array.isArray(data.tasks) ? data.tasks : [];
  const allLogs = Array.isArray(data.logs) ? data.logs : [];
  const logs = allLogs.slice(0, 4);
  const showQuickStart = !quickStartDone(account, tasks, allLogs);
  const activitySplit = logs.length > 0 && showQuickStart;
  const metricCards: MetricOverviewCard[] = Array.isArray(data.metrics?.cards) ? data.metrics.cards : [];
  const timezone = timezoneOffset(settings);

  const nextRunAt = toMillis(stats.nextRunAt) || null;
  const lastRunAt = toMillis(stats.lastRunAt);
  const enabledTasks = Number(stats.enabledTasks) || 0;
  const totalTasks = Number(stats.totalTasks) || 0;
  const groupCount = new Set(tasks.map((task) => (task.group || "").trim()).filter(Boolean)).size;
  const failStreakTasks = tasks.filter((task) => Number(task.failStreak) > 0).length;

  const upcoming = tasks
    .filter((task) => task.enabled && toMillis(task.nextRunAt))
    .sort((a, b) => toMillis(a.nextRunAt) - toMillis(b.nextRunAt))
    .slice(0, 3);
  const nextTask = upcoming[0] || null;

  const runs = events?.runs || { ok: 0, fail: 0 };
  const runTotal = Number(runs.ok || 0) + Number(runs.fail || 0);
  const successRate = runTotal ? Math.round((Number(runs.ok || 0) / runTotal) * 100) : null;
  const trend = Array.isArray(events?.trend) ? events.trend.slice(-7) : [];

  const storage = runtime.storage || null;
  const pollSeconds = Number(settings.pollSeconds) || 60;
  const lastPollAt = toMillis(runtime.lastPollAt);
  const lastEvent = runtime.lastTriggerEvent;
  const pollStale =
    lastPollAt > 0 && now - lastPollAt > Math.max(180_000, pollSeconds * 3000);
  const controlChat = controlChatLabel(settings);
  const example = `${settings.triggerPrefix || "tg"} 9.30 签到`;

  const accountSub = account.signedIn
    ? `上次通信 ${account.lastConnectedAt ? formatRelative(account.lastConnectedAt, now) : "还没连过"} · 空闲是正常状态，需要时才建立连接`
    : "登录后才会执行 Telegram 操作";
  const pollSub = `来源 ${controlChat} · 每 ${pollSeconds} 秒检查一次${
    runtime.nextPollAt ? `（下次 ${formatClock(runtime.nextPollAt, timezone)}）` : ""
  }`;
  const eventSub = lastEvent
    ? `最近事件：${lastEvent.ok ? "" : "⚠️ "}${lastEvent.message}（${formatRelative(lastEvent.at, now)}）`
    : lastPollAt
      ? `上次检查 ${formatRelative(lastPollAt, now)} · 还没处理过消息指令`
      : "登录 Telegram 后开始自动检查";

  return (
    <>
      {account.lastError ? <Banner kind="warn">{account.lastError}</Banner> : null}

      <section className="ov-hero">
        <div className="ov-hero-copy">
          <span className="ov-badge">
            <span className={`dot ${account.signedIn ? "lime" : "fail"}`} />
            {account.signedIn ? "Telegram 已登录 · 调度中" : "Telegram 未登录"}
          </span>
          <h1 className="ov-title">
            <span className="muted">{nextRunAt ? "下一次签到，还有" : "一切就绪，等待第一次排期"}</span>
            {nextRunAt ? (
              <span className="ov-count num" data-countdown={String(nextRunAt)}>
                {formatCountdown(nextRunAt - now)}
              </span>
            ) : null}
          </h1>
          <div className="ov-task">
            <span>{nextTask ? nextTask.name || `任务 #${nextTask.id}` : tasks.length ? "暂无启用中的任务" : "还没有任务"}</span>
            {nextTask?.target?.peerKind ? (
              <span className="tag tag-ink">{peerKindLabel(nextTask.target.peerKind)}</span>
            ) : null}
            {nextTask ? <span className="tag tag-ink">{describeSchedule(nextTask.schedule)}</span> : null}
          </div>
          <p className="ov-sub">
            {nextTask
              ? [targetLabel(nextTask.target), nextRunAt ? formatFullTime(nextRunAt, timezone) : null]
                  .filter(Boolean)
                  .join(" · ")
              : "新建任务并启用后，这里会显示最近一次执行时间。"}
            {lastRunAt
              ? ` · 上次执行 ${formatRelative(lastRunAt, now)}`
              : ""}
          </p>
          <div className="ov-cta">
            <Button
              variant="ghost"
              className="btn-lime"
              type="button"
              onClick={(event) => {
                const button = event.currentTarget;
                void runAll(button);
              }}
            >
              <Icon name="bolt" size={15} />
              <span>执行全部</span>
            </Button>
            <Button
              variant="ghost"
              className="btn-hero-ghost"
              type="button"
              onClick={(event) => {
                const button = event.currentTarget;
                void runTick(button);
              }}
            >
              <Icon name="refresh" size={15} />
              <span>立即检查</span>
            </Button>
            <a className="ov-more" href="#/tasks">
              <span>查看全部任务</span>
              <Icon name="arrowRight" size={14} />
            </a>
          </div>
        </div>

        <div className="ov-side">
          <div className="ov-orbit" aria-hidden="true">
            <div className="ov-orbit-ring" />
            <div className="ov-orbit-dot" />
            <div className="ov-orbit-core">
              <span className="ov-orbit-label">启用任务</span>
              <span className="ov-orbit-value num">{`${enabledTasks} / ${totalTasks}`}</span>
              <span className="ov-orbit-sub">
                {nextRunAt ? `下次 ${formatDateTime(nextRunAt, timezone)}` : "暂未排期"}
              </span>
            </div>
          </div>
          <div className="ov-chips">
            <span className="ov-chip">
              <span className={`dot ${account.signedIn ? "ok" : "fail"}`} />
              {account.signedIn ? "Telegram 已登录" : "Telegram 未登录"}
            </span>
            <span className="ov-chip">
              <span className={`dot ${settings.triggerEnabled ? "ok" : "idle"}`} />
              {settings.triggerEnabled ? "消息指令 运行中" : "消息指令 已关闭"}
            </span>
            <span className="ov-chip">
              <span className={`dot ${failStreakTasks ? "fail" : "ok"}`} />
              {`连续失败 ${failStreakTasks} 个`}
            </span>
          </div>
        </div>
      </section>

      <div className="ov-stats">
        <a className="ov-stat" href="#/tasks">
          <span className="ov-stat-label">任务</span>
          <span className="ov-stat-value num">
            {enabledTasks}
            <small>{` / ${totalTasks}`}</small>
          </span>
          <span className="ov-stat-hint">
            {totalTasks
              ? `${totalTasks - enabledTasks} 个停用${groupCount ? ` · ${groupCount} 个分组` : ""}`
              : "还没有任务"}
          </span>
        </a>
        <div className="ov-stat">
          <span className="ov-stat-label">执行成功率</span>
          <span className="ov-stat-value num">{successRate === null ? "—" : `${successRate}%`}</span>
          <span className="ov-stat-hint">{`成功 ${Number(runs.ok || 0)} · 失败 ${Number(runs.fail || 0)}`}</span>
        </div>
        <a className="ov-stat" href="#/settings">
          <span className="ov-stat-label">消息指令</span>
          <span className="ov-stat-value num">{settings.triggerEnabled ? "运行中" : "已关闭"}</span>
          <span className="ov-stat-hint">{`${controlChat} · 每 ${pollSeconds} 秒检查一次`}</span>
        </a>
        <a className="ov-stat" href="#/settings">
          <span className="ov-stat-label">存储占用</span>
          <span className="ov-stat-value num">{storage ? `${storage.percent}%` : "—"}</span>
          <span className="ov-stat-hint">
            {storage
              ? `${formatBytesText(storage.bytes)} · 上限约 ${Math.round(storage.limitBytes / 1024 ** 3)} GB`
              : "运行后自动统计"}
          </span>
        </a>
      </div>

      <motion.section className="ov-section" {...REVEAL}>
        <div className="ov-section-head">
          <div>
            <span className="eyebrow">健康度</span>
            <h2 className="ov-section-title">运行状态</h2>
          </div>
        </div>
        <div className="ov-status-cards">
          <a className="card ov-status-card" href="#/account">
            <div className="ov-status-top">
              <span className={`ov-status-icon${account.signedIn ? " is-ok" : ""}`}>
                <Icon name="target" size={18} />
              </span>
              <span className="ov-status-state">
                <span className={`dot ${account.signedIn ? "ok" : "fail"}`} />
                {account.signedIn ? "已登录" : "未登录"}
              </span>
            </div>
            <div>
              <h3 className="ov-status-title">Telegram 连接</h3>
              <p className="ov-status-desc">{accountSub}</p>
            </div>
          </a>
          <a className="card ov-status-card" href="#/settings">
            <div className="ov-status-top">
              <span className={`ov-status-icon${settings.triggerEnabled ? " is-accent" : ""}`}>
                <Icon name="terminal" size={18} />
              </span>
              <span className="ov-status-state">
                <span className={`dot ${settings.triggerEnabled ? "ok" : "idle"}`} />
                {settings.triggerEnabled ? "运行中" : "已关闭"}
              </span>
            </div>
            <div>
              <h3 className="ov-status-title">消息指令</h3>
              <p className="ov-status-desc">{pollSub}</p>
            </div>
          </a>
          <div className="card ov-status-card">
            <div className="ov-status-top">
              <span className={`ov-status-icon${pollStale ? "" : " is-ok"}`}>
                <Icon name="refresh" size={18} />
              </span>
              <span className="ov-status-state">{pollStale ? "已超时" : "正常"}</span>
            </div>
            <div>
              <h3 className="ov-status-title">最近一次检查</h3>
              <p className="ov-status-desc">{eventSub}</p>
            </div>
          </div>
        </div>
      </motion.section>

      {metricCards.length ? (
        <motion.section className="ov-section" {...REVEAL}>
          <div className="ov-section-head">
            <div>
              <span className="eyebrow">数据提取</span>
              <h2 className="ov-section-title">指标看板</h2>
              <p className="ov-section-desc">点开卡片看 30 / 90 天走势。</p>
            </div>
          </div>
          <div className="metric-grid">
            {metricCards.map((card) => {
              const label = `${card.aggregate === "sum" ? "累计求和 " : ""}${card.ruleName || "指标"} · ${card.taskName || `任务 #${card.taskId}`}`;
              return (
                <Button
                  key={`${card.taskId}-${card.targetKey}-${card.ruleId}`}
                  variant="bare"
                  type="button"
                  className="card ov-status-card metric-card"
                  aria-label={`查看指标详情：${label}`}
                  onClick={() => openMetricChartDialog(card)}
                >
                  <span className="upcoming-main">
                    <span className="upcoming-name">
                      {card.ruleName || "指标"}
                      {card.aggregate === "sum" ? (
                        <span className="tk-metric-aggregate" title="累计求和">
                          累计
                        </span>
                      ) : null}
                    </span>
                    <span className="upcoming-meta">
                      {[card.taskName || `任务 #${card.taskId}`, card.targetLabel].filter(Boolean).join(" · ")}
                    </span>
                  </span>
                  <span className="ov-stat-value num">{formatMetricValue(card, card.latest)}</span>
                  <span
                    className={`status ${
                      metricChangeTone(card.dayChange) === "up"
                        ? "is-ok"
                        : metricChangeTone(card.dayChange) === "down"
                          ? "is-fail"
                          : "is-idle"
                    }`}
                  >
                    {formatMetricChange(card.dayChange, card.unit)}
                  </span>
                  <MetricSparkline points={card.series || []} />
                </Button>
              );
            })}
          </div>
        </motion.section>
      ) : null}

      <motion.section className="ov-section" {...REVEAL}>
        <div className="ov-split">
          <div className="card ov-trend">
            <div className="ov-trend-top">
              <div>
                <h2 className="card-title">近 7 天执行</h2>
                <div className="ov-trend-main">
                  <span className="ov-trend-big num">{successRate === null ? "—" : `${successRate}%`}</span>
                  <span className="ov-trend-cap">{`成功率 · 成功 ${Number(runs.ok || 0)} · 失败 ${Number(runs.fail || 0)}`}</span>
                </div>
              </div>
              <div className="ov-legend">
                <span>
                  <i className="lg-ok" />
                  成功
                </span>
                <span>
                  <i className="lg-fail" />
                  失败
                </span>
              </div>
            </div>
            <TrendChart trend={trend} />
          </div>

          <section className="card ov-up-card">
            <header className="card-head">
              <div>
                <h2 className="card-title">接下来</h2>
                
              </div>
              <a className="link" href="#/tasks">
                <span>全部任务</span>
                <Icon name="arrowRight" size={14} />
              </a>
            </header>
            {upcoming.length ? (
              <div className="ov-up-list">
                {upcoming.map((task) => {
                  const at = toMillis(task.nextRunAt);
                  return (
                    <Button
                      key={task.id}
                      variant="bare"
                      type="button"
                      className="ov-up-row"
                      onClick={() => openTaskDetail(task)}
                    >
                      <span className="ov-up-time num">{formatDateTime(at, timezone)}</span>
                      <span>
                        <span className="ov-up-name">{task.name || `任务 #${task.id}`}</span>
                        <span className="ov-up-meta">
                          {`${targetLabel(task.target)} · ${describeSchedule(task.schedule)}`}
                        </span>
                      </span>
                      <span className={`ov-up-count num${at <= now ? " is-past" : ""}`} data-countdown={String(at)}>
                        {formatCountdown(at - now)}
                      </span>
                      <Icon name="chevron" size={14} className="ov-up-arrow" />
                    </Button>
                  );
                })}
              </div>
            ) : (
              <div className="card-body">
                <p className="ov-stat-hint">启用任务后会自动排期。</p>
              </div>
            )}
          </section>
        </div>
      </motion.section>

      <motion.section className="ov-section" {...REVEAL}>
        <div className={activitySplit ? "ov-split" : undefined}>
          <section className="card ov-act-card">
            <header className="card-head">
              <div>
                <h2 className="card-title">最近活动</h2>
                
              </div>
              <a className="link" href="#/logs">
                <span>查看全部</span>
                <Icon name="arrowRight" size={14} />
              </a>
            </header>
            {logs.length ? (
              <div style={{ padding: "8px 0 6px" }}>
                {logs.map((log) => (
                  <ActivityRow key={log.id} log={log} now={now} timezone={timezone} />
                ))}
              </div>
            ) : (
              <div className="card-body">
                <p className="ov-stat-hint">还没有执行记录，手动运行一次或在收藏夹发条指令试试。</p>
              </div>
            )}
          </section>

          {showQuickStart ? (
            <div className="ov-notes">
              <QuickStartCard settings={settings} />
            </div>
          ) : null}
        </div>
      </motion.section>

      <motion.section className="ov-section" {...REVEAL}>
        <div className="ov-prompt">
          <div>
            <span className="eyebrow">消息指令</span>
            <h2 className="ov-prompt-title">在收藏夹发一条消息，就能建任务</h2>
            <p className="ov-prompt-line">
              例如 <code>{example}</code>，支持点击按钮、随机文本、成功关键词等写法。
            </p>
          </div>
          <div className="ov-prompt-actions">
            <Button
              variant="ghost"
              className="btn-lime btn-sm"
              type="button"
              onClick={() => void copyText(example, "已复制，去收藏夹粘贴发送即可")}
            >
              <Icon name="copy" size={14} />
              <span>复制示例</span>
            </Button>
            <Button variant="ghost" className="btn-hero-ghost btn-sm" asChild>
              <a href="#/settings">
                <Icon name="terminal" size={14} />
                <span>看看怎么写指令</span>
              </a>
            </Button>
          </div>
        </div>
      </motion.section>
    </>
  );
}
