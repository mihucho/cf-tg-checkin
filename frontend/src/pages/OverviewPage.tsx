import type { ReactNode } from "react";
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
  serverNow,
  targetLabel,
  timezoneOffset,
  toMillis,
} from "@/app/format";
import { Icon, type IconName } from "@/app/icons";
import { useAppState } from "@/app/store";
import type { Settings, Task } from "@/app/types";
import { LogItem } from "@/features/logs/LogItem";
import { isExecutionLog } from "@/features/logs/helpers";
import { Banner, EmptyState, PageHead, SectionCard } from "@/components/PagePrimitives";
import { Button } from "@/components/ui/button";

function StatusRow({
  href,
  iconName,
  tone = "",
  title,
  detail,
  sub,
  value,
}: {
  href: string;
  iconName: IconName;
  tone?: string;
  title: string;
  detail?: ReactNode;
  sub?: ReactNode;
  value: ReactNode;
}) {
  return (
    <a className="status-row" href={href}>
      <span className={`status-row-icon${tone ? ` is-${tone}` : ""}`}>
        <Icon name={iconName} size={16} />
      </span>
      <span className="status-row-main">
        <span className="status-row-title">{title}</span>
        {detail ? <span className="status-row-detail">{detail}</span> : null}
        {sub ? <span className="status-row-sub">{sub}</span> : null}
      </span>
      <span className="status-row-trail">{value}</span>
      <Icon name="chevron" size={14} className="row-chevron" />
    </a>
  );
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
      action: { label: "去登录", href: "#/account" },
    },
    {
      done: tasks.length > 0,
      title: "创建第一个任务",
      desc: "在收藏夹发一条指令，或用「新建任务」表单",
      action: { label: "去任务页", href: "#/tasks" },
    },
    {
      done: hasRun,
      title: "执行一次试试",
      desc: `例如在收藏夹发「${example}」`,
      action: { label: "复制示例", copy: example },
    },
  ];

  const doneCount = steps.filter((step) => step.done).length;
  if (doneCount === steps.length) return null;

  return (
    <SectionCard
      title="快速开始"
      description={`${doneCount} / ${steps.length} 步完成，全部完成后这条会自动收起。`}
    >
      <ol className="quickstart">
        {steps.map((step, index) => (
          <li key={step.title} className={`quickstart-step${step.done ? " is-done" : ""}`}>
            <span className="quickstart-index">
              {step.done ? <Icon name="check" size={12} /> : String(index + 1)}
            </span>
            <div className="quickstart-body">
              <div className="quickstart-title">{step.title}</div>
              <div className="quickstart-desc">{step.desc}</div>
            </div>
            {"href" in step.action ? (
              <Button asChild size="sm">
                <a href={step.action.href}>{step.action.label}</a>
              </Button>
            ) : (
              <Button
                size="sm"
                type="button"
                onClick={() => void copyText(step.action.copy, "已复制，去收藏夹粘贴发送即可")}
              >
                {step.action.label}
              </Button>
            )}
          </li>
        ))}
      </ol>
    </SectionCard>
  );
}

