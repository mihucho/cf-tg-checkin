import type { BuildInfo, RuntimeBuildInfo, Settings, TaskSchedule, TaskStep, Target } from "@/app/types";

const pad2 = (value: number) => String(value).padStart(2, "0");

export function toMillis(value: unknown): number {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return 0;
  return number < 1e12 ? Math.round(number * 1000) : Math.round(number);
}

let serverOffset = 0;

export function setServerNow(value: unknown): void {
  const ms = toMillis(value);
  if (ms > 0) serverOffset = Date.now() - ms;
}

export function serverNow(): number {
  return Date.now() - serverOffset;
}

export function formatClock(ts: unknown = serverNow(), timezone: number | null = null): string {
  const parts = timeParts(toMillis(ts) || Date.now(), timezone);
  return `${pad2(parts.hour)}:${pad2(parts.minute)}:${pad2(parts.second)}`;
}

export function formatDateTime(ts: unknown, timezone: number | null = null): string {
  const ms = toMillis(ts);
  if (!ms) return "—";
  const parts = timeParts(ms, timezone);
  return `${parts.month}/${pad2(parts.day)} ${pad2(parts.hour)}:${pad2(parts.minute)}`;
}

export function formatFullTime(ts: unknown, timezone: number | null = null): string {
  const ms = toMillis(ts);
  if (!ms) return "—";
  const parts = timeParts(ms, timezone);
  return `${parts.year}/${parts.month}/${pad2(parts.day)} ${pad2(parts.hour)}:${pad2(parts.minute)}:${pad2(parts.second)}`;
}

function timeParts(ms: number, timezone: number | null) {
  const offset = Number(timezone);
  const shifted = Number.isFinite(offset) ? new Date(ms + offset * 3_600_000) : new Date(ms);
  if (Number.isFinite(offset)) {
    return {
      year: shifted.getUTCFullYear(),
      month: shifted.getUTCMonth() + 1,
      day: shifted.getUTCDate(),
      hour: shifted.getUTCHours(),
      minute: shifted.getUTCMinutes(),
      second: shifted.getUTCSeconds(),
    };
  }
  return {
    year: shifted.getFullYear(),
    month: shifted.getMonth() + 1,
    day: shifted.getDate(),
    hour: shifted.getHours(),
    minute: shifted.getMinutes(),
    second: shifted.getSeconds(),
  };
}

export function formatRelative(ts: unknown, now = serverNow()): string {
  const ms = toMillis(ts);
  if (!ms) return "—";
  const diff = now - ms;
  const future = diff < 0;
  const abs = Math.abs(diff);
  const units: Array<[number, string]> = [
    [86_400_000, "天"],
    [3_600_000, "小时"],
    [60_000, "分钟"],
  ];
  if (abs < 45_000) return future ? "即将" : "刚刚";
  for (const [unit, label] of units) {
    if (abs >= unit) {
      const count = Math.floor(abs / unit);
      return future ? `${count} ${label}后` : `${count} ${label}前`;
    }
  }
  return future ? "即将" : "刚刚";
}

export function formatCountdown(ms: number): string {
  if (!Number.isFinite(ms)) return "—";
  if (ms <= 0) return "已到期";
  const total = Math.floor(ms / 1000);
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (days > 0) return `${days} 天 ${pad2(hours)}:${pad2(minutes)}`;
  if (hours > 0) return `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}`;
  return `${pad2(minutes)}:${pad2(seconds)}`;
}

export function formatDurationWords(seconds: unknown): string {
  const value = Number(seconds);
  if (!Number.isFinite(value) || value <= 0) return "0 秒";
  if (value % 3600 === 0) return `${value / 3600} 小时`;
  if (value % 60 === 0) return `${value / 60} 分钟`;
  return `${value} 秒`;
}

export function describeSchedule(schedule: TaskSchedule | null | undefined): string {
  const value = schedule || {};
  const jitter = Number(value.jitterSeconds) > 0 ? ` · 抖动 ≤${formatDurationWords(value.jitterSeconds)}` : "";
  switch (value.kind) {
    case "daily":
      return `每天 ${value.time || "—"}${jitter}`;
    case "window":
      return `${value.time || "—"} – ${value.windowEnd || "—"} 内一次`;
    case "interval":
      return `每 ${value.intervalMinutes || "—"} 分钟${jitter}`;
    case "once":
      return `一次 · ${value.time || "—"}${jitter}`;
    default:
      return value.kind ? String(value.kind) : "—";
  }
}

