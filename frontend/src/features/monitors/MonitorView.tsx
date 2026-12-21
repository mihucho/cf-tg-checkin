/** 关键词监控页签：规则列表、启用开关（重新启用提示重置基线）、新建/编辑/试运行与命中记录 */
import { useEffect, useState } from "react";
import { refreshState } from "@/app/actions";
import { confirmDialog, toast } from "@/app/feedback";
import { formatRelative, serverNow, targetLabel } from "@/app/format";
import { Icon } from "@/app/icons";
import type { Monitor, Target } from "@/app/types";
import { Banner, EmptyState } from "@/components/PagePrimitives";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { deleteMonitor, fetchMonitors, runMonitor, updateMonitor } from "./api";
import { openMonitorEditor } from "./MonitorEditorDialog";
import { openMonitorHits } from "./MonitorHitsDialog";

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function forwardLabel(monitor: Monitor): string {
  const forward = monitor.forwardTo;
  if (!forward || forward === "self") return "收藏夹";
  return targetLabel(forward as Target);
}

function quietLabel(monitor: Monitor): string {
  const quiet = monitor.quietHours;
  if (!quiet) return "无静默时段";
  return `静默 ${String(quiet.start).padStart(2, "0")}:00–${String(quiet.end).padStart(2, "0")}:00`;
}

