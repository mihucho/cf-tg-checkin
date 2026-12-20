import { createElement, useEffect, useRef, useState } from "react";
import { api } from "@/app/api";
import { confirmDialog, closeModal, openModal, toast } from "@/app/feedback";
import { formatClock, serverNow, timezoneOffset } from "@/app/format";
import { getState } from "@/app/store";
import type { Task } from "@/app/types";
import { Icon } from "@/app/icons";
import { Button } from "@/components/ui/button";
import { refreshState } from "./data";
import { isGatewayTimeout, toastGatewayTimeout } from "./util";

export interface LiveRunEvent {
  at?: number;
  level?: string;
  message?: string;
}

export interface LiveRunInfo {
  taskId?: number;
  taskName?: string;
  startedAt?: number | null;
  finishedAt?: number | null;
  running?: boolean;
  ok?: boolean | null;
  message?: string | null;
  events?: LiveRunEvent[];
}

export interface LiveRunHandle {
  current: LiveRunInfo | null;
  stop: (() => void) | null;
}

interface LiveRuntime {
  started: boolean;
  stopped: boolean;
  polling: boolean;
  timer: number | null;
  notified: boolean;
  lastLive: LiveRunInfo | null;
  previousStartedAt: number | null;
  allowExisting: boolean;
  baseline: number;
}

/**
 * 实时执行日志：打开弹窗后启动任务，轮询 /api/tasks/:id/live 逐步渲染。
 * POST /run 仍会返回最终日志；即使网关等待超时，轮询也会继续到任务结束。
 */
