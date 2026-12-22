import { createElement, useEffect, useState } from "react";
import { api } from "@/app/api";
import { closeModal, copyText, openModal, toast, withLoading } from "@/app/feedback";
import {
  describeSchedule,
  describeSteps,
  formatDateTime,
  formatFullTime,
  formatRelative,
  peerKindLabel,
  targetLabel,
  timezoneOffset,
  toMillis,
} from "@/app/format";
import { Icon } from "@/app/icons";
import { setState, useAppState } from "@/app/store";
import type { LogEntry, MetricGroup, MetricsResponse, Task } from "@/app/types";
import { Banner, EmptyState } from "@/components/PagePrimitives";
import { SlidingTabs } from "@/components/SlidingTabs";
import { Button } from "@/components/ui/button";
import { reloadLogsFromFirstPage } from "@/features/logs/actions";
import { isExecutionLog } from "@/features/logs/helpers";
import { formatMetricValue } from "@/features/metrics/format";
import { TaskMetricsChart } from "@/features/metrics/TaskMetricsChart";
import {
  applyMetricSeriesMode,
  buildTaskMetricSeries,
  metricAggregateLabel,
  metricSeriesModeLabel,
  type TaskMetricSeriesMode,
} from "@/features/metrics/taskSeries";
import { openLiveRun } from "./LiveRunDialog";
import { openEditor } from "./openEditor";

function TaskDetailStatus({ task }: { task: Task }) {
  return (
    <>
      <span className={`status ${task.enabled ? "is-ok" : "is-idle"}`}>
        <span className={`dot ${task.enabled ? "ok" : "idle"}`}></span>
        <span>{task.enabled ? "已启用" : "已停用"}</span>
      </span>
      {task.lastResult ? (
        <span className={`status ${task.lastResult === "ok" ? "is-ok" : "is-fail"}`}>
          <span className={`dot ${task.lastResult === "ok" ? "ok" : "fail"}`}></span>
          <span>{task.lastResult === "ok" ? "上次成功" : "上次失败"}</span>
        </span>
      ) : null}
    </>
  );
}

function Kv({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="kv">
      <span className="kv-label">{label}</span>
      <span className="kv-value">{value}</span>
    </div>
  );
}

