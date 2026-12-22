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
  type?: "text" | "random" | "click" | "number" | "wait" | "branch" | string;
  text?: string;
  options?: string[];
  row?: number;
  column?: number;
  value?: string | number;
  seconds?: number;
  when?: {
    contains?: string;
    notContains?: string;
    regex?: string;
    buttonExists?: string;
    [key: string]: unknown;
  };
  then?: {
    action?: string;
    text?: string;
    row?: number;
    column?: number;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface RetryPolicy {
  maxAttempts?: number;
  backoffMinutes?: number[];
  retryOn?: string[];
  allowSideEffectRetry?: boolean;
  [key: string]: unknown;
}

export interface ExtractAlert {
  onChange?: boolean;
  thresholdAbove?: number | null;
  thresholdBelow?: number | null;
  deltaAtLeast?: number | null;
}

export interface ExtractRule {
  id?: string;
  name?: string;
  kind?: "number" | "text" | string;
  pattern?: string;
  aggregate?: "total" | "sum" | string | null;
  thresholdBasis?: "single" | "day" | string | null;
  unit?: string | null;
  alert?: ExtractAlert | null;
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
  retryPolicy?: RetryPolicy;
  retryAt?: number | null;
  retryAttempt?: number;
  retryDay?: string | null;
  retryCountDay?: number;
  extractRules?: ExtractRule[];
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

export interface TemplateVariable {
  key: string;
  label: string;
  default?: string;
  description?: string;
}

export interface TemplateTask {
  name?: string;
  targetHint?: string;
  schedule?: TaskSchedule;
  steps?: TaskStep[];
  successKeywords?: string[];
  timeoutSeconds?: number;
  stepDelaySeconds?: number;
  deleteAfterSeconds?: number;
  cleanupPrevious?: boolean;
  retryPolicy?: RetryPolicy;
  extractRules?: ExtractRule[];
  group?: string;
  threadId?: number | null;
}

export type TemplateSource = "builtin" | "mine" | "import";

export interface TemplatePackage {
  schema: string;
  id: string;
  name: string;
  description?: string;
  author?: string;
  version?: string;
  minAppVersion?: string;
  category?: string;
  tags?: string[];
  variables?: TemplateVariable[];
  task: TemplateTask;
  source?: TemplateSource | string;
  createdAt?: number;
  updatedAt?: number;
}

export interface TemplateImportPreviewItem {
  index: number;
  ok: boolean;
  template?: TemplatePackage;
  exists?: boolean;
  warnings?: string[];
  name?: string;
  error?: string;
}

export interface TemplateImportPreview {
  items?: TemplateImportPreviewItem[];
  validCount?: number;
  invalidCount?: number;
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
  totalTemplates?: number;
  builtinTemplates?: number;
  myTemplates?: number;
  totalMonitors?: number;
  enabledMonitors?: number;
  monitorLimit?: number;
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

export interface MetricSeriesPoint {
  at: number;
  valueNum?: number | null;
  valueText?: string | null;
}

export interface MetricLatestValue {
  valueNum?: number | null;
  valueText?: string | null;
  raw?: string | null;
  at?: number;
}

export interface MetricPoint extends MetricLatestValue {
  id?: number;
  taskId?: number;
  targetKey?: string;
  ruleId?: string;
  ruleName?: string;
  logId?: number | null;
}

export interface MetricOverviewCard {
  taskId: number;
  taskName?: string;
  targetKey?: string;
  targetLabel?: string;
  ruleId: string;
  ruleName?: string;
  kind?: "number" | "text" | string;
  aggregate?: "total" | "sum";
  unit?: string | null;
  latest?: MetricLatestValue | null;
  dayChange?: number | null;
  weekChange?: number | null;
  series?: MetricSeriesPoint[];
}

export interface MetricsOverview {
  cards?: MetricOverviewCard[];
}

export interface MetricGroup {
  taskId?: number;
  taskName?: string | null;
  targetKey?: string;
  targetLabel?: string;
  ruleId?: string;
  ruleName?: string;
  kind?: "number" | "text" | string;
  aggregate?: "total" | "sum";
  unit?: string | null;
  series?: MetricPoint[];
  latest?: MetricPoint | null;
  dayChange?: number | null;
  weekChange?: number | null;
}

export interface MetricsResponse {
  taskId?: number | null;
  targetKey?: string | null;
  ruleId?: string | null;
  days?: number;
  groups?: MetricGroup[];
  series?: MetricPoint[];
  latest?: MetricPoint | null;
  dayChange?: number | null;
  weekChange?: number | null;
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
  metrics?: MetricsOverview | null;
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

export interface HookDelivery {
  id: number;
  status?: "pending" | "sent" | "failed" | string;
  attempts?: number;
  nextAttemptAt?: number;
  createdAt?: number;
  sentAt?: number | null;
  error?: string | null;
  preview?: string;
}

export interface HookChannel {
  id: string;
  name?: string;
  target?: Target;
  threadId?: number | null;
  template?: string;
  enabled?: boolean;
  ratePerMinute?: number;
  ratePerDay?: number;
  createdAt?: number;
  lastUsedAt?: number | null;
  hmacSecretConfigured?: boolean;
  todayAccepted?: number;
  lastDelivery?: HookDelivery | null;
}

export interface MonitorQuietHours {
  start: number;
  end: number;
}

export type MonitorForwardTo = "self" | Target;

export interface Monitor {
  id: number;
  name: string;
  source: Target;
  include: string[];
  exclude: string[];
  matchMode?: "any" | "all" | string;
  useRegex?: boolean;
  forwardTo?: MonitorForwardTo;
  notify?: boolean;
  pollMinutes?: number;
  quietHours?: MonitorQuietHours | null;
  dailyCap?: number;
  enabled?: boolean;
  baselinePending?: boolean;
  lastMessageId?: number | null;
  lastPollAt?: number | null;
  nextPollAt?: number | null;
  backoffUntil?: number | null;
  createdAt?: number;
  updatedAt?: number;
  todayHits?: number;
}

export interface MonitorHit {
  id: number;
  monitorId: number;
  sourceMsgId: number;
  matched?: string | null;
  matchedTerms?: string[];
  excerpt?: string | null;
  status?: "pending" | "sending" | "confirmed" | "uncertain" | string;
  forwarded?: boolean;
  at: number;
  forwardedAt?: number | null;
  source?: Target;
  link?: string;
}

export interface MonitorPreviewMessage {
  id: number;
  text?: string;
  excerpt?: string;
  own?: boolean;
  matched?: boolean;
  matchedTerms?: string[];
  at?: number | null;
}

export interface MonitorTestResponse {
  ok?: boolean;
  checked?: number;
  matched?: number;
  messages?: MonitorPreviewMessage[];
}
