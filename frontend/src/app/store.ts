import { useSyncExternalStore, type ReactNode } from "react";
import type {
  AppData,
  BuildInfo,
  LogEntry,
  SessionInfo,
  TriggerParsedTask,
  UpdateInfo,
} from "@/app/types";

export type View = "overview" | "tasks" | "logs" | "account" | "settings";
export type AppPhase = "boot" | "login" | "app";
export type ThemeChoice = "system" | "light" | "dark";
export type ToastKind = "info" | "ok" | "error";
export type TurnstileWidgetId = string | number | null;

export interface ModalState {
  id: number;
  title: string;
  body: ReactNode;
  footer?: ReactNode;
  size?: "md" | "lg";
  showCloseButton?: boolean;
  headerExtra?: ReactNode;
  onClose?: () => void;
}

export interface AppState {
  phase: AppPhase;
  session: SessionInfo | null;
  build: BuildInfo | null;
  data: AppData | null;
  view: View;
  logs: LogEntry[] | null;
  logsTotal: number | null;
  logsError: string | null;
  logsRequestId: number;
  logsListVersion: number;
  logPage: number;
  logPageSize: number;
  logPages: number;
  logSinceHours: number;
  turnstileToken: string;
  turnstileWidget: TurnstileWidgetId;
  turnstileSiteKey: string | null;
  turnstileVisible: boolean;
  updateInfo: UpdateInfo | null | undefined;
  taskSearch: string;
  taskSelectMode: boolean;
  taskSelection: Set<number>;
  expandedLogs: Set<number>;
  refreshing: boolean;
  accountStep: number;
  accountHint: string;
  accountPhone: string;
  testText: string;
  parse: TriggerParsedTask | null;
  logLevel: "" | "ok" | "fail";
  logTaskId: string;
  logQuery: string;
  loginError: string;
  needsSetup: boolean;
  theme: ThemeChoice;
  modal: ModalState | null;
}

function initialView(): View {
  if (typeof window === "undefined") return "overview";
  const raw = window.location.hash.replace(/^#\/?/, "").split("?")[0];
  return ["overview", "tasks", "logs", "account", "settings"].includes(raw) ? (raw as View) : "overview";
}

const initialState: AppState = {
  phase: "boot",
  session: null,
  build: null,
  data: null,
  view: initialView(),
  logs: null,
  logsTotal: null,
  logsError: null,
  logsRequestId: 0,
  logsListVersion: 0,
  logPage: 1,
  logPageSize: 20,
  logPages: 1,
  logSinceHours: 0,
  turnstileToken: "",
  turnstileWidget: null,
  turnstileSiteKey: null,
  turnstileVisible: false,
  updateInfo: undefined,
  taskSearch: "",
  taskSelectMode: false,
  taskSelection: new Set(),
  expandedLogs: new Set(),
  refreshing: false,
  accountStep: 1,
  accountHint: "",
  accountPhone: "",
  testText: "",
  parse: null,
  logLevel: "",
  logTaskId: "",
  logQuery: "",
  loginError: "",
  needsSetup: false,
  theme: "system",
  modal: null,
};

let state: AppState = initialState;
const listeners = new Set<() => void>();

export function getState(): AppState {
  return state;
}

export function setState(
  patch: Partial<AppState> | ((previous: AppState) => Partial<AppState>),
): AppState {
  const next = typeof patch === "function" ? patch(state) : patch;
  state = { ...state, ...next };
  for (const listener of listeners) listener();
  return state;
}

export function updateState(patch: Partial<AppState>): AppState {
  return setState(patch);
}

export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useAppState(): AppState;
export function useAppState<T>(selector: (current: AppState) => T): T;
export function useAppState<T>(selector?: (current: AppState) => T): AppState | T {
  return useSyncExternalStore(
    subscribe,
    () => (selector ? selector(state) : state),
    () => (selector ? selector(initialState) : initialState),
  );
}