function TaskDetailDialog({ task }: { task: Task }) {
  const tz = useAppState((state) => timezoneOffset(state.data?.settings));
  const [loading, setLoading] = useState(true);
  const [runs, setRuns] = useState<LogEntry[]>([]);
  const [metricGroups, setMetricGroups] = useState<MetricGroup[]>([]);
  const [selectedMetricKey, setSelectedMetricKey] = useState("");
  const [metricMode, setMetricMode] = useState<TaskMetricSeriesMode>("raw");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    (async () => {
      try {
        const id = encodeURIComponent(String(task.id));
        const [res, metricRes] = await Promise.all([
          api<{ logs?: LogEntry[] }>(`/api/tasks/${id}/logs?limit=12`),
          api<MetricsResponse>(`/api/metrics?taskId=${id}&days=30`).catch(
            () => ({ groups: [] }) as MetricsResponse,
          ),
        ]);
        if (cancelled) return;
        const all: LogEntry[] = Array.isArray(res?.logs) ? res.logs : [];
        // 只看真正的执行记录（跳过"跳过重复任务"这类系统日志）
        setRuns(all.filter(isExecutionLog).slice(0, 5));
        setMetricGroups(Array.isArray(metricRes?.groups) ? metricRes.groups : []);
        setLoading(false);
      } catch (err) {
        if (cancelled) return;
        setError((err as Error).message || "读取失败");
        setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [task.id]);

  const targetsText =
    task.targets && task.targets.length > 1
      ? task.targets
          .map((item) => (item.username ? `@${item.username}` : item.title || item.id))
          .join(" · ")
      : targetLabel(task.target);
  const multiTarget =
    new Set(metricGroups.map((item) => item.targetKey || item.targetLabel || "")).size > 1;
  const numericSeries = buildTaskMetricSeries(metricGroups, multiTarget);
  const activeSeries =
    numericSeries.find((series) => series.key === selectedMetricKey) ?? numericSeries[0] ?? null;
  const activeDisplaySeries = activeSeries ? applyMetricSeriesMode(activeSeries, metricMode) : null;
  const seriesGroupKeys = new Set(
    numericSeries.map((series) => `${series.targetKey}\u0000${series.ruleId}`),
  );
  const textMetricGroups = metricGroups.filter(
    (group) => !seriesGroupKeys.has(`${group.targetKey ?? ""}\u0000${group.ruleId ?? ""}`),
  );

  return (
    <div className="task-detail">
      <section className="detail-section">
        <h3 className="detail-section-title">调度</h3>
        <div className="kv-list">
          <Kv label="目标类型" value={peerKindLabel(task.target?.peerKind) || "未知（下次执行时自动识别）"} />
          <Kv label="目标" value={<span>{targetsText}</span>} />
          <Kv label="执行时间" value={describeSchedule(task.schedule)} />
          <Kv label="下次执行" value={task.nextRunAt ? formatDateTime(task.nextRunAt, tz) : "—"} />
        </div>
      </section>
      <section className="detail-section">
        <h3 className="detail-section-title">动作</h3>
        <div className="kv-list">
          <Kv label="动作" value={describeSteps(task.steps)} />
          {task.successKeywords && task.successKeywords.length ? (
            <Kv label="成功关键词" value={task.successKeywords.join(" / ")} />
          ) : null}
          {task.extractRules && task.extractRules.length ? (
            <Kv
              label="数据提取"
              value={task.extractRules.map((rule) => rule.name || "未命名").join(" / ")}
            />
          ) : null}
        </div>
      </section>
      {task.extractRules && task.extractRules.length ? (
        <section className="detail-section">
          <h3 className="detail-section-title">最新指标</h3>
          {metricGroups.length ? (
            <>
              {activeSeries ? (
                <div className="task-metric-panel">
                  <SlidingTabs
                    activeKey={activeSeries.key}
                    className="task-metric-tabs"
                    indicatorClassName="task-metric-tab-indicator"
                    itemClassName="task-metric-tab"
                    activeItemClassName="is-active"
                    role="tablist"
                    ariaLabel="指标图表切换"
                    items={numericSeries.map((series) => {
                      const display =
                        series.key === activeSeries.key
                          ? applyMetricSeriesMode(series, metricMode)
                          : series;
                      return {
                        key: series.key,
                        label: (
                          <span className="task-metric-tab-label">
                            <span
                              className="metric-tab-dot"
                              style={{ background: series.color }}
                              aria-hidden="true"
                            />
                            <span className="task-metric-tab-name">{series.name}</span>
                            <span className="task-metric-aggregate">
                              {metricAggregateLabel(series.aggregate)}
                            </span>
                            <span className="task-metric-tab-value num">{display.latestLabel}</span>
                          </span>
                        ),
                      };
                    })}
                    onChange={(key) => {
                      setSelectedMetricKey(key);
                      setMetricMode("raw");
                    }}
                  />
                  {activeSeries.aggregate === "sum" ? (
                    <SlidingTabs
                      activeKey={metricMode}
                      className="task-metric-tabs task-metric-mode-tabs"
                      indicatorClassName="task-metric-tab-indicator"
                      itemClassName="task-metric-tab"
                      activeItemClassName="is-active"
                      role="tablist"
                      ariaLabel="统计口径切换"
                      items={[
                        { key: "raw", label: metricSeriesModeLabel("raw") },
                        { key: "cumulative", label: metricSeriesModeLabel("cumulative") },
                      ]}
                      onChange={(key) => setMetricMode(key === "cumulative" ? "cumulative" : "raw")}
                    />
                  ) : null}
                  <div role="tabpanel" aria-label={`${activeSeries.name}（${activeDisplaySeries ? (activeSeries.aggregate === "sum" ? metricSeriesModeLabel(metricMode) : metricAggregateLabel(activeSeries.aggregate)) : metricAggregateLabel(activeSeries.aggregate)}）`}>
                    <TaskMetricsChart series={activeSeries} mode={metricMode} timezone={tz} />
                  </div>
                </div>
              ) : null}
              {textMetricGroups.length ? (
                <div className="task-text-metrics">
                  {activeSeries ? <div className="task-text-metrics-title">文本指标</div> : null}
                  <div className="kv-list">
                    {textMetricGroups.map((group) => {
                      const latest = group.latest;
                      const at = toMillis(latest?.at);
                      const label = [
                        group.ruleName || "指标",
                        multiTarget ? group.targetLabel || "" : "",
                      ]
                        .filter(Boolean)
                        .join(" · ");
                      return (
                        <Kv
                          key={`${group.targetKey || ""}-${group.ruleId || ""}`}
                          label={label}
                          value={
                            <span>
                              {formatMetricValue(group, latest)}
                              {at ? (
                                <span className="muted small">{` · ${formatDateTime(at, tz)}`}</span>
                              ) : null}
                            </span>
                          }
                        />
                      );
                    })}
                  </div>
                </div>
              ) : null}
            </>
          ) : (
            <EmptyState inline iconName="info" title="还没有提取到指标数据" text="执行一次任务后出现。" />
          )}
        </section>
      ) : null}
      <section className="detail-section">
        <h3 className="detail-section-title">最近运行</h3>
        <div className="task-runs">
          {loading ? (
            <div className="hint">正在读取最近运行…</div>
          ) : error ? (
            <Banner kind="fail">{error}</Banner>
          ) : runs.length === 0 ? (
            <EmptyState
              inline
              iconName="list"
              title="还没有运行记录"
              text="点右下角「立即执行」试一次。"
            />
          ) : (
            <ul className="task-run-list">
              {runs.map((run) => (
                <li key={run.id} className="task-run">
                  <div className="task-run-head">
                    <span className={`dot ${run.ok ? "ok" : run.level === "warn" ? "warn" : "fail"}`}></span>
                    <span className="task-run-msg">{run.message || "（无消息）"}</span>
                    <span
                      className="task-run-time num"
                      title={formatFullTime(toMillis(run.at), tz)}
                    >
                      {formatRelative(toMillis(run.at))}
                    </span>
                  </div>
                  {run.detail ? <pre className="task-run-detail">{String(run.detail)}</pre> : null}
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>
    </div>
  );
}

function TaskDetailFooter({ task }: { task: Task }) {
  return (
    <div className="dialog-actions">
      <Button
        type="button"
        onClick={(event) => {
          const button = event.currentTarget;
          void withLoading(button, async () => {
            try {
              const res = await api<{ command?: string; hint?: string | null }>(
                `/api/tasks/${encodeURIComponent(String(task.id))}/command`,
              );
              await copyText(
                res.command,
                res.hint ? `指令已复制。${res.hint}` : "指令已复制，可粘到收藏夹重建这个任务",
              );
            } catch (error) {
              toast((error as Error).message || "生成指令失败", { kind: "error" });
            }
          });
        }}
      >
        <Icon name="copy" size={15} />
        <span>复制指令</span>
      </Button>
      <Button
        type="button"
        onClick={() => {
          closeModal();
          window.location.hash = "#/logs";
          setState({ logTaskId: String(task.id) });
          void reloadLogsFromFirstPage();
        }}
      >
        <Icon name="list" size={15} />
        <span>查看全部日志</span>
      </Button>
      <Button
        type="button"
        onClick={() => {
          closeModal();
          openEditor(task);
        }}
      >
        <Icon name="pencil" size={15} />
        <span>编辑</span>
      </Button>
      <Button type="button" variant="primary" onClick={() => openLiveRun(task)}>
        <Icon name="play" size={15} />
        <span>立即执行</span>
      </Button>
    </div>
  );
}

/** 任务详情弹窗：状态 + 最近运行 + 快捷操作 */
export function openTaskDetail(task: Task): void {
  openModal({
    title: `任务详情 · ${task.name || `#${task.id}`}`,
    size: "lg",
    headerExtra: createElement(TaskDetailStatus, { task }),
    body: createElement(TaskDetailDialog, { key: `detail-${Date.now()}-${Math.random()}`, task }),
    footer: createElement(TaskDetailFooter, { task }),
  });
}
