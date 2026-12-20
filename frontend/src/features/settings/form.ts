import type { Settings } from "@/app/types";

export interface SettingsFormState {
  timezone: string;
  stepPollSeconds: string;
  stepWaitSeconds: string;
  cleanupPrevious: boolean;
  triggerEnabled: boolean;
  controlChat: string;
  pollSeconds: string;
  triggerPrefix: string;
  adminUserId: string;
  clearAdminUserId: boolean;
  defaultTarget: string;
  notifyOnFailure: boolean;
  notifyEvents: string[];
  digestHour: string;
  digestWeekday: string;
  weeklyHour: string;
  storageWarnPercent: string;
  successRateThreshold: string;
  notifyWebhookKind: string;
  notifyWebhookToken: string;
  notifyWebhook: string;
  notifyWebhookSecret: string;
  clearNotifyWebhookSecret: boolean;
  clearNotifyWebhook: boolean;
  turnstileSiteKey: string;
  turnstileSecretKey: string;
  clearTurnstileSecret: boolean;
}

/** 从服务端设置构造表单草稿（密钥类字段留空，回显只放 placeholder） */
export function buildFormState(settings: Settings = {}): SettingsFormState {
  return {
    timezone: String(settings.timezone ?? 8),
    stepPollSeconds: String(settings.stepPollSeconds ?? 3),
    stepWaitSeconds: String(settings.stepWaitSeconds ?? 30),
    cleanupPrevious: settings.cleanupPrevious !== false,
    triggerEnabled: Boolean(settings.triggerEnabled),
    controlChat: settings.controlChat ?? "self",
    pollSeconds: String(settings.pollSeconds ?? 60),
    triggerPrefix: settings.triggerPrefix ?? "",
    adminUserId: "",
    clearAdminUserId: false,
    defaultTarget: settings.defaultTarget ?? "",
    notifyOnFailure: settings.notifyOnFailure !== false,
    notifyEvents: Array.isArray(settings.notifyEvents) ? [...settings.notifyEvents] : [],
    digestHour: String(settings.digestHour ?? 22),
    digestWeekday: String(settings.digestWeekday ?? 0),
    weeklyHour: String(settings.weeklyHour ?? 22),
    storageWarnPercent: String(settings.storageWarnPercent ?? 70),
    successRateThreshold: String(settings.successRateThreshold ?? 80),
    notifyWebhookKind: settings.notifyWebhookKind || "generic",
    notifyWebhookToken: "",
    notifyWebhook: "",
    notifyWebhookSecret: "",
    clearNotifyWebhookSecret: false,
    clearNotifyWebhook: false,
    turnstileSiteKey: settings.turnstileSiteKey ?? "",
    turnstileSecretKey: "",
    clearTurnstileSecret: false,
  };
}

export interface SettingsPayloadResult {
  error?: string;
  body?: Record<string, unknown>;
}

/** 校验四个数值范围并按旧版口径组装保存请求体 */
export function validateAndBuildPayload(form: SettingsFormState): SettingsPayloadResult {
  const timezone = Number(form.timezone);
  const pollSeconds = Number(form.pollSeconds);
  const stepPollSeconds = Number(form.stepPollSeconds);
  const stepWaitSeconds = Number(form.stepWaitSeconds);

  if (!Number.isFinite(timezone) || timezone < -12 || timezone > 14) {
    return { error: "时区偏移需要在 -12 到 14 之间" };
  }
  if (!Number.isFinite(pollSeconds) || pollSeconds < 15 || pollSeconds > 3600) {
    return { error: "检查间隔需要在 15–3600 秒之间" };
  }
  if (!Number.isFinite(stepPollSeconds) || stepPollSeconds < 1 || stepPollSeconds > 30) {
    return { error: "按钮检查间隔需要在 1–30 秒之间" };
  }
  if (!Number.isFinite(stepWaitSeconds) || stepWaitSeconds < 5 || stepWaitSeconds > 300) {
    return { error: "等按钮的时间需要在 5–300 秒之间" };
  }

  const adminUserId = form.adminUserId.trim();
  const kind = form.notifyWebhookKind || "generic";
  const webhookToken = form.notifyWebhookToken.trim();

  const body: Record<string, unknown> = {
    timezone,
    pollSeconds,
    triggerEnabled: form.triggerEnabled,
    controlChat: form.controlChat.trim() || "self",
    ...(adminUserId ? { adminUserId } : {}),
    ...(form.clearAdminUserId ? { clearAdminUserId: true } : {}),
    defaultTarget: form.defaultTarget.trim(),
    stepPollSeconds,
    stepWaitSeconds,
    cleanupPrevious: form.cleanupPrevious,
    triggerPrefix: form.triggerPrefix.trim(),
    notifyOnFailure: form.notifyOnFailure,
    ...(kind === "generic"
      ? { notifyWebhook: form.notifyWebhook.trim() }
      : webhookToken
        ? { notifyWebhookToken: webhookToken }
        : {}),
    ...(form.clearNotifyWebhook ? { clearNotifyWebhook: true } : {}),
    notifyWebhookKind: kind,
    notifyEvents: [...form.notifyEvents],
    digestHour: Number(form.digestHour || 22),
    digestWeekday: Number(form.digestWeekday || 0),
    weeklyHour: Number(form.weeklyHour || 22),
    storageWarnPercent: Number(form.storageWarnPercent || 0),
    successRateThreshold: Number(form.successRateThreshold || 0),
    turnstileSiteKey: form.turnstileSiteKey.trim(),
  };
  // 密钥留空表示"不修改"，填了才提交；勾选「清除」则显式清空
  const turnstileSecret = form.turnstileSecretKey.trim();
  if (turnstileSecret) body.turnstileSecretKey = turnstileSecret;
  if (form.clearTurnstileSecret) body.clearTurnstileSecret = true;
  const webhookSecret = form.notifyWebhookSecret.trim();
  if (webhookSecret) body.notifyWebhookSecret = webhookSecret;
  if (form.clearNotifyWebhookSecret) body.clearNotifyWebhookSecret = true;

  return { body };
}

/** 「发送测试通知」带上的表单当前值（不用先保存） */
export function buildNotifyOverlay(form: SettingsFormState): Record<string, unknown> {
  const kind = form.notifyWebhookKind || "generic";
  const token = form.notifyWebhookToken.trim();
  const overlay: Record<string, unknown> = {
    notifyWebhookKind: kind,
    ...(kind === "generic" || !kind
      ? { notifyWebhook: form.notifyWebhook.trim() }
      : token
        ? { notifyWebhookToken: token }
        : {}),
    notifyOnFailure: form.notifyOnFailure,
    notifyEvents: [...form.notifyEvents],
  };
  const secret = form.notifyWebhookSecret.trim();
  if (secret) overlay.notifyWebhookSecret = secret;
  return overlay;
}
