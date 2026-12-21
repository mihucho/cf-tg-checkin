/** 监控命中记录弹窗：最近命中、待核对命中可手动转发或忽略 */
import { createElement, useEffect, useState } from "react";
import { closeModal, openModal, toast, withLoading } from "@/app/feedback";
import { formatFullTime, timezoneOffset } from "@/app/format";
import { Icon } from "@/app/icons";
import { useAppState } from "@/app/store";
import type { Monitor, MonitorHit } from "@/app/types";
import { Banner, EmptyState } from "@/components/PagePrimitives";
import { Button } from "@/components/ui/button";
import { fetchMonitorHits, forwardMonitorHit, ignoreMonitorHit } from "./api";

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function hitStatusLabel(hit: MonitorHit): string {
  if (hit.status === "uncertain") return "待核对";
  if (hit.status === "pending") return "待发送";
  if (hit.status === "sending") return "发送中";
  if (hit.status === "confirmed") return hit.forwarded ? "已转发" : "未转发";
  return String(hit.status || "未知");
}

function hitStatusClass(hit: MonitorHit): string {
  if (hit.status === "confirmed" && hit.forwarded) return "sent";
  if (hit.status === "confirmed") return "pending";
  if (hit.status === "uncertain") return "pending";
  return "pending";
}

function hitTerms(hit: MonitorHit): string[] {
  if (hit.matchedTerms?.length) return hit.matchedTerms;
  if (!hit.matched) return [];
  try {
    const parsed = JSON.parse(hit.matched);
    return Array.isArray(parsed) ? parsed.map((item) => String(item)) : [];
  } catch {
    return String(hit.matched)
      .split(/[，,]/)
      .filter(Boolean);
  }
}

interface MonitorHitsProps {
  monitor: Monitor;
  onChanged?: () => void | Promise<void>;
}

function MonitorHitsDialog({ monitor, onChanged }: MonitorHitsProps) {
  const timezone = timezoneOffset(useAppState((state) => state.data?.settings));
  const [hits, setHits] = useState<MonitorHit[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [error, setError] = useState("");

  const load = async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const res = await fetchMonitorHits(monitor.id, 50);
      setHits(res.hits);
      setError("");
    } catch (loadError) {
      setError(errorText(loadError, "读取命中记录失败"));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [monitor.id]);

  const handleForward = async (hit: MonitorHit, button: Element | null) => {
    setBusyId(hit.id);
    await withLoading(button, async () => {
      try {
        const res = await forwardMonitorHit(monitor.id, hit.id);
        if (res.ok) toast("已手动转发", { kind: "ok" });
        else toast("转发未确认，请检查来源或限额", { kind: "error" });
        await load(true);
        await onChanged?.();
      } catch (forwardError) {
        toast(errorText(forwardError, "手动转发失败"), { kind: "error" });
      } finally {
        setBusyId(null);
      }
    });
  };

  const handleIgnore = async (hit: MonitorHit, button: Element | null) => {
    setBusyId(hit.id);
    await withLoading(button, async () => {
      try {
        await ignoreMonitorHit(monitor.id, hit.id);
        toast("已忽略这条命中", { kind: "ok" });
        await load(true);
        await onChanged?.();
      } catch (ignoreError) {
        toast(errorText(ignoreError, "忽略失败"), { kind: "error" });
      } finally {
        setBusyId(null);
      }
    });
  };

  return (
    <div className="stack-sm">
      <div className="notify-test">
        <p className="field-hint">
          最近 50 条命中记录，保留 30 天；发送中断的记录会标记为待核对，不会自动重转。
        </p>
        <Button type="button" size="sm" loading={loading} onClick={() => void load()}>
          <Icon name="refresh" size={14} />
          <span>刷新</span>
        </Button>
      </div>
      {error ? <Banner kind="fail">{error}</Banner> : null}
      {loading && !hits.length ? (
        <p className="field-hint">正在读取命中记录…</p>
      ) : !hits.length ? (
        <EmptyState
          inline
          iconName="list"
          title="还没有命中记录"
          text="监控轮询到匹配消息后会显示在这里。"
        />
      ) : (
        <div className="hook-deliveries">
          {hits.map((hit) => {
            const uncertain = hit.status === "uncertain";
            return (
              <div key={hit.id} className="hook-delivery">
                <div className="hook-delivery-head">
                  <span className={`hook-status is-${hitStatusClass(hit)}`}>{hitStatusLabel(hit)}</span>
                  <span className="hook-delivery-meta">{formatFullTime(hit.at, timezone)}</span>
                  {hit.link ? (
                    <a className="link link-sm" href={hit.link} target="_blank" rel="noreferrer">
                      查看原消息
                    </a>
                  ) : null}
                </div>
                {hitTerms(hit).length ? (
                  <div className="chips">
                    {hitTerms(hit).map((term) => (
                      <span className="tag" key={term}>{term}</span>
                    ))}
                  </div>
                ) : null}
                <p className="hook-delivery-preview">{hit.excerpt || "（无文本）"}</p>
                {uncertain ? (
                  <div className="chips">
                    <Button
                      type="button"
                      size="sm"
                      disabled={busyId !== null}
                      onClick={(event) => void handleForward(hit, event.currentTarget)}
                    >
                      <Icon name="send" size={14} />
                      <span>手动转发</span>
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      disabled={busyId !== null}
                      onClick={(event) => void handleIgnore(hit, event.currentTarget)}
                    >
                      <Icon name="x" size={14} />
                      <span>忽略</span>
                    </Button>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function openMonitorHits(monitor: Monitor, onChanged?: () => void | Promise<void>): void {
  openModal({
    title: `命中记录 · ${monitor.name}`,
    size: "lg",
    body: createElement(MonitorHitsDialog, { monitor, onChanged }),
    footer: createElement(
      "div",
      { className: "dialog-actions" },
      createElement(
        Button,
        { type: "button", onClick: () => closeModal(true) },
        createElement(Icon, { name: "check", size: 15 }),
        "关闭",
      ),
    ),
  });
}