export function MonitorView() {
  const [monitors, setMonitors] = useState<Monitor[]>([]);
  const [limit, setLimit] = useState(10);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [busyId, setBusyId] = useState<number | null>(null);

  const load = async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const res = await fetchMonitors();
      setMonitors(res.monitors);
      setLimit(res.limit);
      setLoadError("");
    } catch (error) {
      setLoadError(errorText(error, "读取监控失败"));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const toggleMonitor = async (monitor: Monitor, enabled: boolean) => {
    if (enabled) {
      const confirmed = await confirmDialog({
        title: "重新启用监控",
        message:
          "重新启用后将忽略停用期间的新消息，从当前最新消息开始监听，不会补发停用期间的命中。",
        confirmLabel: "重新启用",
      });
      if (!confirmed) return;
    }
    setBusyId(monitor.id);
    try {
      await updateMonitor(monitor.id, { enabled });
      toast(enabled ? `已启用「${monitor.name}」` : `已停用「${monitor.name}」`, { kind: "ok" });
      await Promise.all([load(true), refreshState({ silent: true })]);
    } catch (error) {
      toast(errorText(error, "操作失败"), { kind: "error" });
    } finally {
      setBusyId(null);
    }
  };

  const handleRun = async (monitor: Monitor) => {
    setBusyId(monitor.id);
    try {
      const res = await runMonitor(monitor.id);
      const result = res.result || {};
      if (result.baseline) toast("已建立基线，从最新消息之后开始监听", { kind: "ok" });
      else if (result.flooded) toast("触发限流等待，已自动退避", { kind: "error" });
      else if (result.paused) toast("1 小时内命中过多，监控已自动暂停", { kind: "error" });
      else toast(`已执行：命中 ${result.hits ?? 0} 条，转发 ${result.forwarded ?? 0} 条`, { kind: "ok" });
      await Promise.all([load(true), refreshState({ silent: true })]);
    } catch (error) {
      toast(errorText(error, "执行失败"), { kind: "error" });
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (monitor: Monitor) => {
    const confirmed = await confirmDialog({
      title: "删除监控",
      message: `确定删除「${monitor.name}」？关联的命中记录也会一并删除，无法恢复。`,
      confirmLabel: "删除监控",
      danger: true,
    });
    if (!confirmed) return;
    setBusyId(monitor.id);
    try {
      await deleteMonitor(monitor.id);
      toast("监控已删除", { kind: "ok" });
      await Promise.all([load(true), refreshState({ silent: true })]);
    } catch (error) {
      toast(errorText(error, "删除失败"), { kind: "error" });
    } finally {
      setBusyId(null);
    }
  };

  const openCreate = () => {
    openMonitorEditor({
      onSaved: async () => {
        await Promise.all([load(true), refreshState({ silent: true })]);
      },
    });
  };

  const openEdit = (monitor: Monitor) => {
    openMonitorEditor({
      monitor,
      onSaved: async () => {
        await Promise.all([load(true), refreshState({ silent: true })]);
      },
    });
  };

  const openHits = (monitor: Monitor) => {
    openMonitorHits(monitor, () => load(true));
  };

  return (
    <div className="stack-sm">
      <div className="monitor-toolbar">
        <p className="monitor-toolbar-desc">
          监控频道或群组里的关键词，命中后转发到收藏夹或指定会话。首次启用从最新消息开始，不回放历史；轮询存在间隔延迟，不是实时监听。
        </p>
        <div className="chips monitor-toolbar-actions">
          <Button
            key="refresh"
            type="button"
            size="sm"
            loading={loading}
            onClick={() => void Promise.all([load(), refreshState({ silent: true })])}
          >
            <Icon name="refresh" size={15} />
            <span>刷新</span>
          </Button>
          <Button
            key="new"
            type="button"
            size="sm"
            variant="primary"
            disabled={monitors.length >= limit}
            onClick={openCreate}
          >
            <Icon name="plus" size={15} />
            <span>新建监控</span>
          </Button>
        </div>
      </div>

      {loadError ? (
        <Banner kind="warn">
          <strong>{loadError}</strong>
          <p>检查网络后重试；只影响监控列表，不影响任务执行。</p>
        </Banner>
      ) : null}

      {loading && !monitors.length ? (
        <div className="card card-pad">
          <p className="hint">正在读取监控…</p>
        </div>
      ) : !monitors.length ? (
        <div className="card card-pad">
          <EmptyState
            iconName="target"
            title="还没有监控"
            text="新建一个监控：选择频道或群组作为来源，填写关键词，命中后会自动转发并通知。"
            actions={[
              <Button key="new" variant="primary" type="button" onClick={openCreate}>
                <Icon name="plus" size={15} />
                <span>新建监控</span>
              </Button>,
            ]}
          />
        </div>
      ) : (
        <div className="card card-pad">
          <div className="hook-list" role="list">
            {monitors.map((monitor) => {
              const busy = busyId === monitor.id;
              const nextAt = monitor.backoffUntil && monitor.backoffUntil > serverNow()
                ? monitor.backoffUntil
                : monitor.nextPollAt;
              return (
                <div key={monitor.id} className="hook-row" role="listitem">
                  <div className="hook-row-main">
                    <div className="hook-row-title">
                      <span className="hook-name">{monitor.name}</span>
                      <span className={`hook-status is-${monitor.enabled ? "sent" : "pending"}`}>
                        {monitor.enabled ? "启用" : "停用"}
                      </span>
                      {monitor.lastMessageId !== null && monitor.lastMessageId !== undefined ? (
                        <span className="tag">{`游标 #${monitor.lastMessageId}`}</span>
                      ) : null}
                      {monitor.backoffUntil && monitor.backoffUntil > serverNow() ? (
                        <span className="hook-status is-pending">退避中</span>
                      ) : null}
                    </div>
                    <div className="hook-row-meta">
                      <span>{`来源：${targetLabel(monitor.source)}`}</span>
                      <span>{`转发：${forwardLabel(monitor)}`}</span>
                      <span>{`每 ${monitor.pollMinutes ?? 5} 分钟`}</span>
                      <span>{`今日命中：${monitor.todayHits ?? 0} · 每日上限 ${monitor.dailyCap ?? 50}`}</span>
                      <span>{quietLabel(monitor)}</span>
                      {nextAt ? <span>{`下次轮询：${formatRelative(nextAt, serverNow())}`}</span> : null}
                    </div>
                    <div className="chips">
                      {(monitor.include ?? []).map((word) => (
                        <span className="tag" key={word}>{word}</span>
                      ))}
                      {(monitor.exclude ?? []).map((word) => (
                        <span className="tag" key={`exclude-${word}`}>{`排除 ${word}`}</span>
                      ))}
                    </div>
                  </div>
                  <div className="hook-row-actions">
                    <label className="switch">
                      <Switch
                        checked={Boolean(monitor.enabled)}
                        disabled={busy}
                        aria-label={`${monitor.enabled ? "停用" : "启用"}监控「${monitor.name}」`}
                        onCheckedChange={(checked) => void toggleMonitor(monitor, checked)}
                      />
                      <span className="switch-text">{monitor.enabled ? "启用" : "停用"}</span>
                    </label>
                    <Button type="button" size="sm" disabled={busy} onClick={() => openEdit(monitor)}>
                      <Icon name="pencil" size={14} />
                      <span>编辑</span>
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      disabled={busy || !monitor.enabled}
                      onClick={() => void handleRun(monitor)}
                    >
                      <Icon name="play" size={14} />
                      <span>立即检查</span>
                    </Button>
                    <Button type="button" size="sm" disabled={busy} onClick={() => openHits(monitor)}>
                      <Icon name="list" size={14} />
                      <span>命中记录</span>
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="danger"
                      disabled={busy}
                      onClick={() => void handleDelete(monitor)}
                    >
                      <Icon name="trash" size={14} />
                      <span>删除</span>
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