export function truncate(value: unknown, max = 40): string {
  const text = String(value ?? "");
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function stepSummary(step: TaskStep | null | undefined): string {
  if (!step) return "—";
  switch (step.type) {
    case "text":
      return `文本「${truncate(step.text, 14)}」`;
    case "random":
      return `随机 ${Array.isArray(step.options) ? step.options.length : 0} 选 1`;
    case "click":
      return step.text
        ? `点击「${truncate(step.text, 14)}」`
        : `点击 [${step.row ?? "?"},${step.column ?? "?"}]`;
    case "number":
      return `数字 ${step.value ?? "—"}`;
    case "wait":
      return `等待 ${step.seconds ?? "—"}s`;
    case "branch": {
      const when = step.when || {};
      const then = step.then || {};
      const condition = when.contains
        ? `回复包含「${truncate(when.contains, 12)}」`
        : when.notContains
          ? `回复不包含「${truncate(when.notContains, 12)}」`
          : when.regex
            ? `回复匹配 /${truncate(when.regex, 16)}/`
            : when.buttonExists
              ? `按钮「${truncate(when.buttonExists, 12)}」`
              : "条件";
      const action =
        then.action === "stop-ok"
          ? "判成功并停止"
          : then.action === "stop-fail"
            ? "判失败并停止"
            : then.action === "click"
              ? then.text
                ? `点击「${truncate(then.text, 12)}」`
                : `点击 [${then.row ?? "?"},${then.column ?? "?"}]`
              : then.action === "send"
                ? `发送「${truncate(then.text, 12)}」`
                : then.action === "retry-task"
                  ? "稍后重试"
                  : then.action === "skip-next"
                    ? "跳过下一步"
                    : "动作";
      return `如果${condition}就${action}`;
    }
    default:
      return String(step.type || "—");
  }
}

export function describeSteps(steps: TaskStep[] | null | undefined): string {
  if (!Array.isArray(steps) || steps.length === 0) return "无动作";
  return steps.map(stepSummary).join(" → ");
}

const PEER_KIND_LABEL: Record<string, string> = {
  bot: "机器人",
  group: "群组",
  channel: "频道",
  user: "用户",
};

export function peerKindLabel(peerKind: string | null | undefined): string {
  return peerKind ? PEER_KIND_LABEL[peerKind] || "" : "";
}

export function targetLabel(target: Target | null | undefined): string {
  if (!target) return "—";
  const username = target.username ? String(target.username) : "";
  const handle = username ? `@${username}` : "";
  const rawTitle = target.title ? String(target.title) : "";
  const title = rawTitle && rawTitle.replace(/^@/, "") !== username ? rawTitle : "";
  if (title) return handle ? `${title} · ${handle}` : title;
  if (handle) return handle;
  if (target.id) return String(target.id);
  return "—";
}

export function formatBuild(info: BuildInfo | null | undefined): string {
  if (!info) return "未知";
  const parts: string[] = [];
  if (info.version) parts.push(`v${info.version}`);
  if (info.commit) parts.push(info.commit);
  if (info.buildId && info.buildId !== "dev") {
    parts.push(String(info.buildId).replace("T", " ").replace("Z", " UTC"));
  }
  return parts.length ? parts.join(" · ") : "dev";
}

export function describeNodeBuild(
  page: BuildInfo | null | undefined,
  node: RuntimeBuildInfo | null | undefined,
): { text: string; muted: boolean } {
  if (!node) return { text: "执行节点状态未知", muted: true };
  if (!page) return { text: "执行节点已连接", muted: true };

  const versionSame = !page.version || !node.version || page.version === node.version;
  const commitSame = !page.commit || !node.commit || page.commit === node.commit;
  if (versionSame && commitSame) return { text: "执行节点已同步", muted: true };

  const pageAt = Date.parse(page.buildId || "");
  const nodeAt = Date.parse(node.buildId || "");
  if (Number.isFinite(pageAt) && Number.isFinite(nodeAt)) {
    if (nodeAt > pageAt) return { text: "执行节点构建比页面新，请刷新页面", muted: false };
    if (pageAt - nodeAt > 5 * 60_000) return { text: "执行节点仍是旧构建，请重新部署", muted: false };
  }

  const from = node.version ? `v${node.version}` : "旧构建";
  const to = page.version ? `v${page.version}` : "新构建";
  return { text: `执行节点正在切换（${from} → ${to}）…`, muted: false };
}

export function timezoneOffset(settings?: Settings | null): number {
  const value = Number(settings?.timezone);
  return Number.isFinite(value) ? value : 8;
}

export function controlChatLabel(settings?: Settings | null): string {
  const chat = settings?.controlChat;
  if (!chat || chat === "self") return "收藏夹";
  return String(chat);
}
