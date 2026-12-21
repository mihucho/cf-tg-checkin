import { api } from "@/app/api";
import type { HookChannel, HookDelivery, Target } from "@/app/types";

export interface HookChannelCreateInput {
  name: string;
  target: Target;
  threadId: number | null;
  template: string;
  enabled: boolean;
  ratePerMinute: number;
  ratePerDay: number;
  hmacSecret?: string;
}

export interface HookCredentials {
  channel: HookChannel;
  token: string;
}

export async function fetchHookChannels(): Promise<HookChannel[]> {
  const res = await api<{ channels?: HookChannel[] }>("/api/hooks");
  return Array.isArray(res.channels) ? res.channels : [];
}

export async function fetchHookDetail(id: string): Promise<{ channel: HookChannel; deliveries: HookDelivery[] }> {
  const res = await api<{ channel?: HookChannel; deliveries?: HookDelivery[] }>(`/api/hooks/${encodeURIComponent(id)}`);
  if (!res.channel) throw new Error("通道不存在");
  return { channel: res.channel, deliveries: Array.isArray(res.deliveries) ? res.deliveries : [] };
}

export async function createHookChannel(input: HookChannelCreateInput): Promise<HookCredentials> {
  return api<HookCredentials>("/api/hooks", { method: "POST", body: input });
}

export async function updateHookChannel(id: string, patch: Record<string, unknown>): Promise<HookChannel> {
  const res = await api<{ channel: HookChannel }>(`/api/hooks/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: patch,
  });
  return res.channel;
}

export async function deleteHookChannel(id: string): Promise<void> {
  await api(`/api/hooks/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function rotateHookToken(id: string): Promise<HookCredentials> {
  return api<HookCredentials>(`/api/hooks/${encodeURIComponent(id)}/rotate`, { method: "POST" });
}

export async function testHookChannel(id: string): Promise<void> {
  await api(`/api/hooks/${encodeURIComponent(id)}/test`, { method: "POST" });
}

/** 入站地址：当前站点 + /api/hook/<通道 id> */
export function hookUrl(id: string): string {
  const origin = typeof window === "undefined" ? "" : window.location.origin;
  return `${origin}/api/hook/${id}`;
}

/** 解析新目标后的话题 ID：输入里带 `#话题` 时覆盖旧值，否则保留原值 */
export function resolveHookThreadId(previousThreadId: string, rawQuery: string): string {
  const match = /#(\d{1,12})$/.exec(String(rawQuery ?? "").trim());
  return match ? (match[1] ?? "") : previousThreadId;
}

/** 投递记录次数文案：attempts 含首次失败，按状态区分失败次数与已重试次数 */
export function hookDeliveryAttemptLabel(item: Pick<HookDelivery, "status" | "attempts">): string | null {
  const attempts =
    typeof item.attempts === "number" && Number.isFinite(item.attempts)
      ? Math.max(0, Math.floor(item.attempts))
      : 0;
  if (attempts <= 0) return null;
  if (item.status === "failed") return `失败 ${attempts} 次`;
  if (item.status === "sent") return `已重试 ${attempts} 次`;
  const retries = Math.max(0, attempts - 1);
  return retries > 0 ? `已重试 ${retries} 次` : `失败 ${attempts} 次`;
}

/** 生成可直接复制的一次性 curl 示例 */
export function buildHookCurl(url: string, token: string): string {
  const body = JSON.stringify({
    title: "构建失败",
    body: "main 分支 CI 红了",
    url: "https://example.com/build/123",
  });
  return [
    `curl -X POST "${url}" \\`,
    `  -H "Authorization: Bearer ${token}" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -d '${body}'`,
  ].join("\n");
}
