import { api } from "@/app/api";
import { activeTaskGroup, refreshState } from "@/app/actions";
import { toast } from "@/app/feedback";
import { setState } from "@/app/store";
import type { Task, TriggerParsedTask } from "@/app/types";
import { SETTINGS_TAB_KEY } from "./constants";

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

/** 读取上次停留的设置分组（默认 schedule） */
export function storedSettingsTab(): string {
  try {
    return localStorage.getItem(SETTINGS_TAB_KEY) || "schedule";
  } catch {
    return "schedule";
  }
}

/** 记住当前设置分组 */
export function storeSettingsTab(id: string): void {
  try {
    localStorage.setItem(SETTINGS_TAB_KEY, id);
  } catch {
    /* 隐私模式忽略 */
  }
}

/**
 * 保存设置：成功后清掉下一次登录页要重读的 Turnstile site key，并刷新状态。
 * 失败时抛出原始错误，由调用方展示。
 */
export async function saveSettings(body: Record<string, unknown>): Promise<void> {
  await api("/api/settings", { method: "POST", body });
  setState((current) => {
    const session = current.session;
    if (!session) return { turnstileSiteKey: null, turnstileWidget: null };
    const { turnstileSiteKey: _removed, ...rest } = session;
    return { session: rest, turnstileSiteKey: null, turnstileWidget: null };
  });
  toast("设置已保存", { kind: "ok" });
  await refreshState({ silent: true });
}

/** 指令试算：返回解析结果（失败也以 { ok: false, error } 返回） */
export async function parseTriggerText(text: string): Promise<TriggerParsedTask> {
  try {
    const res = await api<TriggerParsedTask>("/api/trigger/parse", {
      method: "POST",
      body: { text },
    });
    return res && typeof res === "object" ? res : { ok: false, error: "没有拿到结果，请再试一次" };
  } catch (error) {
    return { ok: false, error: errorMessage(error, "解析失败") };
  }
}

/** 用试算出来的任务创建新任务（未写 #group 时落到当前选中分组） */
export async function createTaskFromParsed(task: Task): Promise<void> {
  // 指令里没写 #group 时，落到当前选中的分组（「未分组」不写 group）
  const key = activeTaskGroup();
  const group = !key || key === "__ungrouped" ? "" : key;
  const body = group && !String(task.group ?? "").trim() ? { ...task, group } : task;
  try {
    const created = await api<{ task: { id: number } }>("/api/tasks", { method: "POST", body });
    toast(`已创建任务 #${created.task.id}`, { kind: "ok" });
    await refreshState({ silent: true });
  } catch (error) {
    toast(errorMessage(error, "创建失败（可能已存在相同任务）"), { kind: "error" });
  }
}

export interface NotifyTestLine {
  kind: "ok" | "error" | "muted";
  text: string;
}

type NotifyTestOutcome = { lines: NotifyTestLine[] } | { errorMessage: string };

interface NotifyTestResponse {
  result?: {
    telegram?: { ok?: boolean; error?: string; skipped?: boolean };
    webhook?: { ok?: boolean; kind?: string; error?: string; skipped?: boolean; target?: string };
  };
}

/** 发送测试通知：把 Telegram 私聊与 Webhook 两个通道的真实结果整理成行 */
export async function sendTestNotification(overlay: Record<string, unknown>): Promise<NotifyTestOutcome> {
  try {
    const res = await api<NotifyTestResponse>("/api/notify/test", {
      method: "POST",
      body: overlay,
    });
    const result = res?.result || {};
    const lines: NotifyTestLine[] = [];

    const telegram = result.telegram || {};
    if (telegram.ok) lines.push({ kind: "ok", text: "Telegram 私聊：已发送" });
    else lines.push({ kind: "error", text: `Telegram 私聊：${telegram.error || "发送失败"}` });

    const webhook = result.webhook || {};
    const channelLabels: Record<string, string> = {
      dingtalk: "钉钉",
      wecom: "企业微信",
      feishu: "飞书",
      bark: "Bark",
      serverchan: "Server酱",
      pushplus: "PushPlus",
      generic: "通用 JSON",
    };
    const channel = (webhook.kind && channelLabels[webhook.kind]) || webhook.kind || "Webhook";
    if (webhook.ok) lines.push({ kind: "ok", text: `${channel}：已发送` });
    else if (webhook.skipped) lines.push({ kind: "muted", text: `${channel}：${webhook.error || "未配置"}（跳过）` });
    else lines.push({ kind: "error", text: `${channel}：${webhook.error || "推送失败"}` });
    if (webhook.target) lines.push({ kind: "muted", text: `推送地址：${webhook.target}` });

    const anyOk = lines.some((line) => line.kind === "ok");
    toast(anyOk ? "测试通知已发送" : "测试通知没发出去，看下面的原因", {
      kind: anyOk ? "ok" : "error",
    });
    return { lines };
  } catch (error) {
    const raw = error instanceof Error ? error.message : "";
    toast(raw || "测试失败", { kind: "error" });
    return { errorMessage: raw || "请求失败" };
  }
}

