/**
 * 模板库前端读写路径：统一走 /api/templates*（我的模板、内置目录、导入、套用、从任务生成）。
 *
 * 读写结果缓存在模块级外部 store 里，模板页、编辑器模板 chips、任务卡片菜单共用；
 * 写入后 refreshTemplateLibrary(true) 刷新。
 */
import { useSyncExternalStore } from "react";
import { api } from "@/app/api";
import type { Task, TemplateImportPreview, TemplatePackage } from "@/app/types";

export interface TemplateLibraryState {
  mine: TemplatePackage[];
  catalog: TemplatePackage[];
  limit: number;
  loading: boolean;
  loaded: boolean;
  error: string | null;
}

let snapshot: TemplateLibraryState = {
  mine: [],
  catalog: [],
  limit: 50,
  loading: false,
  loaded: false,
  error: null,
};

const listeners = new Set<() => void>();
let refreshTask: Promise<void> | null = null;
let queuedForce = false;
let queuedWaiters: Array<() => void> = [];
let cacheEpoch = 0;

function emit(next: TemplateLibraryState): void {
  snapshot = next;
  for (const listener of listeners) listener();
}

function resolveQueuedWaiters(): void {
  const waiters = queuedWaiters;
  queuedWaiters = [];
  for (const resolve of waiters) resolve();
}

async function loadTemplateLibraryOnce(taskEpoch: number): Promise<void> {
  if (taskEpoch !== cacheEpoch) return;
  emit({ ...snapshot, loading: true, error: null });
  try {
    const [mineRes, catalogRes] = await Promise.all([
      api<{ templates?: TemplatePackage[]; limit?: number }>("/api/templates"),
      api<{ templates?: TemplatePackage[] }>("/api/templates/catalog"),
    ]);
    if (taskEpoch !== cacheEpoch) return;
    emit({
      mine: Array.isArray(mineRes?.templates) ? mineRes.templates : [],
      catalog: Array.isArray(catalogRes?.templates) ? catalogRes.templates : [],
      limit: typeof mineRes?.limit === "number" ? mineRes.limit : 50,
      loading: false,
      loaded: true,
      error: null,
    });
  } catch (error) {
    if (taskEpoch !== cacheEpoch) return;
    emit({
      ...snapshot,
      loading: false,
      loaded: true,
      error: error instanceof Error && error.message ? error.message : "读取模板失败",
    });
  }
}

export function subscribeTemplateLibrary(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getTemplateLibrary(): TemplateLibraryState {
  return snapshot;
}

export function useTemplateLibrary(): TemplateLibraryState {
  return useSyncExternalStore(subscribeTemplateLibrary, getTemplateLibrary, getTemplateLibrary);
}

/**
 * 拉取内置目录与我的模板；force=false 时已加载过就不重复请求。
 * 刷新进行中再次 force 会排队补一次请求；调用方会等补刷完成。
 */
export function refreshTemplateLibrary(force = false): Promise<void> {
  if (refreshTask) {
    if (!force) return refreshTask;
    queuedForce = true;
    return new Promise<void>((resolve) => {
      queuedWaiters.push(resolve);
    });
  }
  if (snapshot.loaded && !force) return Promise.resolve();
  const taskEpoch = cacheEpoch;
  const task = (async () => {
    do {
      queuedForce = false;
      await loadTemplateLibraryOnce(taskEpoch);
    } while (queuedForce && taskEpoch === cacheEpoch);
    resolveQueuedWaiters();
  })().finally(() => {
    if (refreshTask === task) refreshTask = null;
  });
  refreshTask = task;
  return task;
}

export function clearTemplateLibraryCache(): void {
  cacheEpoch += 1;
  refreshTask = null;
  queuedForce = false;
  resolveQueuedWaiters();
  emit({ mine: [], catalog: [], limit: 50, loading: false, loaded: false, error: null });
}

export interface ApplyTemplateResponse {
  task: Task;
  targetHint?: string;
  variables?: Record<string, string>;
  warnings?: string[];
}

/** 套用模板：服务端替换变量并返回任务草稿 */
export async function applyTemplateDraft(
  id: string,
  source: string | undefined,
  variables: Record<string, string>,
): Promise<ApplyTemplateResponse> {
  return api<ApplyTemplateResponse>("/api/templates/apply", {
    method: "POST",
    body: {
      id,
      ...(source === "builtin" || source === "mine" || source === "import" ? { source } : {}),
      variables,
    },
  });
}

export async function fetchTemplate(id: string): Promise<TemplatePackage> {
  const res = await api<{ template?: TemplatePackage }>(`/api/templates/${encodeURIComponent(id)}`);
  if (!res?.template) throw new Error("模板不存在");
  return res.template;
}

export async function saveTemplatePackage(template: TemplatePackage): Promise<TemplatePackage> {
  const res = await api<{ template?: TemplatePackage }>("/api/templates", {
    method: "POST",
    body: { template },
  });
  if (!res?.template) throw new Error("保存模板失败");
  return res.template;
}

export async function deleteTemplate(id: string): Promise<void> {
  await api(`/api/templates/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function copyBuiltinTemplate(id: string): Promise<TemplatePackage> {
  const res = await api<{ template?: TemplatePackage }>("/api/templates/copy", {
    method: "POST",
    body: { id },
  });
  if (!res?.template) throw new Error("复制模板失败");
  return res.template;
}

export async function previewTemplateImport(text: string): Promise<TemplateImportPreview> {
  return api<TemplateImportPreview>("/api/templates/import", {
    method: "POST",
    body: { text },
  });
}

export async function confirmTemplateImport(templates: TemplatePackage[]): Promise<{
  created?: Array<{ id: string; name: string }>;
  skipped?: Array<{ id?: string; name?: string; reason: string }>;
}> {
  return api("/api/templates", {
    method: "POST",
    body: { templates },
  });
}

/** 确认导入原始 JSON 文本（服务端重新校验后落库，避免 50 个模板规范化后请求体膨胀） */
export async function confirmTemplateImportText(text: string): Promise<{
  created?: Array<{ id: string; name: string }>;
  skipped?: Array<{ id?: string; name?: string; reason: string }>;
}> {
  return api("/api/templates", {
    method: "POST",
    body: { text },
  });
}

export interface FromTaskMeta {
  name?: string;
  description?: string;
  author?: string;
  category?: string;
  tags?: string[];
}

export async function createTemplateFromTask(
  taskId: number,
  meta: FromTaskMeta = {},
): Promise<{ template: TemplatePackage; warnings?: string[] }> {
  return api("/api/templates/from-task", {
    method: "POST",
    body: { taskId, ...meta },
  });
}
