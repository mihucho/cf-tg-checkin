export interface Target {
  kind?: "user" | "chat" | "channel" | string;
  id?: string | number;
  title?: string | null;
  username?: string | null;
  accessHash?: string;
  threadId?: number | null;
  peerKind?: "bot" | "user" | "group" | "channel" | string;
}

export interface TaskSchedule {
  kind?: "daily" | "window" | "interval" | "once" | string;
  time?: string;
  windowEnd?: string;
  intervalMinutes?: number;
  jitterSeconds?: number;
}

export interface TaskStep {
  type?: "text" | "random" | "click" | "number" | "wait" | string;
  text?: string;
  options?: string[];
  row?: number;
  column?: number;
  value?: string | number;
  seconds?: number;
  [key: string]: unknown;
}

export interface Task {
  id: number;
  name?: string;
  nameAuto?: boolean;
  enabled?: boolean;
  target?: Target;
  targets?: Target[];
  threadId?: number | null;
  schedule?: TaskSchedule;
  steps?: TaskStep[];
  successKeywords?: string[];
  timeoutSeconds?: number;
  stepDelaySeconds?: number;
  deleteAfterSeconds?: number;
  cleanupPrevious?: boolean;
  autoRetry?: boolean;
  group?: string;
  nextRunAt?: number | null;
  lastRunAt?: number | null;
  lastResult?: "ok" | "fail" | null;
  lastRunSource?: "auto" | "manual" | null;
  failStreak?: number;
  lastMessage?: string | null;
  lastDetail?: string | null;
  source?: "ui" | "trigger" | string;
  createdAt?: number;
  updatedAt?: number;
  [key: string]: unknown;
}

export interface LogEntry {
  id: number;
  taskId?: number | null;
  taskName?: string | null;
  at?: number;
  ok?: boolean;
  level?: "info" | "warn" | "error" | string;
  message?: string;
  detail?: string | null;
  source?: "auto" | "manual" | "trigger" | "system" | string | null;
  durationMs?: number | null;
  [key: string]: unknown;
}

export interface TaskTemplate {
  id: string;
  name: string;
  command: string;
}

export interface Settings {
  timezone?: number;
  pollSeconds?: number;
  triggerEnabled?: boolean;
  controlChat?: string;
  adminUserId?: string;
  adminUserIdConfigured?: boolean;
  defaultTarget?: string;
  stepPollSeconds?: number;
  stepWaitSeconds?: number;
  cleanupPrevious?: boolean;
  triggerPrefix?: string;
  notifyOnFailure?: boolean;
  notifyEvents?: string[];
  digestHour?: number;
  digestWeekday?: number;
  weeklyHour?: number;
  storageWarnPercent?: number;
  successRateThreshold?: number;
  notifyWebhook?: string;
  notifyWebhookKind?: string;
  notifyWebhookSecret?: string;
  notifyWebhookSecretConfigured?: boolean;
  notifyWebhookConfigured?: boolean;
  templates?: TaskTemplate[];
  turnstileSiteKey?: string;
  turnstileSecretKey?: string;
  turnstileSecretConfigured?: boolean;
  [key: string]: unknown;
}

export interface AccountInfo {
  configured?: boolean;
  apiId?: number | string | null;
  phone?: string | null;
  signedIn?: boolean;
  me?: {
    id: string;
    username?: string | null;
    firstName?: string | null;
  } | null;
  connected?: boolean;
  lastConnectedAt?: number | null;
  pendingLogin?: { phone?: string; stage?: "code" | "password" | string } | null;
  dc?: number | null;
  lastError?: string | null;
  [key: string]: unknown;
}

export interface BuildInfo {
  version?: string;
  commit?: string;
  buildId?: string;
  worker?: string;
}

export interface RuntimeBuildInfo {
  version?: string;
  buildId?: string;
  commit?: string;
}

export interface RuntimeInfo {
  build?: RuntimeBuildInfo | null;
  storage?: {
    bytes: number;
    limitBytes: number;
    percent: number;
  } | null;
  colo?: string | null;
  locationHint?: string | null;
  nextPollAt?: number | null;
  lastPollAt?: number | null;
  lastTriggerEvent?: {
    at: number;
    ok: boolean;
    message: string;
    detail?: string | null;
  } | null;
  pollSeconds?: number;
  [key: string]: unknown;
}

export interface NotifyCatalogItem {
  id: string;
  label: string;
  hint?: string;
  throttled?: boolean;
}

export interface AppStats {
  totalTasks?: number;
  enabledTasks?: number;
  nextRunAt?: number | null;
  lastRunAt?: number | null;
}

export interface AppEvents {
  firstLoginAt?: number | null;
  tasksCreated?: { ui: number; trigger: number };
  runs?: { ok: number; fail: number };
  failureHandled?: number;
  trend?: Array<{ date: string; ok: number; fail: number }>;
}

export interface AppData {
  account?: AccountInfo;
  settings?: Settings;
  tasks?: Task[];
  logs?: LogEntry[];
  stats?: AppStats;
  now?: number;
  notifyCatalog?: NotifyCatalogItem[];
  events?: AppEvents | null;
  runtime?: RuntimeInfo;
  [key: string]: unknown;
}

export interface SessionInfo {
  authenticated: boolean;
  needsSetup: boolean;
  turnstileSiteKey?: string | null;
}

export interface UpdateInfo {
  current?: string;
  latest?: string | null;
  hasUpdate?: boolean;
  url?: string | null;
}

export interface LogsResponse {
  logs?: LogEntry[];
  total?: number;
  pages?: number;
  page?: number;
}

export interface TriggerParsedTask {
  [key: string]: unknown;
}
