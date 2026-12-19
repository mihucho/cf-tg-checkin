/** 设置对外输出时的脱敏（纯函数，便于测试） */
import type { AgentState, LogEntry, Settings, Task } from "./types";
import { maskWebhookUrl } from "./notify/webhook";

/**
 * 管理员 ID 是否应该自动填成"当前登录账号"。
 * 只在「从没设置过」时填一次 —— 用户后来手动清空（或改成别的账号）就不再覆盖。
 */
export function shouldAutoFillAdminId(options: {
  adminUserId?: string | null;
  meId?: string | null;
  alreadyAutoFilled?: boolean;
}): boolean {
  if (options.adminUserId && options.adminUserId.trim()) return false;
  if (!options.meId) return false;
  if (options.alreadyAutoFilled) return false;
  return true;
}

/** 脱敏统一用固定 4 个星号（不泄露原始长度）：`7629****4acd` */
export function maskValue(value: string | number | null | undefined, keep = 4): string {
  const text = String(value ?? "").trim();
  if (!text) return "";
  if (text.length <= keep * 2) return `${text.slice(0, 1)}****`;
  return `${text.slice(0, keep)}****${text.slice(-keep)}`;
}

/** 手机号脱敏：+861****0000（保留国家码前缀和末 4 位） */
export function maskPhone(phone: string | null | undefined): string {
  const text = String(phone ?? "").trim();
  if (!text) return "";
  if (text.length <= 8) return "***";
  return `${text.slice(0, 4)}****${text.slice(-4)}`;
}

/** 敏感值（Turnstile Secret、Webhook 加签密钥）永远不回传，只给"已配置"的布尔标记 */
export function redactSettings(settings: Settings): Settings {
  return {
    ...settings,
    turnstileSecretKey: "",
    turnstileSecretConfigured: Boolean(settings.turnstileSecretKey),
    notifyWebhookSecret: "",
    notifyWebhookSecretConfigured: Boolean(settings.notifyWebhookSecret),
  };
}

/**
 * 设置对外脱敏：所有响应（`/api/state`、`/api/settings`）都走这里，
 * 避免"保存成功后顺手把原始 Webhook 地址回显一遍"。
 */
export function redactSettingsForClient(settings: Settings): Settings {
  return {
    // 先走一遍 redactSettings（隐藏 Turnstile/加签密钥）
    ...redactSettings(settings),
    notifyWebhook: maskWebhookUrl(settings.notifyWebhook ?? ""),
    notifyWebhookConfigured: Boolean((settings.notifyWebhook ?? "").trim()),
    // 管理员 ID 本质是"自己的账号 id"，和 me.id 一样脱敏
    adminUserId: maskValue(settings.adminUserId, 3),
    adminUserIdConfigured: Boolean((settings.adminUserId ?? "").trim()),
  };
}

/** 去掉目标的 access_hash（不该回给浏览器的会话元数据） */
export function redactTarget<T extends { accessHash?: string }>(target: T): T {
  if (!target || !target.accessHash) return target;
  const { accessHash: _hidden, ...rest } = target;
  return rest as T;
}

/** 历史文本里可能落过完整目标 JSON（含 accessHash）：统一擦除 */
export function scrubSensitiveText(value: string | null | undefined): string | null {
  return typeof value === "string" ? value.replace(/"accessHash"\s*:\s*"[^"]*"/g, '"accessHash":"***"') : null;
}

/** 任务对外输出：去掉主目标与附加目标的 access_hash，并擦除历史 lastDetail / lastMessage 里的 hash */
export function redactTask(task: Task): Task {
  const redacted: Task = {
    ...task,
    target: redactTarget(task.target),
    ...(task.targets ? { targets: task.targets.map((item) => redactTarget(item)) } : {}),
  };
  if (typeof task.lastDetail === "string") redacted.lastDetail = scrubSensitiveText(task.lastDetail);
  if (typeof task.lastMessage === "string") redacted.lastMessage = scrubSensitiveText(task.lastMessage);
  return redacted;
}

/** 历史日志里可能落过完整目标 JSON（含 accessHash）：所有日志读取出口统一擦除 */
export function redactLog(log: LogEntry): LogEntry {
  return { ...log, message: scrubSensitiveText(log.message) ?? "", detail: scrubSensitiveText(log.detail) };
}

/**
 * `/api/state` 对外脱敏。
 *
 * 前端真正需要的都在：任务、日志、状态、以及"有没有配"的布尔标记。
 * 这些不该回给浏览器的：手机号、自己的账号 id、api_id、目标 access_hash、
 * Webhook 地址（里面带着 access_token / key）。
 */
export function redactState(state: AgentState): AgentState {
  const account = state.account;
  const settings = state.settings;
  const lastTriggerEvent = state.runtime?.lastTriggerEvent
    ? {
        ...state.runtime.lastTriggerEvent,
        ...(typeof state.runtime.lastTriggerEvent.detail === "string"
          ? { detail: scrubSensitiveText(state.runtime.lastTriggerEvent.detail) }
          : {}),
      }
    : state.runtime?.lastTriggerEvent;
  const runtime =
    state.runtime === undefined
      ? undefined
      : { ...state.runtime, ...(lastTriggerEvent ? { lastTriggerEvent } : {}) };

  return {
    ...state,
    account: {
      ...account,
      apiId: account.apiId ? maskValue(account.apiId) : null,
      phone: account.phone ? maskPhone(account.phone) : account.phone,
      me: account.me ? { ...account.me, id: maskValue(account.me.id, 3) } : account.me,
      pendingLogin: account.pendingLogin
        ? { ...account.pendingLogin, phone: maskPhone(account.pendingLogin.phone) }
        : account.pendingLogin,
      lastError: typeof account.lastError === "string" ? scrubSensitiveText(account.lastError) : account.lastError,
    },
    settings: redactSettingsForClient(settings),
    tasks: state.tasks.map((task) => redactTask(task)),
    logs: state.logs.map((log) => redactLog(log)),
    ...(runtime !== undefined ? { runtime } : {}),
  };
}

/**
 * 这些设置变化会影响 DO alarm 调度：触发器开关/轮询间隔、通知通道可用性与日报/周报时间。
 * 保存后需要重新 scheduleNextAlarm，否则例如「失败后关闭通道 → 重开通道」当天不会补发。
 */
export function affectsAlarmSchedule(before: Settings, after: Settings): boolean {
  return (
    before.triggerEnabled !== after.triggerEnabled ||
    before.pollSeconds !== after.pollSeconds ||
    before.notifyOnFailure !== after.notifyOnFailure ||
    before.notifyWebhook !== after.notifyWebhook ||
    before.notifyWebhookKind !== after.notifyWebhookKind ||
    before.notifyWebhookSecret !== after.notifyWebhookSecret ||
    JSON.stringify(before.notifyEvents ?? []) !== JSON.stringify(after.notifyEvents ?? []) ||
    before.digestHour !== after.digestHour ||
    before.digestWeekday !== after.digestWeekday ||
    before.weeklyHour !== after.weeklyHour ||
    before.timezone !== after.timezone
  );
}