export function OverviewPage({ now }: { now: number }) {
  const data = useAppState((state) => state.data) || {};
  const account = data.account || {};
  const settings = data.settings || {};
  const stats = data.stats || {};
  const tasks: Task[] = Array.isArray(data.tasks) ? data.tasks : [];
  const logs = Array.isArray(data.logs) ? data.logs.slice(0, 5) : [];
  const runtime = data.runtime || {};
  const timezone = timezoneOffset(settings);
  const nextRunAt = toMillis(stats.nextRunAt) || null;
  const lastRunAt = toMillis(stats.lastRunAt);
  const nextRunHint = nextRunAt ? formatDateTime(nextRunAt, timezone) : "新建任务后自动排期";
  const enabledTasks = Number(stats.enabledTasks) || 0;
  const totalTasks = Number(stats.totalTasks) || 0;

  const lastPollText =
    runtime && runtime.lastPollAt
      ? `上次检查 ${formatRelative(runtime.lastPollAt, now)}` +
        (now - Number(runtime.lastPollAt) > Math.max(180_000, (Number(settings.pollSeconds) || 60) * 3000)
          ? " ⚠️ 已超时"
          : "")
      : "登录 Telegram 后开始自动检查";
  const lastEventText =
    runtime && runtime.lastTriggerEvent
      ? `最近事件：${runtime.lastTriggerEvent.ok ? "" : "⚠️ "}${runtime.lastTriggerEvent.message}（${formatRelative(
          runtime.lastTriggerEvent.at,
          now,
        )}）`
      : "最近事件：还没处理过消息指令";

  const upcoming = tasks
    .filter((task) => task.enabled && toMillis(task.nextRunAt))
    .sort((a, b) => toMillis(a.nextRunAt) - toMillis(b.nextRunAt))
    .slice(0, 3);

  return (
    <>
      <PageHead
        title="概览"
        description="任务、调度与 Telegram 连接的一览。"
        actions={[
          <Button
            key="run-all"
            variant="ghost"
            type="button"
            onClick={(event) => {
              const button = event.currentTarget;
              void runAll(button);
            }}
          >
            <Icon name="bolt" size={15} />
            <span>执行全部</span>
          </Button>,
          <Button
            key="run-tick"
            variant="ghost"
            type="button"
            onClick={(event) => {
              const button = event.currentTarget;
              void runTick(button);
            }}
          >
            <Icon name="refresh" size={15} />
            <span>立即检查</span>
          </Button>,
        ]}
      />

      {account.lastError ? <Banner kind="warn">{account.lastError}</Banner> : null}

      <section className="card status-card">
        <div className="status-list">
          <StatusRow
            href="#/account"
            iconName="target"
            tone={account.signedIn ? "ok" : "fail"}
            title="Telegram 连接"
            detail={
              account.signedIn
                ? `上次通信 ${account.lastConnectedAt ? formatRelative(account.lastConnectedAt, now) : "还没连过"} · 定时任务照常执行`
                : "登录后才会执行 Telegram 操作"
            }
            sub={account.signedIn ? "空闲是正常状态，需要时才建立连接" : "点击前往账号页登录"}
            value={
              <span className={`status-row-value${account.signedIn ? "" : " is-muted"}`}>
                {account.signedIn
                  ? `已登录${account.me?.firstName ? ` · ${account.me.firstName}` : ""}`
                  : "未登录"}
              </span>
            }
          />
          <StatusRow
            href="#/settings"
            iconName="terminal"
            tone={settings.triggerEnabled ? "ok" : "idle"}
            title="消息指令"
            detail={`来源 ${controlChatLabel(settings)} · 每 ${Number(settings.pollSeconds) || 60} 秒检查一次${
              runtime && runtime.nextPollAt ? `（下次 ${formatClock(runtime.nextPollAt, timezone)}）` : ""
            }`}
            sub={`${lastPollText} · ${lastEventText}`}
            value={
              <span className={`status-row-value${settings.triggerEnabled ? "" : " is-muted"}`}>
                {settings.triggerEnabled ? "运行中" : "已关闭"}
              </span>
            }
          />
          <StatusRow
            href="#/tasks"
            iconName="list"
            tone="accent"
            title="任务"
            detail={
              lastRunAt ? (
                <span>
                  上次执行{" "}
                  <span className="num" data-relative={String(lastRunAt)}>
                    {formatRelative(lastRunAt, now)}
                  </span>
                </span>
              ) : (
                "还没有执行记录"
              )
            }
            sub={totalTasks ? `共 ${totalTasks} 个任务 · ${totalTasks - enabledTasks} 个停用` : "还没有任务"}
            value={
              <span className="status-row-value">
                <span className="num">{`${enabledTasks} / ${totalTasks}`}</span>
                <span className="status-row-unit">启用 / 总数</span>
              </span>
            }
          />
          <StatusRow
            href="#/tasks"
            iconName="clock"
            tone={nextRunAt ? "accent" : "idle"}
            title="下一次执行"
            detail={
              nextRunAt ? (
                <span className="num" title={formatFullTime(nextRunAt, timezone)}>
                  {nextRunHint}
                </span>
              ) : (
                nextRunHint
              )
            }
            sub={nextRunAt ? "距离最近一次排期" : "启用任务后自动排期"}
            value={
              nextRunAt ? (
                <span className={`status-row-value num${nextRunAt <= now ? " is-past" : ""}`} data-countdown={String(nextRunAt)}>
                  {formatCountdown(nextRunAt - now)}
                </span>
              ) : (
                <span className="status-row-value is-muted">暂无排期</span>
              )
            }
          />
        </div>
      </section>

      <div className="overview-cols">
        <div className="overview-main">
          {upcoming.length ? (
            <SectionCard
              title="接下来"
              description="最近的排期任务"
              className="upcoming-card"
              actions={[<a key="all" className="link link-sm" href="#/tasks">全部任务</a>]}
            >
              <ul className="upcoming-list">
                {upcoming.map((task) => {
                  const at = toMillis(task.nextRunAt);
                  return (
                    <li key={task.id}>
                      <Button
                        variant="bare"
                        className="upcoming-row"
                        type="button"
                        onClick={() => openTaskDetail(task)}
                      >
                        <span className="upcoming-time num">{formatDateTime(at, timezone)}</span>
                        <span className="upcoming-main">
                          <span className="upcoming-name">{task.name || `任务 #${task.id}`}</span>
                          <span className="upcoming-meta">
                            {`${targetLabel(task.target)} · ${describeSchedule(task.schedule)}`}
                          </span>
                        </span>
                        <span className={`upcoming-count num${at <= now ? " is-past" : ""}`} data-countdown={String(at)}>
                          {formatCountdown(at - now)}
                        </span>
                        <Icon name="chevron" size={14} className="row-chevron" />
                      </Button>
                    </li>
                  );
                })}
              </ul>
            </SectionCard>
          ) : null}

          <SectionCard
            title="最近活动"
            className="log-card"
            actions={[<a key="logs" className="link link-sm" href="#/logs">查看全部</a>]}
          >
            {logs.length ? (
              <ul className="log-list">
                {logs.map((log) => (
                  <LogItem key={log.id} log={log} now={now} timezone={timezone} />
                ))}
              </ul>
            ) : (
              <EmptyState
                inline
                iconName="list"
                title="还没有执行记录"
                text="手动运行一次，或在收藏夹里发条指令试试。"
              />
            )}
          </SectionCard>
        </div>

        <div className="overview-side">
          <QuickStartCard settings={settings} />
          <aside className="card hint-card">
            <span className="hint-icon"><Icon name="terminal" size={18} /></span>
            <div className="hint-body">
              <h2 className="card-title">消息指令</h2>
              <p className="hint-line">
                在{controlChatLabel(settings)}发 <code className="code">9.30 签到</code> 就能建任务
              </p>
              <p className="hint-sub">
                {settings.triggerEnabled
                  ? "会自动读取新消息，支持点击按钮、随机文本、成功关键词等写法。"
                  : "消息指令已关闭，可在设置里重新开启。"}
              </p>
              <a className="link link-sm" href="#/settings">
                看看怎么写指令
                <Icon name="arrowRight" size={14} />
              </a>
            </div>
          </aside>
        </div>
      </div>
    </>
  );
}
