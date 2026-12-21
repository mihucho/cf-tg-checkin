import { api, ApiError, setUnauthorizedHandler } from "@/app/api";
import { closeModal, confirmDialog, copyText, toast, withLoading } from "@/app/feedback";
import { setServerNow } from "@/app/format";
import { getState, setState, type View } from "@/app/store";
import { initTheme } from "@/app/theme";
import { clearTemplateLibraryCache } from "@/features/tasks/templates";
import type {
  AppData,
  BuildInfo,
  LogsResponse,
  LogEntry,
  SessionInfo,
  Task,
  TaskTemplate,
  UpdateInfo,
} from "@/app/types";

const VIEWS: View[] = ["overview", "tasks", "logs", "account", "settings"];
const CUSTOM_TEMPLATES_KEY = "cf-tg.customTemplates";
const TASK_GROUP_KEY = "cf-tg.taskGroup.active";
const RUN_ALL_CURSOR_KEY = "cf-tg.runAllCursor";

export { copyText };

interface TurnstileApi {
  render(container: HTMLElement, options: Record<string, unknown>): string | number;
  reset(widgetId: string | number): void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

let turnstileScript: Promise<void> | null = null;
let taskDetailHandler: ((task: Task) => void) | null = null;
let taskEditorHandler: ((task: Task | null) => void) | null = null;

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function errorStatus(error: unknown): number {
  return error instanceof ApiError ? error.status : 0;
}

function isGatewayTimeout(error: unknown): boolean {
  const status = errorStatus(error);
  return status === 524 || status === 504;
}

export function viewFromHash(): View {
  const raw = String(window.location.hash || "").replace(/^#\/?/, "").split("?")[0];
  return VIEWS.includes(raw as View) ? (raw as View) : "overview";
}

export function syncViewFromHash(): View {
  const view = viewFromHash();
  setState({ view });
  if (view === "logs" && getState().data) void loadLogs({ silent: true });
  return view;
}

export async function loadBuildInfo(): Promise<void> {
  try {
    const info = await api<BuildInfo>("/api/version", { auth: false });
    if (!info) return;
    setState({ build: info });
  } catch {
    /* 版本信息拿不到不影响使用 */
  }
}

export async function initApp(): Promise<void> {
  initTheme();
  void loadBuildInfo();

  setUnauthorizedHandler(() => {
    const needsSetup = Boolean(getState().session?.needsSetup);
    clearTurnstileToken();
    clearTemplateLibraryCache();
    closeModal(true);
    setState({
      phase: "login",
      session: { authenticated: false, needsSetup },
      needsSetup,
      loginError: "登录状态已失效，请重新登录",
      data: null,
      logs: null,
      accountStep: 1,
      accountHint: "",
      turnstileVisible: false,
    });
  });

  try {
    const session = await api<SessionInfo>("/api/session");
    const normalized = session || { authenticated: false, needsSetup: false };
    setState({
      session: normalized,
      needsSetup: Boolean(normalized.needsSetup),
      turnstileSiteKey: normalized.turnstileSiteKey || null,
    });
    if (!normalized.authenticated) {
      setState({ phase: "login", loginError: "", needsSetup: Boolean(normalized.needsSetup) });
      return;
    }
  } catch (error) {
    setState({
      phase: "login",
      loginError: errorMessage(error, "无法连接服务端"),
    });
    return;
  }

  await enterApp();
}

export async function enterApp(): Promise<void> {
  setState({ phase: "boot" });
  const ok = await refreshState({ silent: true });
  if (!ok) {
    if (!getState().session?.authenticated) return;
    setState({
      phase: "login",
      loginError: "读取状态失败，请刷新页面重试",
      needsSetup: Boolean(getState().session?.needsSetup),
    });
    return;
  }
  setState({ phase: "app", view: viewFromHash() });
  void migrateLocalTemplates();
  void checkUpdate();
}

export function needsTurnstile(): boolean {
  const state = getState();
  return Boolean(state.turnstileSiteKey || state.session?.turnstileSiteKey);
}

async function loadTurnstileScript(): Promise<void> {
  if (window.turnstile) return;
  if (turnstileScript) return turnstileScript;
  turnstileScript = new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    script.async = true;
    script.defer = true;
    script.onload = () => resolve();
    script.onerror = () => {
      turnstileScript = null;
      reject(new Error("Turnstile 脚本加载失败"));
    };
    document.head.appendChild(script);
  });
  await turnstileScript;
  if (!window.turnstile) throw new Error("Turnstile 不可用");
}

