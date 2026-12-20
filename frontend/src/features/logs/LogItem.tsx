import { useState } from "react";
import { api } from "@/app/api";
import { toast } from "@/app/feedback";
import { formatFullTime, formatRelative, toMillis } from "@/app/format";
import { Icon, type IconName } from "@/app/icons";
import { getState, setState, useAppState } from "@/app/store";
import type { LogEntry } from "@/app/types";
import { Button } from "@/components/ui/button";
import { openEditor } from "@/features/tasks/actions";
import { LOG_SOURCE_LABEL, logFixAction } from "./helpers";
import { loadLogs } from "./actions";

interface LogItemProps {
  log: LogEntry;
  now: number;
  timezone: number;
}

/** 单条日志行：状态点 / 消息与元信息 / 时间 / 可展开详情与修复动作 */
export function LogItem({ log, now, timezone }: LogItemProps) {
  const expandedLogs = useAppState((state) => state.expandedLogs);
  const [retrying, setRetrying] = useState(false);

  const id = log.id;
  const at = toMillis(log.at);
  const hasDetail = Boolean(log.detail);
  const expanded = expandedLogs.has(id);
  const dotClass = log.ok ? "ok" : log.level === "warn" ? "warn" : "fail";
  const levelText = log.ok ? "成功" : log.level === "warn" ? "警告" : "失败";
  const sourceLabel = log.source ? LOG_SOURCE_LABEL[log.source] || null : null;
  const duration =
    typeof log.durationMs === "number" && log.durationMs > 0
      ? log.durationMs >= 1000
        ? `${(log.durationMs / 1000).toFixed(1)}s`
        : `${log.durationMs}ms`
      : null;
  const fix = log.ok ? null : logFixAction(log);
  const fixIcon: IconName = fix?.retry ? "refresh" : fix?.taskId ? "pencil" : "arrowRight";
  const detailId = `log-detail-${id}`;
  const expandable = Boolean(hasDetail || fix);

  const toggle = () => {
    setState((current) => {
      const next = new Set(current.expandedLogs);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return { expandedLogs: next };
    });
  };

  const handleFix = async () => {
    void api("/api/events", { method: "POST", body: { name: "failure_handled" } }).catch(() => undefined);
    if (fix?.href) {
      window.location.hash = fix.href;
      return;
    }
    if (fix?.taskId) {
      const task = (getState().data?.tasks || []).find((item) => item.id === fix.taskId);
      if (task) openEditor(task);
      else window.location.hash = "#/tasks";
      return;
    }
    if (fix?.retry) {
      setRetrying(true);
      try {
        await api("/api/tick", { method: "POST" });
        toast("已重新检查一次", { kind: "ok" });
        await loadLogs({ silent: true });
      } catch (error) {
        toast(error instanceof Error && error.message ? error.message : "重试失败", { kind: "error" });
      } finally {
        setRetrying(false);
      }
    }
  };

  const head = (
    <>
      <span className={`dot ${dotClass}`} title={levelText} />
      <span className="lg-main">
        <span className="lg-msg">
          <span className="lg-msg-text">{log.message || "（无消息）"}</span>
          {log.ok ? null : <span className="lg-level">{levelText}</span>}
        </span>
        <span className="lg-sub">
          <span>{log.taskName || "系统"}</span>
          {sourceLabel ? <span className="tag">{sourceLabel}</span> : null}
          {duration ? <span className="num">{duration}</span> : null}
        </span>
      </span>
      <span className="lg-time num" title={formatFullTime(at, timezone)} data-relative={at ? String(at) : ""}>
        {at ? formatRelative(at, now) : "—"}
      </span>
      {expandable ? (
        <Icon name="chevron" size={14} className={`lg-chev${expanded ? " is-open" : ""}`} />
      ) : (
        <span aria-hidden="true" />
      )}
    </>
  );

  return (
    <li className="lg-item">
      {expandable ? (
        <Button
          variant="bare"
          type="button"
          className="lg-row"
          aria-expanded={expanded}
          aria-controls={detailId}
          onClick={toggle}
        >
          {head}
        </Button>
      ) : (
        <div className="lg-row is-static">{head}</div>
      )}
      {expandable ? (
        <div className="lg-detail" id={detailId} hidden={!expanded}>
          {hasDetail ? <pre>{String(log.detail)}</pre> : null}
          {fix ? (
            <div className="lg-fix-row">
              <Button
                size="sm"
                type="button"
                loading={retrying}
                onClick={(event) => {
                  event.stopPropagation();
                  void handleFix();
                }}
              >
                <Icon name={fixIcon} size={14} />
                <span>{fix.label}</span>
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}