export function LiveRunDialog({ task, handle }: { task: Task; handle: LiveRunHandle }) {
  const [statusText, setStatusText] = useState("正在启动…");
  const [events, setEvents] = useState<LiveRunEvent[]>([]);
  const statusRef = useRef<HTMLParagraphElement>(null);
  const linesRef = useRef<HTMLDivElement>(null);
  const nearBottomRef = useRef(true);

  const runtimeRef = useRef<LiveRuntime | null>(null);
  if (!runtimeRef.current) {
    runtimeRef.current = {
      started: false,
      stopped: false,
      polling: false,
      timer: null,
      notified: false,
      lastLive: null,
      previousStartedAt: null,
      allowExisting: false,
      baseline: serverNow() - 1000,
    };
  }
  const rt = runtimeRef.current;

  function stopPolling() {
    rt.stopped = true;
    if (rt.timer !== null) {
      window.clearInterval(rt.timer);
      rt.timer = null;
    }
  }

  function accept(live: LiveRunInfo | null | undefined): boolean {
    if (rt.allowExisting) return true;
    // 没有开始时间 = 这次还没产生实时状态
    if (!live || !live.startedAt) return true;
    // 打开弹窗前已有的那一轮（含刚结束的）不是这次执行
    if (rt.previousStartedAt !== null && live.startedAt === rt.previousStartedAt) return false;
    return live.startedAt >= rt.baseline;
  }

  function finish(live: LiveRunInfo) {
    if (rt.notified) return;
    rt.notified = true;
    stopPolling();
    const ok = live?.ok === true;
    toast(ok ? `执行完成 · ${live.message || task.name}` : `执行失败 · ${live?.message || task.name}`, {
      kind: ok ? "ok" : "error",
    });
    void refreshState({ silent: true });
  }

  function renderLive(live: LiveRunInfo) {
    rt.lastLive = live;
    handle.current = live;
    const nextEvents = Array.isArray(live?.events) ? live.events : [];
    setEvents(nextEvents);
    const running = Boolean(live?.running);
    let nextStatus = "正在启动…";
    if (running) {
      const elapsed = live.startedAt ? Math.max(0, Math.round((serverNow() - live.startedAt) / 1000)) : 0;
      nextStatus = `执行中… 已运行 ${elapsed}s`;
    } else if (live?.ok === true) {
      nextStatus = `执行完成${live.message ? ` · ${live.message}` : ""}`;
    } else if (live?.ok === false) {
      nextStatus = `执行失败${live.message ? ` · ${live.message}` : ""}`;
    }
    setStatusText(nextStatus);

    if (!running && live?.startedAt) finish(live);
  }

  async function poll(): Promise<void> {
    if (rt.stopped || !statusRef.current?.isConnected) {
      stopPolling();
      return;
    }
    try {
      const live = await api<LiveRunInfo>(`/api/tasks/${encodeURIComponent(String(task.id))}/live`);
      if (rt.stopped || !accept(live)) return;
      renderLive(live);
    } catch (error) {
      if (rt.stopped) return;
      const err = error as { status?: number; message?: string };
      if (err.status === 401) {
        stopPolling();
        return;
      }
      if (err.status === 404) {
        setStatusText("任务已不存在");
        stopPolling();
        return;
      }
      setStatusText(`读取进度失败：${err.message || "未知错误"}`);
    }
  }

  async function begin(): Promise<void> {
    // 先记录当前 live 的 startedAt，用来区分这次执行与上一轮残留
    try {
      const current = await api<LiveRunInfo>(`/api/tasks/${encodeURIComponent(String(task.id))}/live`);
      rt.previousStartedAt = current && typeof current.startedAt === "number" ? current.startedAt : null;
    } catch {
      /* 拿不到就只用时间基线 */
    }
    if (rt.stopped || !statusRef.current?.isConnected) return;

    rt.polling = true;
    rt.timer = window.setInterval(() => void poll(), 1000);
    void poll();

    api<{ ok?: boolean; log?: { ok?: boolean; message?: string | null; detail?: string | null } | null }>(
      `/api/tasks/${encodeURIComponent(String(task.id))}/run`,
      { method: "POST" },
    )
      .then((res) => {
        if (rt.stopped) return;
        void poll().then(() => {
          // 实时状态不可用时，用最终日志兜底渲染
          if (rt.stopped || (rt.lastLive && rt.lastLive.startedAt)) return;
          const log = res && res.log;
          const finalEvents = log && log.detail
            ? String(log.detail)
                .split("\n")
                .filter(Boolean)
                .map((message) => ({ at: Date.now(), level: "info", message }))
            : [];
          renderLive({
            taskId: task.id,
            taskName: task.name,
            startedAt: Date.now(),
            finishedAt: Date.now(),
            running: false,
            ok: log ? log.ok : res?.ok !== false,
            message: log ? log.message : null,
            events: finalEvents,
          });
        });
      })
      .catch((error) => {
        if (rt.stopped) return;
        const err = error as { status?: number; message?: string };
        if (err.status === 409) {
          // 任务已在执行（定时、触发器或另一个标签页）：展示当前的实时进度
          rt.allowExisting = true;
          setStatusText("任务正在执行中，显示当前实时进度…");
          void poll();
          return;
        }
        if (err.status === 401) {
          stopPolling();
          return;
        }
        if (isGatewayTimeout(error)) {
          setStatusText("请求超过网关等待时间，任务可能仍在后台执行；继续等待实时结果…");
          toastGatewayTimeout();
          return;
        }
        setStatusText(`执行请求失败：${err.message || "未知错误"}`);
        stopPolling();
        toast(err.message || "执行失败", { kind: "error" });
      });
  }

  handle.stop = stopPolling;

  useEffect(() => {
    rt.stopped = false;
    if (!rt.started) {
      rt.started = true;
      void begin();
    } else if (rt.polling && !rt.notified && rt.timer === null) {
      // StrictMode 等重复挂载：恢复被清理掉的轮询
      rt.timer = window.setInterval(() => void poll(), 1000);
      void poll();
    }
    return () => {
      stopPolling();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const node = linesRef.current;
    if (!node) return;
    if (nearBottomRef.current) node.scrollTop = node.scrollHeight;
  }, [events]);

  const tz = timezoneOffset(getState().data?.settings);

  return (
    <div className="stack-sm">
      <p className="live-run-status" ref={statusRef}>
        {statusText}
      </p>
      <div
        className="live-log"
        role="log"
        aria-live="polite"
        ref={linesRef}
        onScroll={() => {
          const node = linesRef.current;
          if (!node) return;
          nearBottomRef.current = node.scrollHeight - node.scrollTop - node.clientHeight < 40;
        }}
      >
        {events.length
          ? events.map((event, index) => (
              <div key={index} className={`live-log-line is-${event.level || "info"}`}>
                <span className="live-log-time">{formatClock(event.at, tz)}</span>
                <span className="live-log-msg">{event.message || ""}</span>
              </div>
            ))
          : null}
        {events.length ? null : <p className="hint">等待任务输出…</p>}
      </div>
    </div>
  );
}

export function openLiveRun(task: Task): void {
  const handle: LiveRunHandle = { current: null, stop: null };
  openModal({
    title: `执行任务 · ${task.name}`,
    size: "md",
    body: createElement(LiveRunDialog, { key: `live-${Date.now()}-${Math.random()}`, task, handle }),
    footer: createElement(
      "div",
      { className: "dialog-actions" },
      createElement(
        "a",
        {
          className: "btn",
          href: "#/logs",
          onClick: () => closeModal(),
        },
        createElement(Icon, { name: "list", size: 15 }),
        "查看全部日志",
      ),
      createElement(
        Button,
        {
          className: "",
          type: "button",
          variant: "primary",
          onClick: () => {
            if (handle.current && handle.current.running) {
              toast("任务在后台继续执行，完成后可在日志页查看", { kind: "info" });
            }
            closeModal();
          },
        },
        createElement(Icon, { name: "x", size: 15 }),
        "关闭",
      ),
    ),
    onClose: () => {
      handle.stop?.();
    },
  });
}

export async function runTask(task: Task): Promise<void> {
  const confirmed = await confirmDialog({
    title: "立即执行这个任务？",
    message: `会用「${task.name}」当前配置真实执行一次：发消息、点按钮都会真的发到 Telegram。手动执行不打乱原来的定时。`,
    confirmLabel: "立即执行",
  });
  if (!confirmed) return;
  openLiveRun(task);
}