export async function setupTurnstile(slot: HTMLElement | null): Promise<void> {
  if (!slot) return;

  let siteKey = getState().turnstileSiteKey || getState().session?.turnstileSiteKey || null;
  if (!siteKey) {
    try {
      const latest = await api<SessionInfo>("/api/session", { auth: false });
      if (latest) {
        setState((current) => ({
          session: { ...(current.session || { authenticated: false, needsSetup: false }), ...latest },
          turnstileSiteKey: latest.turnstileSiteKey || null,
          needsSetup: Boolean(latest.needsSetup),
        }));
        siteKey = latest.turnstileSiteKey || null;
      }
    } catch {
      /* 拿不到就当没启用 */
    }
  }

  if (!siteKey) {
    slot.hidden = true;
    setState({ turnstileSiteKey: null, turnstileVisible: false });
    return;
  }

  setState({ turnstileSiteKey: siteKey, turnstileVisible: true });
  slot.hidden = false;

  if (getState().turnstileWidget !== null) {
    if (!getState().turnstileToken && window.turnstile) {
      try {
        window.turnstile.reset(getState().turnstileWidget as string | number);
      } catch {
        /* ignore */
      }
    }
    return;
  }

  slot.textContent = "正在加载人机验证…";
  setState({ turnstileToken: "" });

  try {
    await loadTurnstileScript();
    const turnstile = window.turnstile;
    if (!turnstile) throw new Error("Turnstile 不可用");
    slot.textContent = "";
    const widget = turnstile.render(slot, {
      sitekey: siteKey,
      theme: "dark",
      size: "flexible",
      callback: (token: string) => {
        setState({ turnstileToken: token });
      },
      "expired-callback": () => {
        setState({ turnstileToken: "" });
      },
      "error-callback": () => {
        setState({ turnstileToken: "", loginError: "人机验证加载失败，请刷新重试" });
        return true;
      },
    });
    setState({ turnstileWidget: widget });
  } catch (error) {
    slot.textContent = "";
    setState({
      turnstileToken: "",
      loginError: errorMessage(error, "人机验证加载失败"),
    });
  }
}

export function resetTurnstile(): void {
  setState({ turnstileToken: "" });
  const widget = getState().turnstileWidget;
  if (widget !== null && window.turnstile) {
    try {
      window.turnstile.reset(widget);
    } catch {
      /* ignore */
    }
  }
}

export function clearTurnstileToken(): void {
  setState({ turnstileToken: "" });
  const widget = getState().turnstileWidget;
  if (widget !== null && window.turnstile) {
    try {
      window.turnstile.reset(widget);
    } catch {
      /* ignore */
    }
  }
}

/** 登录视图卸载时丢弃已挂到旧 DOM 的验证控件，下次进入登录页会重新渲染。 */
export function detachTurnstile(): void {
  const widget = getState().turnstileWidget;
  if (widget !== null && window.turnstile) {
    try {
      window.turnstile.reset(widget);
    } catch {
      /* ignore */
    }
  }
  setState({
    turnstileToken: "",
    turnstileWidget: null,
    turnstileVisible: false,
  });
}

