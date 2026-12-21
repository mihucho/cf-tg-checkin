/** 关键词监控前端 API：列表、增删改、试运行、立即运行与命中记录 */
import { api } from "@/app/api";
import type { Monitor, MonitorHit, MonitorTestResponse, Target } from "@/app/types";

export interface MonitorPayload {
  name: string;
  source: Target;
  include: string[];
  exclude: string[];
  matchMode: "any" | "all";
  useRegex: boolean;
  forwardTo: "self" | Target;
  notify: boolean;
  pollMinutes: number;
  quietHours: { start: number; end: number } | null;
  dailyCap: number;
  enabled: boolean;
}

export interface MonitorRunResult {
  processed?: number;
  hits?: number;
  forwarded?: number;
  uncertain?: number;
  baseline?: boolean;
  paused?: boolean;
  flooded?: boolean;
}

export async function fetchMonitors(): Promise<{ monitors: Monitor[]; limit: number }> {
  const res = await api<{ monitors?: Monitor[]; limit?: number }>("/api/monitors");
  return {
    monitors: Array.isArray(res.monitors) ? res.monitors : [],
    limit: typeof res.limit === "number" ? res.limit : 10,
  };
}

export async function createMonitor(payload: MonitorPayload): Promise<Monitor> {
  const res = await api<{ monitor?: Monitor }>("/api/monitors", { method: "POST", body: payload });
  if (!res.monitor) throw new Error("创建监控失败");
  return res.monitor;
}

export async function updateMonitor(id: number, patch: Partial<MonitorPayload>): Promise<Monitor> {
  const res = await api<{ monitor?: Monitor }>(`/api/monitors/${encodeURIComponent(String(id))}`, {
    method: "PATCH",
    body: patch,
  });
  if (!res.monitor) throw new Error("保存监控失败");
  return res.monitor;
}

export async function deleteMonitor(id: number): Promise<void> {
  await api(`/api/monitors/${encodeURIComponent(String(id))}`, { method: "DELETE" });
}

export async function runMonitor(id: number): Promise<{ ok?: boolean; result?: MonitorRunResult; monitor?: Monitor }> {
  return api(`/api/monitors/${encodeURIComponent(String(id))}/run`, { method: "POST" });
}

export async function testMonitor(
  input: Partial<MonitorPayload> & { monitorId?: number },
): Promise<MonitorTestResponse> {
  return api<MonitorTestResponse>("/api/monitors/test", { method: "POST", body: input });
}

export async function fetchMonitorHits(
  id: number,
  limit = 50,
): Promise<{ monitor?: Monitor; hits: MonitorHit[] }> {
  const res = await api<{ monitor?: Monitor; hits?: MonitorHit[] }>(
    `/api/monitors/${encodeURIComponent(String(id))}/hits?limit=${limit}`,
  );
  return { monitor: res.monitor, hits: Array.isArray(res.hits) ? res.hits : [] };
}

export async function forwardMonitorHit(
  monitorId: number,
  hitId: number,
): Promise<{ ok?: boolean; hit?: MonitorHit; monitor?: Monitor }> {
  return api(`/api/monitors/${encodeURIComponent(String(monitorId))}/hits/${encodeURIComponent(String(hitId))}/forward`, {
    method: "POST",
  });
}

export async function ignoreMonitorHit(
  monitorId: number,
  hitId: number,
): Promise<{ ok?: boolean; hit?: MonitorHit }> {
  return api(`/api/monitors/${encodeURIComponent(String(monitorId))}/hits/${encodeURIComponent(String(hitId))}/ignore`, {
    method: "POST",
  });
}
