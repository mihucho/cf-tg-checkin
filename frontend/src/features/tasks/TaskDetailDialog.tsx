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
import type { LogEntry, Task } from "@/app/types";
import { Button } from "@/components/ui/button";
import { reloadLogsFromFirstPage } from "@/features/logs/actions";
import { isExecutionLog } from "@/features/logs/helpers";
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
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    (async () => {
      try {
        const res = await api<{ logs?: LogEntry[] }>(
          `/api/tasks/${encodeURIComponent(String(task.id))}/logs?limit=12`,
        );
        if (cancelled) return;
        const all: LogEntry[] = Array.isArray(res?.logs) ? res.logs : [];
        // 只看真正的执行记录（跳过"跳过重复任务"这类系统日志）
        setRuns(all.filter(isExecutionLog).slice(0, 5));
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
        </div>
      </section>
      <section className="detail-section">
        <h3 className="detail-section-title">最近运行</h3>
        <div className="task-runs">
          {loading ? (
            <div className="hint">正在读取最近运行…</div>
          ) : error ? (
            <div className="hint">{error}</div>
          ) : runs.length === 0 ? (
            <div className="hint">这个任务还没运行过。点右下角「立即执行」试一次。</div>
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
              const res = await api<{ command?: string }>(
                `/api/tasks/${encodeURIComponent(String(task.id))}/command`,
              );
              await copyText(res.command, "指令已复制，可粘到收藏夹重建这个任务");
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