export async function loginWithPassword(
  password: string,
  button?: Element | null,
): Promise<boolean> {
  if (!password) {
    setState({ loginError: "请输入管理密码" });
    return false;
  }
  if (needsTurnstile() && !getState().turnstileToken) {
    setState({ loginError: "请先完成人机验证" });
    return false;
  }

  let failed = false;
  let succeeded = false;
  await withLoading(button || null, async () => {
    try {
      const payload: { password: string; turnstileToken?: string } = { password };
      const current = getState();
      if (current.turnstileSiteKey) {
        const field = document.querySelector<HTMLInputElement>('input[name="cf-turnstile-response"]');
        payload.turnstileToken = current.turnstileToken || field?.value || "";
      }
      await api("/api/login", { method: "POST", body: payload, auth: false });
      clearTurnstileToken();
      clearTemplateLibraryCache();
      setState({
        session: { authenticated: true, needsSetup: false },
        logs: null,
        loginError: "",
      });
      toast("登录成功", { kind: "ok" });
      await enterApp();
      succeeded = true;
    } catch (error) {
      failed = true;
      setState({ loginError: errorMessage(error, "登录失败") });
    }
  });

  if (failed) resetTurnstile();
  return succeeded;
}

export async function refreshState({ silent = false }: { silent?: boolean } = {}): Promise<boolean> {
  if (getState().refreshing) return false;
  setState({ refreshing: true });
  try {
    const data = await api<AppData>("/api/state");
    const normalized = data || {};
    setServerNow(normalized.now);
    setState({ data: normalized });
    if (getState().view === "logs") void loadLogs({ silent: true });
    return true;
  } catch (error) {
    if (errorStatus(error) === 401) return false;
    if (!silent) toast(errorMessage(error, "读取状态失败"), { kind: "error" });
    return false;
  } finally {
    setState({ refreshing: false });
  }
}

export function pollState(): void {
  const state = getState();
  if (!state.data || document.hidden) return;
  if (state.view === "settings") return;
  if (state.modal) return;
  void refreshState({ silent: true });
}

export async function onLogout(button?: Element | null): Promise<void> {
  const confirmed = await confirmDialog({
    title: "退出管理界面？",
    message: "退出后需要重新输入管理口令才能进来。签到任务照常按计划执行，不受影响。",
    confirmLabel: "退出登录",
  });
  if (!confirmed) return;

  await withLoading(button || null, async () => {
    try {
      await api("/api/logout", { method: "POST", auth: false });
    } catch (error) {
      if (errorStatus(error) !== 401) {
        toast(errorMessage(error, "退出失败"), { kind: "error" });
        return;
      }
    }
    clearTurnstileToken();
    clearTemplateLibraryCache();
    closeModal(true);
    setState({
      phase: "login",
      session: { authenticated: false, needsSetup: false },
      needsSetup: false,
      data: null,
      logs: null,
      accountStep: 1,
      testText: "",
      parse: null,
      loginError: "",
      turnstileVisible: false,
    });
    toast("已退出登录", { kind: "ok" });
  });
}

export async function checkUpdate({ refresh = false }: { refresh?: boolean } = {}): Promise<void> {
  try {
    const info = await api<UpdateInfo>(`/api/update-check${refresh ? "?refresh=1" : ""}`);
    setState({ updateInfo: info || null });
  } catch {
    setState({ updateInfo: null });
  }
}

export async function migrateLocalTemplates(): Promise<void> {
  const existing = getState().data?.settings?.templates;
  if (Array.isArray(existing) && existing.some((item) => item && item.command)) return;
  let legacy: unknown = [];
  try {
    legacy = JSON.parse(localStorage.getItem(CUSTOM_TEMPLATES_KEY) || "[]");
  } catch {
    legacy = [];
  }
  if (!Array.isArray(legacy) || !legacy.length) return;
  try {
    const templates = (legacy as Array<Partial<TaskTemplate> | null>).filter(
      (item): item is TaskTemplate => Boolean(item && item.command),
    );
    await api("/api/settings", {
      method: "POST",
      body: { templates },
    });
    localStorage.removeItem(CUSTOM_TEMPLATES_KEY);
    await refreshState({ silent: true });
  } catch {
    /* 迁移失败不影响使用 */
  }
}

