/**
 * 通知类型目录（唯一来源）。
 *
 * 这里是「哪些事件可以通知」的定义，服务端校验和前端选项都读它
 * （前端通过 /api/state 的 notifyCatalog 拿到，避免两边各写一份对不上）。
 */

export const NOTIFY_EVENT_IDS = [
  "run_failed",
  "run_success",
  "run_recovered",
  "auto_paused",
  "connection_error",
  "session_expired",
  "login_failed",
  "daily_digest",
  "weekly_digest",
  "storage_warning",
  "success_rate_low",
  "metric_changed",
  "metric_threshold",
  "monitor_hit",
] as const;

export type NotifyEventId = (typeof NOTIFY_EVENT_IDS)[number];

/** 通知语气级别：各渠道据此选择标题颜色 / 卡片模板 */
export type NotifyTone = "danger" | "warning" | "success" | "info";

export interface NotifyEventMeta {
  id: NotifyEventId;
  label: string;
  hint: string;
  tone: NotifyTone;
  /** 默认为开：用户不改设置也能收到最关键的那几条 */
  defaultOn?: boolean;
  /** 会被节流成「同类 1 小时内最多一条」 */
  throttled?: boolean;
  /** 覆盖默认节流窗口（分钟）；不写就是 60 分钟 */
  throttleMinutes?: number;
  /** 这是一条「出问题」的通知：通用 Webhook 包体里的 ok 字段用 false */
  failure?: boolean;
}

export const NOTIFY_EVENTS: NotifyEventMeta[] = [
  {
    id: "run_failed",
    tone: "danger",
    label: "执行失败",
    hint: "某个任务跑失败了（同一任务 1 小时内最多一条）",
    defaultOn: true,
    throttled: true,
    failure: true,
  },
  {
    id: "auto_paused",
    tone: "danger",
    label: "连续失败自动暂停",
    hint: "连续失败达到阈值、任务被自动停用时",
    defaultOn: true,
    failure: true,
  },
  {
    id: "run_recovered",
    tone: "success",
    label: "失败后恢复",
    hint: "之前连续失败、这次终于成功时（只在恢复那一次发）",
  },
  {
    id: "session_expired",
    tone: "danger",
    label: "会话过期",
    hint: "Telegram 登录失效，需要到「账号」页重新登录",
    defaultOn: true,
    throttled: true,
    failure: true,
  },
  {
    id: "connection_error",
    tone: "danger",
    label: "连接异常",
    hint: "连不上 Telegram（网络/机房问题），整批任务都没跑成",
    defaultOn: true,
    throttled: true,
    failure: true,
  },
  {
    id: "login_failed",
    tone: "danger",
    label: "登录失败",
    hint: "有人多次输错管理界面口令（被临时锁定时提醒，1 小时最多一次）",
    throttled: true,
    failure: true,
  },
  {
    id: "run_success",
    tone: "success",
    label: "执行成功",
    hint: "每次任务成功都提醒（任务多的话会很吵，默认关闭）",
  },
  {
    id: "daily_digest",
    tone: "info",
    label: "日报",
    hint: "每天固定时间汇总当天成功/失败次数与失败任务",
    defaultOn: true,
  },
  {
    id: "weekly_digest",
    tone: "info",
    label: "周报",
    hint: "每周固定时间：本周 vs 上周对比 + 失败最多的任务",
  },
  {
    id: "storage_warning",
    tone: "danger",
    label: "存储告警",
    hint: "Durable Object 存储用量超过设定阈值时提醒（每天最多一次）",
    throttled: true,
    throttleMinutes: 24 * 60,
    failure: true,
  },
  {
    id: "success_rate_low",
    tone: "danger",
    label: "成功率告警",
    hint: "某任务最近 7 天成功率低于阈值时提醒（每个任务每天最多一条）",
    throttled: true,
    throttleMinutes: 24 * 60,
    failure: true,
  },
  {
    id: "metric_changed",
    tone: "warning",
    label: "指标变化",
    hint: "提取规则开启变化告警且数值变化时提醒（同一规则 1 小时最多一条）",
    throttled: true,
  },
  {
    id: "metric_threshold",
    tone: "danger",
    label: "指标阈值告警",
    hint: "提取数值超过上限或低于下限时提醒（同一规则 1 小时最多一条）",
    throttled: true,
    failure: true,
  },
  {
    id: "monitor_hit",
    tone: "info",
    label: "监控命中",
    hint: "关键词监控命中并转发时提醒（同一监控 1 小时最多一条）",
    defaultOn: true,
    throttled: true,
  },
];

export function isNotifyEventId(value: unknown): value is NotifyEventId {
  return typeof value === "string" && (NOTIFY_EVENT_IDS as readonly string[]).includes(value);
}

/** 默认开启的那些（老部署升级上来也能收到最关键的通知） */
export function defaultNotifyEvents(): NotifyEventId[] {
  return NOTIFY_EVENTS.filter((item) => item.defaultOn).map((item) => item.id);
}

/** 规范化用户传入的数组：只留认识的 id，去重，保持目录顺序 */
export function normalizeNotifyEvents(value: unknown): NotifyEventId[] {
  const source = Array.isArray(value) ? value : [];
  const chosen = new Set(source.filter(isNotifyEventId));
  return NOTIFY_EVENTS.filter((item) => chosen.has(item.id)).map((item) => item.id);
}

export function notifyEventMeta(id: NotifyEventId): NotifyEventMeta {
  return NOTIFY_EVENTS.find((item) => item.id === id) ?? NOTIFY_EVENTS[0];
}

/** 事件对应的语气级别（单一来源） */
export function notifyEventTone(id: NotifyEventId): NotifyTone {
  return notifyEventMeta(id).tone;
}

/** 某个事件是否需要在推送前做「同类节流」 */
export function isThrottledEvent(id: NotifyEventId): boolean {
  return Boolean(notifyEventMeta(id).throttled);
}

/** 节流窗口（毫秒）：默认 1 小时；存储/成功率告警按文案承诺是每天一次 */
export function throttleWindowMs(id: NotifyEventId): number {
  const minutes = notifyEventMeta(id).throttleMinutes ?? 60;
  return Math.max(1, minutes) * 60_000;
}

/** 这条通知是否属于「出问题」（通用 Webhook 的 ok 字段用 false） */
export function isFailureEvent(id: NotifyEventId): boolean {
  return Boolean(notifyEventMeta(id).failure);
}

/**
 * 通知节流键：`notify:<事件>:<主体键或任务 id 或 global>:at`。
 * metric 告警等按主体键（如 `task:<id>:rule:<id>`）独立节流，互不压制。
 */
export function notifyThrottleKey(
  type: NotifyEventId,
  subject: string | number | null | undefined,
): string {
  return `notify:${type}:${subject ?? "global"}:at`;
}

/** 节流窗口内是否还要压住这条通知 */
export function isThrottleActive(lastAt: number, now: number, type: NotifyEventId): boolean {
  return lastAt > 0 && now - lastAt < throttleWindowMs(type);
}

/**
 * 「执行失败」通知的正文：失败原因（最多 300 字）；
 * 有机器人回复时附上回复原文（最多 500 字），不翻日志也能看到对方回了什么。
 */
export function failureNoticeText(reason: string, replyFullText?: string | null): string {
  const base = String(reason ?? "").slice(0, 300);
  const reply = String(replyFullText ?? "").trim();
  if (!reply) return base;
  const clipped = reply.length > 500 ? `${reply.slice(0, 500)}…` : reply;
  return `${base}\n机器人回复：${clipped}`;
}