export function taskGroupList(tasks: Task[]) {
  const named = new Map<string, number>();
  let ungrouped = 0;
  for (const task of tasks) {
    const name = (task.group || "").trim();
    if (name) named.set(name, (named.get(name) || 0) + 1);
    else ungrouped += 1;
  }
  return {
    hasGroups: named.size > 0,
    items: [
      { key: "", label: "全部", count: tasks.length },
      { key: "__ungrouped", label: "未分组", count: ungrouped },
      ...[...named.entries()]
        .sort((a, b) => a[0].localeCompare(b[0], "zh"))
        .map(([name, count]) => ({ key: name, label: name, count })),
    ],
  };
}

export function activeTaskGroup(): string {
  try {
    return localStorage.getItem(TASK_GROUP_KEY) || "";
  } catch {
    return "";
  }
}

export function setActiveTaskGroup(key: string): void {
  try {
    if (key) localStorage.setItem(TASK_GROUP_KEY, key);
    else localStorage.removeItem(TASK_GROUP_KEY);
  } catch {
    /* 隐私模式忽略 */
  }
}

export function tasksInGroup(tasks: Task[], key: string): Task[] {
  if (!key) return tasks;
  if (key === "__ungrouped") return tasks.filter((task) => !(task.group || "").trim());
  return tasks.filter((task) => (task.group || "").trim() === key);
}

function readRunAllCursor(group: string): number {
  try {
    const raw = sessionStorage.getItem(RUN_ALL_CURSOR_KEY);
    if (!raw) return 0;
    const saved = JSON.parse(raw) as { group?: string; after?: number };
    return saved && saved.group === group && Number(saved.after) > 0 ? Number(saved.after) : 0;
  } catch {
    return 0;
  }
}

function writeRunAllCursor(group: string, after: number): void {
  try {
    if (after > 0) sessionStorage.setItem(RUN_ALL_CURSOR_KEY, JSON.stringify({ group, after }));
    else sessionStorage.removeItem(RUN_ALL_CURSOR_KEY);
  } catch {
    /* 隐私模式忽略 */
  }
}

export async function runAll(
  button?: Element | null,
  group = "",
  label = "全部",
): Promise<void> {
  const inGroup = (task: Task) => {
    if (!group) return true;
    const name = (task.group || "").trim();
    return group === "__ungrouped" ? !name : name === group;
  };
  const enabledCount = (getState().data?.tasks || []).filter((task) => task.enabled && inGroup(task)).length;
  const scope = group ? `「${label}」里` : "";
  const resumeAfter = readRunAllCursor(group);
  const confirmed = await confirmDialog({
    title: group ? `执行「${label}」的任务？` : "执行全部任务？",
    message: resumeAfter
      ? `上次还没执行完：会从上次中断的位置继续执行${scope}剩下的已启用任务（发消息、点按钮都会真的发生），期间别关页面。`
      : enabledCount
        ? `会依次真实执行${scope} ${enabledCount} 个已启用的任务（发消息、点按钮都会真的发生），可能要几分钟，期间别关页面。`
        : `当前${scope || ""}没有已启用的任务。`,
    confirmLabel: "开始执行",
  });
  if (!confirmed) return;

  await withLoading(button || null, async () => {
    try {
      let done = 0;
      let failed = 0;
      let after = resumeAfter;
      const scopeQuery = group ? `&group=${encodeURIComponent(group)}` : "";
      for (let round = 0; round < 30; round += 1) {
        const result = await api<{ logs?: LogEntry[]; nextCursor?: number; remaining?: number }>(
          `/api/tasks/run-all?after=${after}${scopeQuery}`,
          { method: "POST" },
        );
        const logs = Array.isArray(result?.logs) ? result.logs : [];
        done += logs.length;
        failed += logs.filter((log) => !log.ok).length;
        after = Number(result?.nextCursor) || after;
        const remaining = Number(result?.remaining) || 0;
        writeRunAllCursor(group, remaining ? after : 0);
        if (!remaining) {
          toast(
            done
              ? `执行了${scope} ${done} 个任务${failed ? `，${failed} 个失败` : "，全部成功"}`
              : "没有可执行的任务",
            { kind: failed ? "error" : "ok" },
          );
          break;
        }
        if (round === 29) {
          toast(
            `已执行${scope} ${done} 个任务${failed ? `，${failed} 个失败` : ""}，还剩 ${remaining} 个未执行；再次点击继续`,
            { kind: failed ? "error" : "ok" },
          );
        }
      }
      await refreshState({ silent: true });
    } catch (error) {
      if (isGatewayTimeout(error)) {
        toast(
          "本批请求超时，后台可能已执行；游标只保留到上一批成功位置。请先到「日志」确认本批结果，再决定是否继续，避免重复执行。",
          { kind: "info", duration: 8000 },
        );
      } else {
        toast(errorMessage(error, "执行失败"), { kind: "error" });
      }
      await refreshState({ silent: true });
    }
  });
}

export async function runTick(button?: Element | null): Promise<void> {
  await withLoading(button || null, async () => {
    try {
      const result = await api<{ ran?: unknown[] }>("/api/tick", { method: "POST" });
      const ran = Array.isArray(result?.ran) ? result.ran.length : 0;
      toast(ran ? `跑完了 ${ran} 个任务` : "检查完成，暂无到期的任务", { kind: "ok" });
      await refreshState({ silent: true });
    } catch (error) {
      toast(errorMessage(error, "检查失败"), { kind: "error" });
    }
  });
}

export async function loadLogs({
  silent = false,
  replay = false,
}: { silent?: boolean; replay?: boolean } = {}): Promise<void> {
  const requestId = getState().logsRequestId + 1;
  setState({ logsRequestId: requestId, logsError: null });
  const current = getState();
  try {
    const params = new URLSearchParams({
      pageSize: String(current.logPageSize),
      page: String(current.logPage),
    });
    if (current.logLevel) params.set("level", current.logLevel);
    if (current.logTaskId) params.set("taskId", String(current.logTaskId));
    if (current.logQuery) params.set("q", current.logQuery);
    if (current.logSinceHours) params.set("sinceHours", String(current.logSinceHours));
    const result = await api<LogsResponse>(`/api/logs?${params.toString()}`);
    if (requestId !== getState().logsRequestId) return;
    setState({
      logs: Array.isArray(result?.logs) ? result.logs : [],
      logsTotal: result && typeof result.total === "number" ? result.total : null,
      logPages: result && typeof result.pages === "number" ? result.pages : 1,
      logPage: result && typeof result.page === "number" ? result.page : 1,
      logsListVersion: getState().logsListVersion + (replay ? 1 : 0),
    });
  } catch (error) {
    if (requestId !== getState().logsRequestId) return;
    const message = errorMessage(error, "读取日志失败");
    setState({ logsError: message });
    if (!silent) toast(message, { kind: "error" });
  }
}

export async function reloadLogsFromFirstPage(): Promise<void> {
  setState({ logPage: 1 });
  await loadLogs({ silent: true, replay: true });
}

export function setTaskDetailHandler(handler: ((task: Task) => void) | null): void {
  taskDetailHandler = handler;
}

export function openTaskDetail(task: Task): void {
  if (taskDetailHandler) {
    taskDetailHandler(task);
    return;
  }
  window.location.hash = "#/tasks";
}

export function setTaskEditorHandler(handler: ((task: Task | null) => void) | null): void {
  taskEditorHandler = handler;
}

export function openTaskEditor(task: Task | null): void {
  if (taskEditorHandler) {
    taskEditorHandler(task);
    return;
  }
  window.location.hash = "#/tasks";
}
