/**
 * Durable Object 内嵌 SQLite 存储。所有状态（任务、日志、配置、session）都在这里，
 * 不需要额外的 D1 / KV 绑定。
 */
import type {
  ExtractRule,
  LogEntry,
  MetricPoint,
  RetryPolicy,
  Schedule,
  Settings,
  Step,
  Target,
  Task,
  TaskInput,
} from "./types";
import type { LogInput } from "./log";
import { buildLogEntry } from "./log";
import { DEFAULT_SETTINGS } from "./types";
import { taskFingerprint } from "./task";
import { legacyPolicy, normalizeRetryPolicy } from "./flow";
import type {
  HookChannelPatch,
  HookChannelRecord,
  HookQueueRecord,
  HookQueueStatus,
} from "./gateway";
import type {
  Monitor,
  MonitorForwardTo,
  MonitorHit,
  MonitorHitStatus,
  MonitorPatch,
  MonitorQuietHours,
} from "./monitor";
import { TEMPLATE_SCHEMA, type StoredTaskTemplate, type TaskTemplatePackage } from "./templates";
import { localDayStart } from "./schedule/time";

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      name_auto INTEGER,
      enabled INTEGER NOT NULL DEFAULT 1,
      target TEXT NOT NULL,
      targets TEXT,
      thread_id INTEGER,
      schedule TEXT NOT NULL,
      steps TEXT NOT NULL,
      success_keywords TEXT NOT NULL DEFAULT '[]',
      timeout_seconds INTEGER NOT NULL DEFAULT 30,
      step_delay_seconds INTEGER NOT NULL DEFAULT 3,
      delete_after_seconds INTEGER NOT NULL DEFAULT 0,
      cleanup_previous INTEGER NOT NULL DEFAULT 0,
      auto_retry INTEGER NOT NULL DEFAULT 0,
      retry_policy TEXT,
      extract_rules TEXT,
      group_name TEXT,
      next_run_at INTEGER,
      retry_at INTEGER,
      retry_attempt INTEGER NOT NULL DEFAULT 0,
      retry_day TEXT,
      retry_count_day INTEGER NOT NULL DEFAULT 0,
      last_run_at INTEGER,
      last_result TEXT,
      last_run_source TEXT,
      last_message TEXT,
      last_detail TEXT,
      fail_streak INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT 'ui',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`,
  `CREATE INDEX IF NOT EXISTS idx_tasks_next ON tasks(enabled, next_run_at)`,
  `CREATE TABLE IF NOT EXISTS logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER,
      task_name TEXT,
      at INTEGER NOT NULL,
      ok INTEGER NOT NULL,
      level TEXT NOT NULL,
      message TEXT NOT NULL,
      detail TEXT,
      source TEXT,
      duration_ms INTEGER
    )`,
  `CREATE INDEX IF NOT EXISTS idx_logs_at ON logs(at DESC)`,
  `CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      at INTEGER NOT NULL
    )`,
  `CREATE INDEX IF NOT EXISTS idx_events_name ON events(name, at)`,
  `CREATE TABLE IF NOT EXISTS auth_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ip TEXT NOT NULL,
      at INTEGER NOT NULL,
      ok INTEGER NOT NULL
    )`,
  `CREATE INDEX IF NOT EXISTS idx_auth_at ON auth_attempts(at)`,
  `CREATE TABLE IF NOT EXISTS deletions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat TEXT NOT NULL,
      msg_ids TEXT NOT NULL,
      due_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0
    )`,
  `CREATE INDEX IF NOT EXISTS idx_deletions_due ON deletions(due_at)`,
  `CREATE TABLE IF NOT EXISTS hook_channels (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      target TEXT NOT NULL,
      thread_id INTEGER,
      template TEXT,
      token_hash TEXT NOT NULL,
      hmac_secret TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      rate_per_minute INTEGER NOT NULL DEFAULT 10,
      rate_per_day INTEGER NOT NULL DEFAULT 200,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER
    )`,
  `CREATE TABLE IF NOT EXISTS hook_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_id TEXT NOT NULL,
      idempotency_key TEXT,
      payload TEXT NOT NULL,
      content_hash TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      sent_at INTEGER,
      error TEXT
    )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_hook_idem ON hook_queue(channel_id, idempotency_key)
      WHERE idempotency_key IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_hook_due ON hook_queue(status, next_attempt_at)`,
  `CREATE INDEX IF NOT EXISTS idx_hook_channel_queue ON hook_queue(channel_id, id DESC)`,
  `CREATE TABLE IF NOT EXISTS metrics (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER NOT NULL,
      target_key TEXT NOT NULL DEFAULT '',
      rule_id TEXT NOT NULL,
      rule_name TEXT NOT NULL,
      value_num REAL,
      value_text TEXT,
      raw TEXT,
      at INTEGER NOT NULL,
      log_id INTEGER
    )`,
  `CREATE INDEX IF NOT EXISTS idx_metrics_task ON metrics(task_id, target_key, rule_id, at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_metrics_at ON metrics(at)`,
  `CREATE TABLE IF NOT EXISTS templates (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      author TEXT NOT NULL DEFAULT '',
      version TEXT NOT NULL DEFAULT '1.0.0',
      min_app_version TEXT NOT NULL DEFAULT '0.0.0',
      category TEXT NOT NULL DEFAULT '通用',
      tags TEXT NOT NULL DEFAULT '[]',
      variables TEXT NOT NULL DEFAULT '[]',
      task TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'mine',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`,
  `CREATE INDEX IF NOT EXISTS idx_templates_updated ON templates(updated_at DESC)`,
  `CREATE TABLE IF NOT EXISTS monitors (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      source TEXT NOT NULL,
      include TEXT NOT NULL,
      exclude TEXT NOT NULL DEFAULT '[]',
      match_mode TEXT NOT NULL DEFAULT 'any',
      use_regex INTEGER NOT NULL DEFAULT 0,
      forward_to TEXT NOT NULL DEFAULT '"self"',
      notify INTEGER NOT NULL DEFAULT 1,
      poll_minutes INTEGER NOT NULL DEFAULT 5,
      quiet_hours TEXT,
      daily_cap INTEGER NOT NULL DEFAULT 50,
      enabled INTEGER NOT NULL DEFAULT 1,
      baseline_pending INTEGER NOT NULL DEFAULT 1,
      last_message_id INTEGER,
      last_poll_at INTEGER,
      next_poll_at INTEGER,
      backoff_until INTEGER,
      generation INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`,
  `CREATE INDEX IF NOT EXISTS idx_monitors_due ON monitors(enabled, next_poll_at)`,
  `CREATE TABLE IF NOT EXISTS monitor_hits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      monitor_id INTEGER NOT NULL,
      source_msg_id INTEGER NOT NULL,
      generation INTEGER NOT NULL DEFAULT 1,
      source TEXT,
      source_username TEXT,
      source_id TEXT,
      matched TEXT,
      excerpt TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      forwarded INTEGER NOT NULL DEFAULT 0,
      forwarded_at INTEGER,
      at INTEGER NOT NULL
    )`,
  `CREATE INDEX IF NOT EXISTS idx_hits_monitor_at ON monitor_hits(monitor_id, at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_hits_at ON monitor_hits(at)`,
];

type Row = Record<string, SqlStorageValue>;

interface TaskRow extends Row {
  id: number;
  name: string;
  name_auto: number | null;
  enabled: number;
  target: string;
  targets: string | null;
  thread_id: number | null;
  schedule: string;
  steps: string;
  success_keywords: string;
  timeout_seconds: number;
  step_delay_seconds: number | null;
  delete_after_seconds: number;
  cleanup_previous: number;
  auto_retry: number;
  retry_policy: string | null;
  extract_rules: string | null;
  group_name: string | null;
  next_run_at: number | null;
  retry_at: number | null;
  retry_attempt: number | null;
  retry_day: string | null;
  retry_count_day: number | null;
  last_run_at: number | null;
  last_result: string | null;
  last_run_source: string | null;
  last_message: string | null;
  last_detail: string | null;
  fail_streak: number | null;
  source: string;
  created_at: number;
  updated_at: number;
}

export interface LogFilter {
  limit?: number;
  offset?: number;
  beforeId?: number | null;
  taskId?: number | null;
  level?: string | null;
  query?: string | null;
  /** 只看这个时间点之后的日志（ms） */
  since?: number | null;
}

export interface LogRow extends Row {
  id: number;
  task_id: number | null;
  task_name: string | null;
  at: number;
  ok: number;
  level: string;
  message: string;
  detail: string | null;
  source: string | null;
  duration_ms: number | null;
}

function parseJson<T>(value: string, fallback: T): T {
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

/** 去掉和 username 重复的 title（历史数据里可能存了 "@bot"） */
function normalizeTarget(target: Target): Target {
  if (target.title && target.username && target.title === `@${target.username}`) {
    return { ...target, title: undefined };
  }
  return target;
}

export function rowToTask(row: TaskRow): Task {
  const storedPolicy = normalizeRetryPolicy(parseJson<RetryPolicy | null>(row.retry_policy ?? "null", null));
  const retryPolicy = storedPolicy ?? (row.auto_retry ? legacyPolicy() : undefined);
  return {
    id: row.id,
    name: row.name,
    nameAuto: row.name_auto === null || row.name_auto === undefined ? undefined : row.name_auto === 1,
    enabled: !!row.enabled,
    target: normalizeTarget(parseJson<Target>(row.target, { kind: "user", id: "" })),
    targets: (() => {
      const parsed = parseJson<Target[]>(row.targets ?? "[]", []);
      return Array.isArray(parsed) && parsed.length > 1 ? parsed : undefined;
    })(),
    threadId: row.thread_id,
    schedule: parseJson<Schedule>(row.schedule, { kind: "daily", time: "09:00" }),
    steps: parseJson<Step[]>(row.steps, []),
    successKeywords: parseJson<string[]>(row.success_keywords, []),
    timeoutSeconds: row.timeout_seconds ?? 30,
    stepDelaySeconds: row.step_delay_seconds ?? 3,
    deleteAfterSeconds: row.delete_after_seconds,
    cleanupPrevious: !!row.cleanup_previous,
    autoRetry: !!row.auto_retry,
    ...(retryPolicy ? { retryPolicy } : {}),
    extractRules: (() => {
      const parsed = parseJson<ExtractRule[]>(row.extract_rules ?? "[]", []);
      return Array.isArray(parsed) && parsed.length ? parsed : undefined;
    })(),
    group: row.group_name || undefined,
    nextRunAt: row.next_run_at,
    retryAt: row.retry_at ?? null,
    retryAttempt: Number(row.retry_attempt ?? 0),
    retryDay: row.retry_day ?? null,
    retryCountDay: Number(row.retry_count_day ?? 0),
    lastRunAt: row.last_run_at,
    lastResult: (row.last_result as Task["lastResult"]) ?? null,
    lastRunSource: (row.last_run_source as Task["lastRunSource"]) ?? null,
    lastMessage: row.last_message,
    lastDetail: row.last_detail,
    failStreak: row.fail_streak ?? 0,
    source: (row.source as Task["source"]) ?? "ui",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function rowToLog(row: LogRow): LogEntry {
  return {
    id: row.id,
    taskId: row.task_id,
    taskName: row.task_name,
    at: row.at,
    ok: !!row.ok,
    level: (row.level as LogEntry["level"]) ?? "info",
    message: row.message,
    detail: row.detail,
    source: (row.source as LogEntry["source"]) ?? null,
    durationMs: row.duration_ms ?? null,
  };
}

interface HookChannelRow extends Row {
  id: string;
  name: string;
  target: string;
  thread_id: number | null;
  template: string | null;
  token_hash: string;
  hmac_secret: string | null;
  enabled: number;
  rate_per_minute: number;
  rate_per_day: number;
  created_at: number;
  last_used_at: number | null;
}

interface HookQueueRow extends Row {
  id: number;
  channel_id: string;
  idempotency_key: string | null;
  payload: string;
  content_hash: string | null;
  status: string;
  attempts: number | null;
  next_attempt_at: number;
  created_at: number;
  sent_at: number | null;
  error: string | null;
}

function rowToHookChannel(row: HookChannelRow): HookChannelRecord {
  return {
    id: row.id,
    name: row.name,
    target: normalizeTarget(parseJson<Target>(row.target, { kind: "user", id: "" })),
    threadId: row.thread_id ?? null,
    template: row.template ?? "",
    enabled: !!row.enabled,
    ratePerMinute: Number(row.rate_per_minute ?? 10),
    ratePerDay: Number(row.rate_per_day ?? 200),
    tokenHash: row.token_hash,
    hmacSecret: row.hmac_secret ?? null,
    createdAt: Number(row.created_at ?? 0),
    lastUsedAt: row.last_used_at ?? null,
  };
}

function rowToHookQueue(row: HookQueueRow): HookQueueRecord {
  const status: HookQueueStatus =
    row.status === "sent" || row.status === "failed" ? row.status : "pending";
  return {
    id: Number(row.id),
    channelId: row.channel_id,
    idempotencyKey: row.idempotency_key ?? null,
    payload: row.payload,
    contentHash: row.content_hash ?? "",
    status,
    attempts: Number(row.attempts ?? 0),
    nextAttemptAt: Number(row.next_attempt_at ?? 0),
    createdAt: Number(row.created_at ?? 0),
    sentAt: row.sent_at ?? null,
    error: row.error ?? null,
  };
}

interface MonitorRow extends Row {
  id: number;
  name: string;
  source: string;
  include: string;
  exclude: string;
  match_mode: string;
  use_regex: number;
  forward_to: string;
  notify: number;
  poll_minutes: number;
  quiet_hours: string | null;
  daily_cap: number;
  enabled: number;
  baseline_pending: number;
  last_message_id: number | null;
  last_poll_at: number | null;
  next_poll_at: number | null;
  backoff_until: number | null;
  generation: number | null;
  created_at: number;
  updated_at: number;
}

interface MonitorHitRow extends Row {
  id: number;
  monitor_id: number;
  source_msg_id: number;
  generation: number | null;
  source: string | null;
  source_username: string | null;
  source_id: string | null;
  matched: string | null;
  excerpt: string | null;
  status: string;
  forwarded: number;
  forwarded_at: number | null;
  at: number;
}

function rowToMonitor(row: MonitorRow): Monitor {
  const matchMode = row.match_mode === "all" ? "all" : "any";
  const parsedInclude = parseJson<unknown>(row.include ?? "[]", []);
  const parsedExclude = parseJson<unknown>(row.exclude ?? "[]", []);
  const include = Array.isArray(parsedInclude) ? parsedInclude.map((item) => String(item)) : [];
  const exclude = Array.isArray(parsedExclude) ? parsedExclude.map((item) => String(item)) : [];
  const parsedQuiet = row.quiet_hours ? parseJson<MonitorQuietHours | null>(row.quiet_hours, null) : null;
  const quietHours =
    parsedQuiet &&
    Number.isInteger(parsedQuiet.start) &&
    Number.isInteger(parsedQuiet.end) &&
    parsedQuiet.start >= 0 &&
    parsedQuiet.start <= 23 &&
    parsedQuiet.end >= 0 &&
    parsedQuiet.end <= 23
      ? { start: parsedQuiet.start, end: parsedQuiet.end }
      : null;
  return {
    id: Number(row.id),
    name: row.name,
    source: normalizeTarget(parseJson<Target>(row.source, { kind: "channel", id: "" })),
    include,
    exclude,
    matchMode,
    useRegex: !!row.use_regex,
    forwardTo: parseJson<MonitorForwardTo>(row.forward_to ?? '"self"', "self"),
    notify: !!row.notify,
    pollMinutes: Number(row.poll_minutes ?? 5),
    quietHours,
    dailyCap: Number(row.daily_cap ?? 50),
    enabled: !!row.enabled,
    baselinePending: !!row.baseline_pending,
    lastMessageId: row.last_message_id === null || row.last_message_id === undefined ? null : Number(row.last_message_id),
    lastPollAt: row.last_poll_at === null || row.last_poll_at === undefined ? null : Number(row.last_poll_at),
    nextPollAt: row.next_poll_at === null || row.next_poll_at === undefined ? null : Number(row.next_poll_at),
    backoffUntil: row.backoff_until === null || row.backoff_until === undefined ? null : Number(row.backoff_until),
    generation: Math.max(1, Number(row.generation ?? 1)),
    createdAt: Number(row.created_at ?? 0),
    updatedAt: Number(row.updated_at ?? 0),
  };
}

function rowToMonitorHit(row: MonitorHitRow): MonitorHit {
  const status: MonitorHitStatus =
    row.status === "sending" || row.status === "confirmed" || row.status === "uncertain" ? row.status : "pending";
  const parsedSource = row.source ? parseJson<Target | null>(row.source, null) : null;
  const sourceUsername = row.source_username ?? parsedSource?.username ?? null;
  const sourceId = row.source_id ?? parsedSource?.id ?? null;
  const source: Target | null =
    parsedSource ??
    (sourceUsername || sourceId
      ? {
          kind: "channel",
          id: sourceId || `@${sourceUsername}`,
          ...(sourceUsername ? { username: sourceUsername } : {}),
        }
      : null);
  return {
    id: Number(row.id),
    monitorId: Number(row.monitor_id),
    sourceMsgId: Number(row.source_msg_id),
    generation: Math.max(1, Number(row.generation ?? 1)),
    matched: row.matched ?? null,
    excerpt: row.excerpt ?? null,
    status,
    forwarded: !!row.forwarded,
    at: Number(row.at ?? 0),
    source,
    sourceUsername: sourceUsername ?? null,
    sourceId: sourceId ?? null,
    forwardedAt:
      row.forwarded_at === null || row.forwarded_at === undefined ? null : Number(row.forwarded_at),
  };
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

interface TemplateRow extends Row {
  id: string;
  name: string;
  description: string;
  author: string;
  version: string;
  min_app_version: string;
  category: string;
  tags: string;
  variables: string;
  task: string;
  source: string;
  created_at: number;
  updated_at: number;
}

function rowToStoredTemplate(row: TemplateRow): StoredTaskTemplate {
  return {
    schema: TEMPLATE_SCHEMA,
    id: row.id,
    name: row.name,
    description: row.description ?? "",
    author: row.author ?? "",
    version: row.version ?? "1.0.0",
    minAppVersion: row.min_app_version ?? "0.0.0",
    category: row.category ?? "通用",
    tags: parseJson<string[]>(row.tags ?? "[]", []),
    variables: parseJson<StoredTaskTemplate["variables"]>(row.variables ?? "[]", []),
    task: parseJson<StoredTaskTemplate["task"]>(row.task, {
      name: "",
      schedule: { kind: "daily", time: "09:00" },
      steps: [],
    }),
    source: row.source === "import" ? "import" : "mine",
    createdAt: Number(row.created_at ?? 0),
    updatedAt: Number(row.updated_at ?? 0),
  };
}

/** 概览页批量查询结果：每组的最近 14 点与昨日/上周参考值 */
export interface MetricOverviewGroup {
  taskId: number;
  targetKey: string;
  ruleId: string;
  latest: MetricPoint;
  /** 最近 N 个点，按时间/id 升序（与 recentMetrics 一致） */
  recent: MetricPoint[];
  /** latest.at - 24h 及以前最近一个点的 value_num（无点或非数字为 null） */
  dayReferenceValueNum: number | null;
  /** latest.at - 7d 及以前最近一个点的 value_num（无点或非数字为 null） */
  weekReferenceValueNum: number | null;
  /** 截至 latest.at 的数值点求和（累计求和规则的累计总数） */
  cumulativeSum: number;
  /** 截至 latest.at - 24h 的数值点求和（累计求和规则较昨日增量用） */
  dayReferenceSum: number;
  /** 截至 latest.at - 7d 的数值点求和（累计求和规则较上周增量用） */
  weekReferenceSum: number;
}

export class Store {
  constructor(private readonly sql: SqlStorage) {
    for (const statement of SCHEMA) this.sql.exec(statement);
    // 老库补列（新库会因为列已存在而报错，忽略即可）
    try {
      this.sql.exec("ALTER TABLE tasks ADD COLUMN step_delay_seconds INTEGER NOT NULL DEFAULT 3");
    } catch {
      /* 列已存在 */
    }
    try {
      this.sql.exec("ALTER TABLE tasks ADD COLUMN last_detail TEXT");
    } catch {
      /* 列已存在 */
    }
    try {
      this.sql.exec("ALTER TABLE tasks ADD COLUMN targets TEXT");
    } catch {
      /* 列已存在 */
    }
    try {
      this.sql.exec("ALTER TABLE tasks ADD COLUMN name_auto INTEGER");
    } catch {
      /* 列已存在 */
    }
    try {
      this.sql.exec("ALTER TABLE tasks ADD COLUMN group_name TEXT");
    } catch {
      /* 列已存在 */
    }
    try {
      this.sql.exec("ALTER TABLE tasks ADD COLUMN fail_streak INTEGER NOT NULL DEFAULT 0");
    } catch {
      /* 列已存在 */
    }
    try {
      this.sql.exec("ALTER TABLE tasks ADD COLUMN last_run_source TEXT");
    } catch {
      /* 列已存在 */
    }
    try {
      this.sql.exec("ALTER TABLE tasks ADD COLUMN auto_retry INTEGER NOT NULL DEFAULT 0");
    } catch {
      /* 列已存在 */
    }
    try {
      this.sql.exec("ALTER TABLE tasks ADD COLUMN extract_rules TEXT");
    } catch {
      /* 列已存在 */
    }
    try {
      this.sql.exec("ALTER TABLE tasks ADD COLUMN retry_policy TEXT");
    } catch {
      /* 列已存在 */
    }
    try {
      this.sql.exec("ALTER TABLE tasks ADD COLUMN retry_at INTEGER");
    } catch {
      /* 列已存在 */
    }
    try {
      this.sql.exec("ALTER TABLE tasks ADD COLUMN retry_attempt INTEGER NOT NULL DEFAULT 0");
    } catch {
      /* 列已存在 */
    }
    try {
      this.sql.exec("ALTER TABLE tasks ADD COLUMN retry_day TEXT");
    } catch {
      /* 列已存在 */
    }
    try {
      this.sql.exec("ALTER TABLE tasks ADD COLUMN retry_count_day INTEGER NOT NULL DEFAULT 0");
    } catch {
      /* 列已存在 */
    }
    try {
      this.sql.exec("ALTER TABLE deletions ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0");
    } catch {
      /* 列已存在 */
    }
    try {
      this.sql.exec("ALTER TABLE logs ADD COLUMN source TEXT");
    } catch {
      /* 列已存在 */
    }
    try {
      this.sql.exec("ALTER TABLE logs ADD COLUMN duration_ms INTEGER");
    } catch {
      /* 列已存在 */
    }
    try {
      this.sql.exec("ALTER TABLE hook_queue ADD COLUMN content_hash TEXT NOT NULL DEFAULT ''");
    } catch {
      /* 列已存在 */
    }
    try {
      this.sql.exec(
        "CREATE INDEX IF NOT EXISTS idx_hook_content ON hook_queue(channel_id, content_hash, created_at)",
      );
    } catch {
      /* 老表迁移失败时下次启动再建 */
    }
    try {
      this.sql.exec("ALTER TABLE monitor_hits ADD COLUMN source TEXT");
    } catch {
      /* 列已存在 */
    }
    try {
      this.sql.exec("ALTER TABLE monitor_hits ADD COLUMN source_username TEXT");
    } catch {
      /* 列已存在 */
    }
    try {
      this.sql.exec("ALTER TABLE monitor_hits ADD COLUMN source_id TEXT");
    } catch {
      /* 列已存在 */
    }
    try {
      this.sql.exec("ALTER TABLE monitor_hits ADD COLUMN forwarded_at INTEGER");
    } catch {
      /* 列已存在 */
    }
    try {
      this.sql.exec("ALTER TABLE monitors ADD COLUMN generation INTEGER NOT NULL DEFAULT 1");
    } catch {
      /* 列已存在 */
    }
    try {
      this.sql.exec("ALTER TABLE monitor_hits ADD COLUMN generation INTEGER NOT NULL DEFAULT 1");
    } catch {
      /* 列已存在 */
    }
    // 旧库升级：用升级前的 monitor.source 回填命中来源快照；无法确认来源的遗留 pending 转 uncertain
    this.migrateMonitorHits();
    try {
      this.sql.exec("DROP INDEX IF EXISTS idx_hits_dedupe");
      this.sql.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_hits_dedupe ON monitor_hits(monitor_id, generation, source_msg_id)",
      );
    } catch {
      /* 老表迁移失败时下次启动再建 */
    }
    try {
      this.sql.exec("CREATE INDEX IF NOT EXISTS idx_hits_forwarded ON monitor_hits(monitor_id, forwarded, forwarded_at)");
    } catch {
      /* 老表迁移失败时下次启动再建 */
    }
    try {
      this.migrateLegacyMonitorCooldown();
    } catch {
      /* 冷却键迁移失败不阻塞启动，读写时仍会兼容读取 */
    }
  }

  /** 统一的行查询：DO 的 SqlStorage 泛型约束较严，这里集中做一次断言 */
  private rows<T>(query: string, ...bindings: SqlStorageValue[]): T[] {
    return this.sql.exec(query, ...bindings).toArray() as unknown as T[];
  }

  /**
   * 旧库升级迁移（幂等）：
   * - 没有来源快照的命中用升级前的 monitors.source 回填（含 link 所需 username/id）；
   * - 无法确认来源（监控已不存在/来源无效）的遗留 pending 转为 uncertain，避免自动重试。
   */
  private migrateMonitorHits(): void {
    try {
      const unfinished = this.sql
        .exec<{
          id: number;
          monitor_id: number;
          source: string | null;
          source_username: string | null;
          source_id: string | null;
          status: string;
        }>(
          `SELECT id, monitor_id, source, source_username, source_id, status
           FROM monitor_hits
           WHERE source IS NULL OR source_username IS NULL OR source_id IS NULL`,
        )
        .toArray();
      for (const row of unfinished) {
        const monitorRows = this.sql
          .exec<{ source: string }>("SELECT source FROM monitors WHERE id = ?", row.monitor_id)
          .toArray();
        const monitorTarget = monitorRows.length ? parseJson<Target | null>(monitorRows[0].source, null) : null;
        const parsedSource = row.source ? parseJson<Target | null>(row.source, null) : null;
        const snapshot = parsedSource ?? monitorTarget;
        if (!snapshot || (!snapshot.username && !snapshot.id)) {
          if (row.status === "pending") {
            this.sql.exec(
              "UPDATE monitor_hits SET status = 'uncertain', forwarded_at = NULL WHERE id = ?",
              row.id,
            );
          }
          continue;
        }
        this.sql.exec(
          "UPDATE monitor_hits SET source = ?, source_username = ?, source_id = ? WHERE id = ?",
          row.source ?? JSON.stringify(snapshot),
          row.source_username ?? snapshot.username ?? null,
          row.source_id ?? snapshot.id ?? null,
          row.id,
        );
      }
      this.sql.exec(
        "UPDATE monitor_hits SET status = 'uncertain', forwarded_at = NULL WHERE status = 'pending' AND source IS NULL",
      );
    } catch {
      /* 迁移在部分老库结构上失败不阻塞启动，下次再试 */
    }
  }

  // ---------- kv ----------
  getKv(key: string): string | null {
    const rows = this.sql.exec<{ value: string }>("SELECT value FROM kv WHERE key = ?", key).toArray();
    return rows.length ? rows[0].value : null;
  }

  setKv(key: string, value: string): void {
    this.sql.exec(
      "INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key,
      value,
    );
  }

  deleteKv(key: string): void {
    this.sql.exec("DELETE FROM kv WHERE key = ?", key);
  }

  getJson<T>(key: string, fallback: T): T {
    const raw = this.getKv(key);
    return raw ? parseJson<T>(raw, fallback) : fallback;
  }

  setJson(key: string, value: unknown): void {
    this.setKv(key, JSON.stringify(value));
  }

  // ---------- settings ----------
  getSettings(): Settings {
    return { ...DEFAULT_SETTINGS, ...this.getJson<Partial<Settings>>("settings", {}) };
  }

  saveSettings(patch: Partial<Settings>): Settings {
    const next = { ...this.getSettings(), ...patch };
    this.setJson("settings", next);
    return next;
  }

  // ---------- templates ----------
  listTemplates(): StoredTaskTemplate[] {
    return this.rows<TemplateRow>("SELECT * FROM templates ORDER BY updated_at DESC, created_at DESC, id ASC").map(
      rowToStoredTemplate,
    );
  }

  getTemplate(id: string): StoredTaskTemplate | null {
    const rows = this.rows<TemplateRow>("SELECT * FROM templates WHERE id = ?", id);
    return rows.length ? rowToStoredTemplate(rows[0]) : null;
  }

  countTemplates(): number {
    const rows = this.rows<{ n: number }>("SELECT COUNT(*) AS n FROM templates");
    return Number(rows[0]?.n ?? 0);
  }

  createTemplate(template: StoredTaskTemplate): StoredTaskTemplate {
    this.sql.exec(
      `INSERT INTO templates (id, name, description, author, version, min_app_version, category, tags, variables, task,
         source, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      template.id,
      template.name,
      template.description,
      template.author,
      template.version,
      template.minAppVersion,
      template.category,
      JSON.stringify(template.tags ?? []),
      JSON.stringify(template.variables ?? []),
      JSON.stringify(template.task),
      template.source,
      template.createdAt,
      template.updatedAt,
    );
    return this.getTemplate(template.id) ?? template;
  }

  /** 更新模板包内容（保留来源与创建时间） */
  updateTemplate(id: string, template: TaskTemplatePackage, now: number): StoredTaskTemplate | null {
    const current = this.getTemplate(id);
    if (!current) return null;
    this.sql.exec(
      `UPDATE templates SET name = ?, description = ?, author = ?, version = ?, min_app_version = ?, category = ?,
         tags = ?, variables = ?, task = ?, updated_at = ? WHERE id = ?`,
      template.name,
      template.description,
      template.author,
      template.version,
      template.minAppVersion,
      template.category,
      JSON.stringify(template.tags ?? []),
      JSON.stringify(template.variables ?? []),
      JSON.stringify(template.task),
      now,
      id,
    );
    return this.getTemplate(id);
  }

  deleteTemplate(id: string): void {
    this.sql.exec("DELETE FROM templates WHERE id = ?", id);
  }

  deleteTemplatesBySource(source: "mine" | "import"): void {
    this.sql.exec("DELETE FROM templates WHERE source = ?", source);
  }

  // ---------- tasks ----------
  listTasks(): Task[] {
    return this.rows<TaskRow>("SELECT * FROM tasks ORDER BY enabled DESC, next_run_at ASC, id ASC").map(rowToTask);
  }

  getTask(id: number): Task | null {
    const rows = this.sql.exec<TaskRow>("SELECT * FROM tasks WHERE id = ?", id).toArray();
    return rows.length ? rowToTask(rows[0]) : null;
  }

  findTask(query: string): Task | null {
    const trimmed = query.trim();
    if (!trimmed) return null;
    const numeric = Number(trimmed);
    if (Number.isInteger(numeric) && numeric > 0) {
      const byId = this.getTask(numeric);
      if (byId) return byId;
    }
    // LIKE 里的 % / _ 要转义，否则「删除 %」这类输入会一次匹配到不相干的任务
    const escaped = trimmed.replace(/[\\%_]/g, (char) => `\\${char}`);
    const rows = this.rows<TaskRow>(
      "SELECT * FROM tasks WHERE name LIKE ? ESCAPE '\\' ORDER BY id ASC LIMIT 1",
      `%${escaped}%`,
    );
    return rows.length ? rowToTask(rows[0]) : null;
  }

  /**
   * 找「同一个目标 + 同样的调度 + 同样的动作」的任务。
   * 用于阻止同一条触发配置被发多次、或反复点保存造成的重复任务（到点会连着发好几条）。
   */
  findDuplicateTask(input: TaskInput): Task | null {
    const fingerprint = taskFingerprint(input);
    if (!fingerprint) return null;
    for (const task of this.listTasks()) {
      if (taskFingerprint(task) !== fingerprint) continue;
      // 名字不同视为"有意为之"（比如同一动作跑到不同话题/不同备注），不拦
      if (task.name !== input.name) continue;
      return task;
    }
    return null;
  }

  createTask(input: TaskInput, now: number, nextRunAt: number | null): Task {
    this.sql.exec(
      `INSERT INTO tasks (name, name_auto, enabled, target, targets, thread_id, schedule, steps, success_keywords,
         timeout_seconds, step_delay_seconds, delete_after_seconds, cleanup_previous, auto_retry, retry_policy,
         extract_rules, group_name, next_run_at, retry_at, retry_attempt, retry_day, retry_count_day,
         last_run_at, last_result, last_message, source, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.name,
      input.nameAuto === undefined ? null : input.nameAuto ? 1 : 0,
      input.enabled ? 1 : 0,
      JSON.stringify(input.target),
      input.targets && input.targets.length > 1 ? JSON.stringify(input.targets) : null,
      input.threadId ?? null,
      JSON.stringify(input.schedule),
      JSON.stringify(input.steps),
      JSON.stringify(input.successKeywords ?? []),
      input.timeoutSeconds ?? 30,
      input.stepDelaySeconds ?? 3,
      input.deleteAfterSeconds ?? 0,
      input.cleanupPrevious ? 1 : 0,
      input.autoRetry === true ? 1 : 0,
      input.retryPolicy ? JSON.stringify(input.retryPolicy) : null,
      input.extractRules && input.extractRules.length ? JSON.stringify(input.extractRules) : null,
      input.group ?? null,
      nextRunAt,
      null,
      0,
      null,
      0,
      input.lastRunAt ?? null,
      input.lastResult ?? null,
      input.lastMessage ?? null,
      input.source ?? "ui",
      now,
      now,
    );
    const row = this.sql.exec<TaskRow>("SELECT * FROM tasks ORDER BY id DESC LIMIT 1").toArray()[0];
    return rowToTask(row);
  }

  updateTask(id: number, patch: Partial<TaskInput>, now: number): Task | null {
    const current = this.getTask(id);
    if (!current) return null;
    const merged: Task = {
      ...current,
      ...patch,
      id: current.id,
      createdAt: current.createdAt,
      updatedAt: now,
    } as Task;
    // 停用（或从停用恢复启用）时清掉待重试链（保留当日已发起次数），避免旧 retry_at 在重新启用后复活
    const resetRetry = !merged.enabled || (!current.enabled && merged.enabled);
    const retryAt = resetRetry ? null : (merged.retryAt ?? null);
    const retryAttempt = resetRetry ? 0 : (merged.retryAttempt ?? 0);
    const retryDay = merged.retryDay ?? null;
    const retryCountDay = merged.retryCountDay ?? 0;

    this.sql.exec(
      `UPDATE tasks SET name = ?, name_auto = ?, enabled = ?, target = ?, targets = ?, thread_id = ?, schedule = ?, steps = ?,
         success_keywords = ?, timeout_seconds = ?, step_delay_seconds = ?, delete_after_seconds = ?,
         cleanup_previous = ?, auto_retry = ?, retry_policy = ?, extract_rules = ?, group_name = ?, next_run_at = ?,
         retry_at = ?, retry_attempt = ?, retry_day = ?, retry_count_day = ?,
         last_run_at = ?, last_result = ?, last_message = ?,
         last_detail = ?, updated_at = ?
       WHERE id = ?`,
      merged.name,
      merged.nameAuto === undefined ? null : merged.nameAuto ? 1 : 0,
      merged.enabled ? 1 : 0,
      JSON.stringify(merged.target),
      merged.targets && merged.targets.length > 1 ? JSON.stringify(merged.targets) : null,
      merged.threadId ?? null,
      JSON.stringify(merged.schedule),
      JSON.stringify(merged.steps),
      JSON.stringify(merged.successKeywords ?? []),
      merged.timeoutSeconds ?? 30,
      merged.stepDelaySeconds ?? 3,
      merged.deleteAfterSeconds ?? 0,
      merged.cleanupPrevious ? 1 : 0,
      merged.autoRetry === true ? 1 : 0,
      merged.retryPolicy ? JSON.stringify(merged.retryPolicy) : null,
      merged.extractRules && merged.extractRules.length ? JSON.stringify(merged.extractRules) : null,
      merged.group ?? null,
      merged.nextRunAt ?? null,
      retryAt,
      retryAttempt,
      retryDay,
      retryCountDay,
      merged.lastRunAt ?? null,
      merged.lastResult ?? null,
      merged.lastMessage ?? null,
      merged.lastDetail ?? null,
      now,
      id,
    );
    return this.getTask(id);
  }

  /**
   * 把某个分组下的任务整体改名（`from` 为空字符串表示「未分组」）。
   * 返回被改动的任务数。
   */
  renameGroup(from: string, to: string, now: number): number {
    const normalize = (value: string) => (value ?? "").trim();
    const target = normalize(from);
    const next = normalize(to);
    const rows = this.rows<{ id: number; group_name: string | null }>("SELECT id, group_name FROM tasks");
    const ids = rows.filter((row) => normalize(row.group_name ?? "") === target).map((row) => row.id);
    // 单条 UPDATE ... IN (...) 原子完成；DO SQLite 绑定参数上限 100，每块 90 个 id + 2 个 SET 参数留余量
    for (let offset = 0; offset < ids.length; offset += 90) {
      const chunk = ids.slice(offset, offset + 90);
      this.sql.exec(
        `UPDATE tasks SET group_name = ?, updated_at = ? WHERE id IN (${chunk.map(() => "?").join(",")})`,
        next || null,
        now,
        ...chunk,
      );
    }
    return ids.length;
  }

  setTaskNextRun(id: number, nextRunAt: number | null): void {
    this.sql.exec("UPDATE tasks SET next_run_at = ? WHERE id = ?", nextRunAt, id);
  }

  recordRun(
    id: number,
    result: "ok" | "fail",
    message: string,
    detail: string | null,
    now: number,
    source: "auto" | "manual" = "auto",
  ): void {
    this.sql.exec(
      `UPDATE tasks SET last_run_at = ?, last_result = ?, last_run_source = ?, last_message = ?, last_detail = ?,
         fail_streak = CASE WHEN ? = 'ok' THEN 0 ELSE fail_streak + 1 END, updated_at = ?
       WHERE id = ?`,
      now,
      result,
      source,
      message,
      detail,
      result,
      now,
      id,
    );
  }

  failStreakOf(id: number): number {
    const rows = this.rows<{ fail_streak: number | null }>("SELECT fail_streak FROM tasks WHERE id = ?", id);
    return rows.length ? Number(rows[0].fail_streak ?? 0) : 0;
  }


  deleteTask(id: number): void {
    this.sql.exec("DELETE FROM tasks WHERE id = ?", id);
    this.sql.exec("DELETE FROM logs WHERE task_id = ?", id);
    this.sql.exec("DELETE FROM metrics WHERE task_id = ?", id);
    this.deleteKv(`task:${id}:sent`);
    // 多目标时按目标分键存过 sent，还有各类通知的节流时间，一并清掉。
    // 通知节流的 key 形如 notify:<事件>:<任务 id>:at（见 agent.ts 的 notifyEvent）；
    // 带主体键的告警节流 key 形如 notify:<事件>:task:<id>:rule:<ruleId>:at。
    this.sql.exec("DELETE FROM kv WHERE key LIKE ?", `task:${id}:sent:%`);
    this.sql.exec("DELETE FROM kv WHERE key LIKE ?", `notify:%:${id}:at`);
    this.sql.exec("DELETE FROM kv WHERE key LIKE ?", `notify:%:task:${id}:%`);
    this.sql.exec("DELETE FROM kv WHERE key LIKE ?", `notify:metric_alert:task:${id}:%`);
    this.deleteKv(`live:${id}`);
  }

  dueTasks(now: number, limit = 20): Task[] {
    return this.sql
      .exec<TaskRow>(
        `SELECT * FROM tasks WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?
           AND retry_at IS NULL ORDER BY next_run_at ASC LIMIT ?`,
        now,
        limit,
      )
      .toArray()
      .map(rowToTask);
  }

  /** 到期的重试任务（独立于 next_run_at） */
  dueRetries(now: number, limit = 20): Task[] {
    return this.sql
      .exec<TaskRow>(
        `SELECT * FROM tasks WHERE enabled = 1 AND retry_at IS NOT NULL AND retry_at <= ?
         ORDER BY retry_at ASC, id ASC LIMIT ?`,
        now,
        limit,
      )
      .toArray()
      .map(rowToTask);
  }

  earliestNextRun(): number | null {
    const rows = this.sql
      .exec<{ next: number | null }>(
        "SELECT MIN(next_run_at) AS next FROM tasks WHERE enabled = 1 AND next_run_at IS NOT NULL AND retry_at IS NULL",
      )
      .toArray();
    return rows.length ? rows[0].next : null;
  }

  earliestRetryAt(): number | null {
    const rows = this.sql
      .exec<{ next: number | null }>(
        "SELECT MIN(retry_at) AS next FROM tasks WHERE enabled = 1 AND retry_at IS NOT NULL",
      )
      .toArray();
    return rows.length ? rows[0].next : null;
  }

  /** 写入重试链状态：不碰 next_run_at / fail_streak */
  setRetryState(
    id: number,
    state: { retryAt: number; retryAttempt: number; retryDay: string; retryCountDay: number },
    now: number,
  ): void {
    this.sql.exec(
      `UPDATE tasks SET retry_at = ?, retry_attempt = ?, retry_day = ?, retry_count_day = ?, updated_at = ?
       WHERE id = ?`,
      state.retryAt,
      state.retryAttempt,
      state.retryDay,
      state.retryCountDay,
      now,
      id,
    );
  }

  /** 连接/会话不可用时延后未尝试的重试，不消耗 retry_attempt / 每日计数 */
  postponeRetry(id: number, retryAt: number, now: number): void {
    this.sql.exec("UPDATE tasks SET retry_at = ?, updated_at = ? WHERE id = ?", retryAt, now, id);
  }

  /** 成功终态：清空整条重试链与每日计数 */
  clearRetryAll(id: number, now: number): void {
    this.sql.exec(
      `UPDATE tasks SET retry_at = NULL, retry_attempt = 0, retry_day = NULL, retry_count_day = 0, updated_at = ?
       WHERE id = ?`,
      now,
      id,
    );
  }

  /** 终态失败 / 手动清残留：清掉待重试时间并重置链内计数，保留当日已发起次数 */
  clearRetryPending(id: number, now: number): void {
    this.sql.exec(
      "UPDATE tasks SET retry_at = NULL, retry_attempt = 0, updated_at = ? WHERE id = ?",
      now,
      id,
    );
  }

  // ---------- logs ----------
  addLog(input: LogInput): LogEntry {
    const entry = buildLogEntry(input);
    this.sql.exec(
      "INSERT INTO logs (task_id, task_name, at, ok, level, message, detail, source, duration_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      entry.taskId,
      entry.taskName,
      entry.at,
      entry.ok ? 1 : 0,
      entry.level,
      entry.message,
      entry.detail,
      entry.source ?? "system",
      entry.durationMs ?? null,
    );
    // 只保留最近 2000 条，避免 DO 存储无限增长
    this.sql.exec("DELETE FROM logs WHERE id <= (SELECT MAX(id) - 2000 FROM logs)");
    const row = this.sql.exec<LogRow>("SELECT * FROM logs ORDER BY id DESC LIMIT 1").toArray()[0];
    return rowToLog(row);
  }

  /** 覆盖某条日志的详情（数据提取结果并入任务执行日志时用） */
  updateLogDetail(id: number, detail: string | null): void {
    this.sql.exec("UPDATE logs SET detail = ? WHERE id = ?", detail, id);
  }

  /**
   * 日志列表（游标分页）。
   * @param options.beforeId 只取 id 更小的（「加载更多」）—— 比 page/pageSize 稳，插入新日志不会跳行
   * @param options.level "ok"（成功）/ "fail"（失败）/ 具体 level
   */
  /** 日志筛选条件（分页 + 任务 + 级别 + 关键字） */
  private logFilter(options: LogFilter): { where: string; bindings: SqlStorageValue[] } {
    const where: string[] = [];
    const bindings: SqlStorageValue[] = [];

    if (options.taskId) {
      where.push("task_id = ?");
      bindings.push(options.taskId);
    }
    if (options.beforeId) {
      where.push("id < ?");
      bindings.push(options.beforeId);
    }
    if (options.since) {
      where.push("at >= ?");
      bindings.push(options.since);
    }
    if (options.level === "ok") where.push("ok = 1");
    else if (options.level === "fail") where.push("ok = 0");
    else if (options.level) {
      where.push("level = ?");
      bindings.push(options.level);
    }
    const query = (options.query ?? "").trim();
    if (query) {
      // LIKE 通配符要转义，避免 `%` 一把梭
      const escaped = query.slice(0, 60).replace(/[\\%_]/g, (char) => `\\${char}`);
      where.push("(message LIKE ? ESCAPE '\\' OR task_name LIKE ? ESCAPE '\\')");
      bindings.push(`%${escaped}%`, `%${escaped}%`);
    }

    return { where: where.length ? `WHERE ${where.join(" AND ")}` : "", bindings };
  }

  listLogs(options: LogFilter = {}): LogEntry[] {
    const limit = Math.max(1, Math.min(200, options.limit ?? 100));
    const offset = Math.max(0, Math.min(1_000_000, options.offset ?? 0));
    const { where, bindings } = this.logFilter(options);
    const sql = `SELECT * FROM logs ${where} ORDER BY id DESC LIMIT ? OFFSET ?`;
    return this.rows<LogRow>(sql, ...bindings, limit, offset).map(rowToLog);
  }

  /** 当前筛选条件下的总条数（前端显示"已加载 x / 共 y"） */
  countLogs(options: LogFilter = {}): number {
    const { where, bindings } = this.logFilter({ ...options, beforeId: null });
    const rows = this.rows<{ total: number | null }>(`SELECT COUNT(*) AS total FROM logs ${where}`, ...bindings);
    return rows.length ? Number(rows[0].total ?? 0) : 0;
  }

  /**
   * 区间内已通知的指标告警次数（日报摘要用）。
   * 新数据写在任务执行日志 detail 的告警行里，老数据是独立的 system 日志，两边都统计。
   */
  countMetricAlertLogsSince(since: number): number {
    const rows = this.rows<{ source: string | null; message: string; detail: string | null }>(
      `SELECT source, message, detail FROM logs
       WHERE at >= ? AND (
         (source = 'system' AND (message LIKE '%指标阈值告警%' OR message LIKE '%指标变化告警%'))
         OR detail LIKE '%告警】%'
       )`,
      since,
    );
    let total = 0;
    for (const row of rows) {
      if (row.source === "system" && /指标(?:阈值|变化)告警/.test(row.message)) {
        total += 1;
        continue;
      }
      for (const line of String(row.detail ?? "").split("\n")) {
        const text = line.trim();
        if (/^! (?:\[[^\]]*\] )?「[^」]+」：.*（已通知）【(?:阈值|变化)告警】$/.test(text)) {
          total += 1;
        }
      }
    }
    return total;
  }

  clearLogs(): void {
    this.sql.exec("DELETE FROM logs");
  }

  // ---------- 事件计数（只记事件名 + 时间，不记内容） ----------
  recordEvent(name: string): void {
    const at = Date.now();
    const key = name.slice(0, 40);
    // 累计总数单独存 kv：events 表每类只留 5000 条，用它统计会静默封顶
    const totalKey = `event:total:${key}`;
    this.setKv(totalKey, String(Number(this.getKv(totalKey) ?? 0) + 1));
    this.sql.exec("INSERT INTO events (name, at) VALUES (?, ?)", key, at);
    // 每类事件只留最近 5000 条，避免无限增长
    this.sql.exec(
      "DELETE FROM events WHERE name = ? AND id <= (SELECT MAX(id) - 5000 FROM events WHERE name = ?)",
      key,
      key,
    );
  }

  /** 取某类事件在 since 之后的样本（用于趋势图） */
  listEventSamples(prefix: string, since: number): Array<{ name: string; at: number }> {
    return this.sql
      .exec("SELECT name, at FROM events WHERE name LIKE ? AND at >= ? ORDER BY at", `${prefix}%`, since)
      .toArray() as unknown as Array<{ name: string; at: number }>;
  }

  countEvent(name: string): number {
    // 优先用累计计数器（不受 5000 条上限影响）
    const totalKey = `event:total:${name}`;
    const stored = this.getKv(totalKey);
    if (stored !== null && stored !== undefined) return Number(stored) || 0;

    // 老部署第一次读：用现有条数初始化计数器，再写回去，避免升级后数字突然变 0
    const rows = this.rows<{ total: number | null }>("SELECT COUNT(*) AS total FROM events WHERE name = ?", name);
    const legacy = rows.length ? Number(rows[0].total ?? 0) : 0;
    this.setKv(totalKey, String(legacy));
    return legacy;
  }

  firstEventAt(name: string): number | null {
    const rows = this.rows<{ at: number | null }>("SELECT MIN(at) AS at FROM events WHERE name = ?", name);
    return rows.length ? rows[0].at : null;
  }

  // ---------- 登录尝试（限速） ----------
  /** 窗口内该 IP 的失败次数 */
  countAuthFailures(ip: string, since: number): number {
    const rows = this.rows<{ failures: number | null }>(
      "SELECT COUNT(*) AS failures FROM auth_attempts WHERE ip = ? AND ok = 0 AND at > ?",
      ip.slice(0, 64),
      since,
    );
    return rows.length ? Number(rows[0].failures ?? 0) : 0;
  }

  /**
   * 原子占一次登录尝试名额：窗口内已满时不再插入，避免封禁后的请求持续扩表并续期。
   */
  reserveAuthFailure(
    ip: string,
    at: number,
    limit: number,
    windowMs: number,
  ): { allowed: boolean; failures: number; justLocked: boolean } {
    const key = ip.slice(0, 64);
    const failures = this.countAuthFailures(key, at - windowMs);
    if (failures >= limit) {
      return { allowed: false, failures, justLocked: false };
    }
    this.sql.exec("INSERT INTO auth_attempts (ip, at, ok) VALUES (?, ?, 0)", key, at);
    this.sql.exec("DELETE FROM auth_attempts WHERE at < ?", at - 24 * 3600_000);
    const next = failures + 1;
    return { allowed: true, failures: next, justLocked: next === limit };
  }

  clearAuthAttempts(ip: string): void {
    this.sql.exec("DELETE FROM auth_attempts WHERE ip = ?", ip.slice(0, 64));
  }

  // ---------- 待删除消息（延迟删除） ----------
  addDeletion(chat: string, msgIds: number[], dueAt: number): void {
    if (!msgIds.length) return;
    this.sql.exec(
      "INSERT INTO deletions (chat, msg_ids, due_at) VALUES (?, ?, ?)",
      chat,
      JSON.stringify(msgIds),
      dueAt,
    );
  }

  dueDeletions(now: number): Array<{ id: number; chat: string; msgIds: number[]; attempts: number }> {
    return this.sql
      .exec<{ id: number; chat: string; msg_ids: string; due_at: number; attempts: number | null }>(
        "SELECT * FROM deletions WHERE due_at <= ? LIMIT 20",
        now,
      )
      .toArray()
      .map((row) => ({
        id: row.id,
        chat: row.chat,
        msgIds: parseJson<number[]>(row.msg_ids, []),
        attempts: Number(row.attempts ?? 0),
      }));
  }

  nextDeletionAt(): number | null {
    const rows = this.sql
      .exec<{ next: number | null }>("SELECT MIN(due_at) AS next FROM deletions")
      .toArray();
    return rows.length ? rows[0].next : null;
  }

  deleteDeletion(id: number): void {
    this.sql.exec("DELETE FROM deletions WHERE id = ?", id);
  }

  /** 删除失败：次数 +1 并顺延下次重试时间（返回累计失败次数） */
  postponeDeletion(id: number, dueAt: number): number {
    this.sql.exec("UPDATE deletions SET attempts = attempts + 1, due_at = ? WHERE id = ?", dueAt, id);
    const rows = this.rows<{ attempts: number | null }>("SELECT attempts FROM deletions WHERE id = ?", id);
    return rows.length ? Number(rows[0].attempts ?? 0) : 0;
  }

  // ---------- 入站 Webhook 通道 / 队列 ----------
  listHookChannels(): HookChannelRecord[] {
    return this.rows<HookChannelRow>("SELECT * FROM hook_channels ORDER BY created_at DESC, id DESC").map(
      rowToHookChannel,
    );
  }

  getHookChannel(id: string): HookChannelRecord | null {
    const rows = this.rows<HookChannelRow>("SELECT * FROM hook_channels WHERE id = ?", id);
    return rows.length ? rowToHookChannel(rows[0]) : null;
  }

  createHookChannel(channel: HookChannelRecord): HookChannelRecord {
    this.sql.exec(
      `INSERT INTO hook_channels (id, name, target, thread_id, template, token_hash, hmac_secret, enabled,
         rate_per_minute, rate_per_day, created_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      channel.id,
      channel.name,
      JSON.stringify(channel.target),
      channel.threadId,
      channel.template,
      channel.tokenHash,
      channel.hmacSecret,
      channel.enabled ? 1 : 0,
      channel.ratePerMinute,
      channel.ratePerDay,
      channel.createdAt,
      channel.lastUsedAt,
    );
    return this.getHookChannel(channel.id) ?? channel;
  }

  updateHookChannel(
    id: string,
    patch: HookChannelPatch & { tokenHash?: string },
  ): HookChannelRecord | null {
    const current = this.getHookChannel(id);
    if (!current) return null;
    const next: HookChannelRecord = {
      ...current,
      ...patch,
      id: current.id,
      tokenHash: patch.tokenHash ?? current.tokenHash,
      hmacSecret: current.hmacSecret,
      createdAt: current.createdAt,
    };
    this.sql.exec(
      `UPDATE hook_channels SET name = ?, target = ?, thread_id = ?, template = ?, token_hash = ?, hmac_secret = ?,
         enabled = ?, rate_per_minute = ?, rate_per_day = ?
       WHERE id = ?`,
      next.name,
      JSON.stringify(next.target),
      next.threadId,
      next.template,
      next.tokenHash,
      next.hmacSecret,
      next.enabled ? 1 : 0,
      next.ratePerMinute,
      next.ratePerDay,
      id,
    );
    return this.getHookChannel(id);
  }

  touchHookChannel(id: string, at: number): void {
    this.sql.exec("UPDATE hook_channels SET last_used_at = ? WHERE id = ?", at, id);
  }

  deleteHookChannel(id: string): boolean {
    if (!this.getHookChannel(id)) return false;
    this.sql.exec("DELETE FROM hook_channels WHERE id = ?", id);
    this.sql.exec("DELETE FROM hook_queue WHERE channel_id = ?", id);
    this.deleteKvPrefix(`hook:rl:ch:${id}`);
    this.deleteKv(`hook:dedupe:${id}`);
    this.deleteKvPrefix(`hook:dedupe:${id}:`);
    return true;
  }

  findHookQueueByIdempotency(channelId: string, idempotencyKey: string): HookQueueRecord | null {
    const rows = this.rows<HookQueueRow>(
      "SELECT * FROM hook_queue WHERE channel_id = ? AND idempotency_key = ?",
      channelId,
      idempotencyKey,
    );
    return rows.length ? rowToHookQueue(rows[0]) : null;
  }

  getHookQueue(id: number): HookQueueRecord | null {
    const rows = this.rows<HookQueueRow>("SELECT * FROM hook_queue WHERE id = ?", id);
    return rows.length ? rowToHookQueue(rows[0]) : null;
  }

  findRecentHookQueueByContentHash(
    channelId: string,
    contentHash: string,
    since: number,
  ): HookQueueRecord | null {
    const rows = this.rows<HookQueueRow>(
      `SELECT * FROM hook_queue
       WHERE channel_id = ? AND content_hash = ? AND created_at >= ? AND status IN ('pending', 'sent')
       ORDER BY id DESC LIMIT 1`,
      channelId,
      contentHash,
      since,
    );
    return rows.length ? rowToHookQueue(rows[0]) : null;
  }

  insertHookQueue(entry: {
    channelId: string;
    idempotencyKey: string | null;
    payload: string;
    contentHash: string;
    now: number;
  }): number {
    this.sql.exec(
      `INSERT INTO hook_queue (channel_id, idempotency_key, payload, content_hash, status, attempts, next_attempt_at, created_at)
       VALUES (?, ?, ?, ?, 'pending', 0, ?, ?)`,
      entry.channelId,
      entry.idempotencyKey,
      entry.payload,
      entry.contentHash,
      entry.now,
      entry.now,
    );
    const rows = this.rows<{ id: number }>("SELECT last_insert_rowid() AS id");
    return Number(rows[0]?.id ?? 0);
  }

  dueHookQueue(now: number, limit = 20): HookQueueRecord[] {
    return this.rows<HookQueueRow>(
      `SELECT * FROM hook_queue WHERE status = 'pending' AND next_attempt_at <= ?
       ORDER BY next_attempt_at ASC, id ASC LIMIT ?`,
      now,
      limit,
    ).map(rowToHookQueue);
  }

  nextHookPendingAt(): number | null {
    const rows = this.rows<{ next: number | null }>(
      "SELECT MIN(next_attempt_at) AS next FROM hook_queue WHERE status = 'pending'",
    );
    return rows.length ? rows[0].next : null;
  }

  markHookSent(id: number, at: number): void {
    this.sql.exec("UPDATE hook_queue SET status = 'sent', sent_at = ?, error = NULL WHERE id = ?", at, id);
  }

  markHookRetry(id: number, attempts: number, nextAttemptAt: number, error: string): void {
    this.sql.exec(
      "UPDATE hook_queue SET attempts = ?, next_attempt_at = ?, error = ? WHERE id = ?",
      attempts,
      nextAttemptAt,
      error,
      id,
    );
  }

  markHookFailed(id: number, attempts: number, error: string): void {
    this.sql.exec(
      "UPDATE hook_queue SET status = 'failed', attempts = ?, error = ? WHERE id = ?",
      attempts,
      error,
      id,
    );
  }

  /** 分批清理已结束的投递记录：单次最多删除 limit 行（默认 200），返回实际删除数 */
  pruneHookQueue(before: number, limit = 200): number {
    const capped = Math.max(1, Math.min(200, Math.floor(limit)));
    this.sql.exec(
      `DELETE FROM hook_queue WHERE id IN (
         SELECT id FROM hook_queue
         WHERE status IN ('sent', 'failed') AND COALESCE(sent_at, created_at) < ?
         ORDER BY id ASC LIMIT ?
       )`,
      before,
      capped,
    );
    const rows = this.rows<{ changes: number | null }>("SELECT changes() AS changes");
    return rows.length ? Number(rows[0].changes ?? 0) : 0;
  }

  listHookDeliveries(channelId: string, limit = 20): HookQueueRecord[] {
    return this.rows<HookQueueRow>(
      "SELECT * FROM hook_queue WHERE channel_id = ? ORDER BY id DESC LIMIT ?",
      channelId,
      Math.max(1, Math.min(100, limit)),
    ).map(rowToHookQueue);
  }

  lastHookDelivery(channelId: string): HookQueueRecord | null {
    const rows = this.rows<HookQueueRow>(
      "SELECT * FROM hook_queue WHERE channel_id = ? ORDER BY id DESC LIMIT 1",
      channelId,
    );
    return rows.length ? rowToHookQueue(rows[0]) : null;
  }

  /** 本地日已受理（入队，含待发送 / 已发送 / 失败）条数，与每日限额口径一致 */
  countHookAcceptedSince(channelId: string, since: number): number {
    const rows = this.rows<{ total: number | null }>(
      "SELECT COUNT(*) AS total FROM hook_queue WHERE channel_id = ? AND created_at >= ?",
      channelId,
      since,
    );
    return rows.length ? Number(rows[0].total ?? 0) : 0;
  }

  deleteKvPrefix(prefix: string): void {
    this.sql.exec("DELETE FROM kv WHERE key LIKE ? ESCAPE '\\'", `${escapeLike(prefix)}%`);
  }

  // ---------- 指标时间序列（回复数据提取） ----------
  insertMetric(entry: Omit<MetricPoint, "id">): MetricPoint {
    this.sql.exec(
      `INSERT INTO metrics (task_id, target_key, rule_id, rule_name, value_num, value_text, raw, at, log_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      entry.taskId,
      entry.targetKey,
      entry.ruleId,
      entry.ruleName,
      entry.valueNum,
      entry.valueText,
      entry.raw,
      entry.at,
      entry.logId,
    );
    const row = this.sql.exec<MetricRow>("SELECT * FROM metrics ORDER BY id DESC LIMIT 1").toArray()[0];
    return rowToMetric(row);
  }

  listMetrics(filter: {
    taskId?: number | null;
    targetKey?: string | null;
    ruleId?: string | null;
    since?: number | null;
    until?: number | null;
    limit?: number;
  } = {}): MetricPoint[] {
    const where: string[] = [];
    const bindings: SqlStorageValue[] = [];
    if (filter.taskId) {
      where.push("task_id = ?");
      bindings.push(filter.taskId);
    }
    if (filter.targetKey) {
      where.push("target_key = ?");
      bindings.push(filter.targetKey.slice(0, 200));
    }
    if (filter.ruleId) {
      where.push("rule_id = ?");
      bindings.push(filter.ruleId.slice(0, 40));
    }
    if (filter.since) {
      where.push("at >= ?");
      bindings.push(filter.since);
    }
    if (filter.until) {
      where.push("at <= ?");
      bindings.push(filter.until);
    }
    const limit = Math.max(1, Math.min(10_000, filter.limit ?? 5000));
    const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    // 取最近 limit 个点再按时间升序返回，避免长序列截断掉最新数据
    return this.rows<MetricRow>(
      `SELECT * FROM (
         SELECT * FROM metrics ${clause} ORDER BY at DESC, id DESC LIMIT ?
       ) ORDER BY at ASC, id ASC`,
      ...bindings,
      limit,
    ).map(rowToMetric);
  }

  /** 区间内全部指标点（按时间升序），供趋势图使用，不受 listMetrics 的 5000 点上限影响 */
  listAllMetrics(filter: {
    taskId?: number | null;
    targetKey?: string | null;
    ruleId?: string | null;
    since?: number | null;
    until?: number | null;
  } = {}): MetricPoint[] {
    const where: string[] = [];
    const bindings: SqlStorageValue[] = [];
    if (filter.taskId) {
      where.push("task_id = ?");
      bindings.push(filter.taskId);
    }
    if (filter.targetKey) {
      where.push("target_key = ?");
      bindings.push(filter.targetKey.slice(0, 200));
    }
    if (filter.ruleId) {
      where.push("rule_id = ?");
      bindings.push(filter.ruleId.slice(0, 40));
    }
    if (filter.since) {
      where.push("at >= ?");
      bindings.push(filter.since);
    }
    if (filter.until) {
      where.push("at <= ?");
      bindings.push(filter.until);
    }
    const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    return this.rows<MetricRow>(
      `SELECT * FROM metrics ${clause} ORDER BY at ASC, id ASC`,
      ...bindings,
    ).map(rowToMetric);
  }

  lastMetric(taskId: number, targetKey: string, ruleId: string): MetricPoint | null {
    const rows = this.rows<MetricRow>(
      `SELECT * FROM metrics WHERE task_id = ? AND target_key = ? AND rule_id = ?
       ORDER BY at DESC, id DESC LIMIT 1`,
      taskId,
      targetKey,
      ruleId,
    );
    return rows.length ? rowToMetric(rows[0]) : null;
  }

  metricAtOrBefore(taskId: number, targetKey: string, ruleId: string, at: number): MetricPoint | null {
    const rows = this.rows<MetricRow>(
      `SELECT * FROM metrics WHERE task_id = ? AND target_key = ? AND rule_id = ? AND at <= ?
       ORDER BY at DESC, id DESC LIMIT 1`,
      taskId,
      targetKey,
      ruleId,
      at,
    );
    return rows.length ? rowToMetric(rows[0]) : null;
  }

  /** 最近 N 个点，按时间升序返回（供迷你趋势线使用） */
  recentMetrics(taskId: number, targetKey: string, ruleId: string, limit = 14): MetricPoint[] {
    const capped = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = this.rows<MetricRow>(
      `SELECT * FROM metrics WHERE task_id = ? AND target_key = ? AND rule_id = ?
       ORDER BY at DESC, id DESC LIMIT ?`,
      taskId,
      targetKey,
      ruleId,
      capped,
    );
    return rows.reverse().map(rowToMetric);
  }

  metricGroups(): Array<{ taskId: number; targetKey: string; ruleId: string; lastAt: number }> {
    return this.rows<{ task_id: number; target_key: string; rule_id: string; last_at: number }>(
      `SELECT task_id, target_key, rule_id, MAX(at) AS last_at FROM metrics
       GROUP BY task_id, target_key, rule_id
       ORDER BY task_id ASC, rule_id ASC, target_key ASC`,
    ).map((row) => ({
      taskId: Number(row.task_id),
      targetKey: row.target_key,
      ruleId: row.rule_id,
      lastAt: Number(row.last_at ?? 0),
    }));
  }

  /**
   * 概览页批量查询：一次取出所有分组的最近 N 点与昨日/上周参考值，
   * 避免按分组逐条调用 lastMetric / recentMetrics / metricAtOrBefore 的 N+1 查询。
   * 语义与逐组查询保持一致：最近点按 (at, id) 倒序取第一条，趋势点按升序返回。
   */
  metricOverviewGroups(limit = 14): MetricOverviewGroup[] {
    const capped = Math.max(1, Math.min(200, Math.floor(limit)));
    const recentRows = this.rows<MetricRow>(
      `SELECT id, task_id, target_key, rule_id, rule_name, value_num, value_text, raw, at, log_id
       FROM (
         SELECT m.*, ROW_NUMBER() OVER (
           PARTITION BY m.task_id, m.target_key, m.rule_id
           ORDER BY m.at DESC, m.id DESC
         ) AS rn
         FROM metrics m
       )
       WHERE rn <= ?
       ORDER BY task_id ASC, rule_id ASC, target_key ASC, at ASC, id ASC`,
      capped,
    );
    if (!recentRows.length) return [];
    const refRows = this.rows<{
      task_id: number;
      target_key: string;
      rule_id: string;
      day_value_num: number | null;
      week_value_num: number | null;
      cumulative_sum: number | null;
      day_sum: number | null;
      week_sum: number | null;
    }>(
      `WITH latest AS (
         SELECT task_id, target_key, rule_id, at FROM (
           SELECT m.task_id, m.target_key, m.rule_id, m.at,
             ROW_NUMBER() OVER (
               PARTITION BY m.task_id, m.target_key, m.rule_id
               ORDER BY m.at DESC, m.id DESC
             ) AS rn
           FROM metrics m
         ) WHERE rn = 1
       )
       SELECT l.task_id, l.target_key, l.rule_id,
         (SELECT m.value_num FROM metrics m
          WHERE m.task_id = l.task_id AND m.target_key = l.target_key AND m.rule_id = l.rule_id
            AND m.at <= l.at - ?
          ORDER BY m.at DESC, m.id DESC LIMIT 1) AS day_value_num,
         (SELECT m.value_num FROM metrics m
          WHERE m.task_id = l.task_id AND m.target_key = l.target_key AND m.rule_id = l.rule_id
            AND m.at <= l.at - ?
          ORDER BY m.at DESC, m.id DESC LIMIT 1) AS week_value_num,
         (SELECT COALESCE(SUM(m.value_num), 0) FROM metrics m
          WHERE m.task_id = l.task_id AND m.target_key = l.target_key AND m.rule_id = l.rule_id
            AND m.value_num IS NOT NULL AND m.at <= l.at) AS cumulative_sum,
         (SELECT COALESCE(SUM(m.value_num), 0) FROM metrics m
          WHERE m.task_id = l.task_id AND m.target_key = l.target_key AND m.rule_id = l.rule_id
            AND m.value_num IS NOT NULL AND m.at <= l.at - ?) AS day_sum,
         (SELECT COALESCE(SUM(m.value_num), 0) FROM metrics m
          WHERE m.task_id = l.task_id AND m.target_key = l.target_key AND m.rule_id = l.rule_id
            AND m.value_num IS NOT NULL AND m.at <= l.at - ?) AS week_sum
       FROM latest l
       ORDER BY l.task_id ASC, l.rule_id ASC, l.target_key ASC`,
      DAY_MS,
      WEEK_MS,
      DAY_MS,
      WEEK_MS,
    );
    const refs = new Map<
      string,
      {
        day: number | null;
        week: number | null;
        cumulative: number;
        daySum: number;
        weekSum: number;
      }
    >();
    for (const row of refRows) {
      refs.set(metricGroupKey(row.task_id, row.target_key, row.rule_id), {
        day: row.day_value_num === null || row.day_value_num === undefined ? null : Number(row.day_value_num),
        week: row.week_value_num === null || row.week_value_num === undefined ? null : Number(row.week_value_num),
        cumulative: Number(row.cumulative_sum ?? 0),
        daySum: Number(row.day_sum ?? 0),
        weekSum: Number(row.week_sum ?? 0),
      });
    }
    const groups = new Map<string, MetricOverviewGroup>();
    for (const row of recentRows) {
      const point = rowToMetric(row);
      const key = metricGroupKey(point.taskId, point.targetKey, point.ruleId);
      const existing = groups.get(key);
      if (existing) {
        existing.recent.push(point);
        existing.latest = point;
        continue;
      }
      const ref = refs.get(key);
      groups.set(key, {
        taskId: point.taskId,
        targetKey: point.targetKey,
        ruleId: point.ruleId,
        latest: point,
        recent: [point],
        dayReferenceValueNum: ref?.day ?? null,
        weekReferenceValueNum: ref?.week ?? null,
        cumulativeSum: ref?.cumulative ?? 0,
        dayReferenceSum: ref?.daySum ?? 0,
        weekReferenceSum: ref?.weekSum ?? 0,
      });
    }
    return [...groups.values()];
  }

  /** 区间内原始指标点数（不受 listMetrics limit 影响） */
  countMetrics(since: number, until: number): number {
    const rows = this.rows<{ total: number | null }>(
      "SELECT COUNT(*) AS total FROM metrics WHERE at >= ? AND at <= ?",
      since,
      until,
    );
    return rows.length ? Number(rows[0].total ?? 0) : 0;
  }

  /** 区间内某任务+目标+规则的数值点求和（阈值告警「当日累计」依据用） */
  sumMetricValues(
    taskId: number,
    targetKey: string,
    ruleId: string,
    since: number,
    until: number,
  ): number {
    const rows = this.rows<{ total: number | null }>(
      `SELECT COALESCE(SUM(value_num), 0) AS total FROM metrics
       WHERE task_id = ? AND target_key = ? AND rule_id = ? AND value_num IS NOT NULL
         AND at >= ? AND at <= ?`,
      taskId,
      targetKey,
      ruleId,
      since,
      until,
    );
    return rows.length ? Number(rows[0].total ?? 0) : 0;
  }

  /**
   * 日报/周报区间指标聚合（SQL 分组，覆盖完整区间，避免 listMetrics 5000 点截断）：
   * 每个「任务 + 目标 + 规则」返回最新一条点、数值总和与数值点数。
   */
  metricDigestGroups(
    since: number,
    until: number,
  ): Array<{ latest: MetricPoint; sum: number; numericCount: number }> {
    const latestRows = this.rows<MetricRow>(
      `SELECT id, task_id, target_key, rule_id, rule_name, value_num, value_text, raw, at, log_id
       FROM (
         SELECT m.*, ROW_NUMBER() OVER (
           PARTITION BY m.task_id, m.target_key, m.rule_id
           ORDER BY m.at DESC, m.id DESC
         ) AS rn
         FROM metrics m
         WHERE m.at >= ? AND m.at <= ?
       )
       WHERE rn = 1
       ORDER BY task_id ASC, rule_id ASC, target_key ASC`,
      since,
      until,
    );
    if (!latestRows.length) return [];
    const sums = new Map<string, { sum: number; numericCount: number }>();
    for (const row of this.metricGroupSums({ since, until })) {
      sums.set(metricGroupKey(row.taskId, row.targetKey, row.ruleId), {
        sum: row.sum,
        numericCount: row.numericCount,
      });
    }
    return latestRows.map((row) => {
      const latest = rowToMetric(row);
      const agg = sums.get(metricGroupKey(latest.taskId, latest.targetKey, latest.ruleId));
      return { latest, sum: agg?.sum ?? 0, numericCount: agg?.numericCount ?? 0 };
    });
  }

  /**
   * 按「任务 + 目标 + 规则」分组的数值点求和（可选时间区间；不传区间为全部保留点）。
   * 供日报/周报累计总数、今日新增等展示口径批量查询，避免 N 次单组查询。
   */
  metricGroupSums(filter: { since?: number | null; until?: number | null } = {}): Array<{
    taskId: number;
    targetKey: string;
    ruleId: string;
    sum: number;
    numericCount: number;
  }> {
    const where: string[] = [];
    const bindings: SqlStorageValue[] = [];
    if (filter.since !== null && filter.since !== undefined) {
      where.push("at >= ?");
      bindings.push(filter.since);
    }
    if (filter.until !== null && filter.until !== undefined) {
      where.push("at <= ?");
      bindings.push(filter.until);
    }
    const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const rows = this.rows<{
      task_id: number;
      target_key: string;
      rule_id: string;
      sum_num: number | null;
      numeric_count: number | null;
    }>(
      `SELECT task_id, target_key, rule_id,
         SUM(CASE WHEN value_num IS NOT NULL THEN value_num ELSE 0 END) AS sum_num,
         SUM(CASE WHEN value_num IS NOT NULL THEN 1 ELSE 0 END) AS numeric_count
       FROM metrics ${clause}
       GROUP BY task_id, target_key, rule_id`,
      ...bindings,
    );
    return rows.map((row) => ({
      taskId: Number(row.task_id),
      targetKey: row.target_key,
      ruleId: row.rule_id,
      sum: row.sum_num === null || row.sum_num === undefined ? 0 : Number(row.sum_num),
      numericCount:
        row.numeric_count === null || row.numeric_count === undefined ? 0 : Number(row.numeric_count),
    }));
  }

  /** 最早一条指标的时间（用于安排下一次 400 天保留期清理） */
  oldestMetricAt(): number | null {
    const rows = this.rows<{ at: number | null }>("SELECT MIN(at) AS at FROM metrics");
    return rows.length ? rows[0].at : null;
  }

  /** 分批清理过期指标点：单次最多删除 limit 行（默认 200），返回实际删除数 */
  pruneMetrics(before: number, limit = 200): number {
    const capped = Math.max(1, Math.min(200, Math.floor(limit)));
    this.sql.exec(
      `DELETE FROM metrics WHERE id IN (
         SELECT id FROM metrics WHERE at < ? ORDER BY id ASC LIMIT ?
       )`,
      before,
      capped,
    );
    const rows = this.rows<{ changes: number | null }>("SELECT changes() AS changes");
    return rows.length ? Number(rows[0].changes ?? 0) : 0;
  }

  // ---------- 关键词监控 ----------
  listMonitors(): Monitor[] {
    return this.rows<MonitorRow>("SELECT * FROM monitors ORDER BY id ASC").map(rowToMonitor);
  }

  getMonitor(id: number): Monitor | null {
    const rows = this.rows<MonitorRow>("SELECT * FROM monitors WHERE id = ?", id);
    return rows.length ? rowToMonitor(rows[0]) : null;
  }

  countMonitors(): number {
    const rows = this.rows<{ total: number | null }>("SELECT COUNT(*) AS total FROM monitors");
    return rows.length ? Number(rows[0].total ?? 0) : 0;
  }

  countEnabledMonitors(): number {
    const rows = this.rows<{ total: number | null }>(
      "SELECT COUNT(*) AS total FROM monitors WHERE enabled = 1",
    );
    return rows.length ? Number(rows[0].total ?? 0) : 0;
  }

  createMonitor(monitor: Monitor, _now: number): Monitor {
    this.sql.exec(
      `INSERT INTO monitors (name, source, include, exclude, match_mode, use_regex, forward_to, notify,
         poll_minutes, quiet_hours, daily_cap, enabled, baseline_pending, last_message_id, last_poll_at,
         next_poll_at, backoff_until, generation, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      monitor.name,
      JSON.stringify(monitor.source),
      JSON.stringify(monitor.include),
      JSON.stringify(monitor.exclude),
      monitor.matchMode,
      monitor.useRegex ? 1 : 0,
      JSON.stringify(monitor.forwardTo),
      monitor.notify ? 1 : 0,
      monitor.pollMinutes,
      monitor.quietHours ? JSON.stringify(monitor.quietHours) : null,
      monitor.dailyCap,
      monitor.enabled ? 1 : 0,
      monitor.baselinePending ? 1 : 0,
      monitor.lastMessageId,
      monitor.lastPollAt,
      monitor.nextPollAt,
      monitor.backoffUntil,
      Math.max(1, Math.floor(monitor.generation ?? 1)),
      monitor.createdAt,
      monitor.updatedAt,
    );
    const rows = this.rows<{ id: number }>("SELECT last_insert_rowid() AS id");
    const id = Number(rows[0]?.id ?? 0);
    return this.getMonitor(id) ?? { ...monitor, id };
  }

  updateMonitor(id: number, patch: MonitorPatch, now: number): Monitor | null {
    const current = this.getMonitor(id);
    if (!current) return null;
    const next: Monitor = {
      ...current,
      ...patch,
      id: current.id,
      createdAt: current.createdAt,
      updatedAt: now,
    };
    this.sql.exec(
      `UPDATE monitors SET name = ?, source = ?, include = ?, exclude = ?, match_mode = ?, use_regex = ?,
         forward_to = ?, notify = ?, poll_minutes = ?, quiet_hours = ?, daily_cap = ?, enabled = ?,
         baseline_pending = ?, last_message_id = ?, last_poll_at = ?, next_poll_at = ?, backoff_until = ?,
         generation = ?, updated_at = ?
       WHERE id = ?`,
      next.name,
      JSON.stringify(next.source),
      JSON.stringify(next.include),
      JSON.stringify(next.exclude),
      next.matchMode,
      next.useRegex ? 1 : 0,
      JSON.stringify(next.forwardTo),
      next.notify ? 1 : 0,
      next.pollMinutes,
      next.quietHours ? JSON.stringify(next.quietHours) : null,
      next.dailyCap,
      next.enabled ? 1 : 0,
      next.baselinePending ? 1 : 0,
      next.lastMessageId ?? null,
      next.lastPollAt ?? null,
      next.nextPollAt ?? null,
      next.backoffUntil ?? null,
      Math.max(1, Math.floor(next.generation ?? 1)),
      now,
      id,
    );
    return this.getMonitor(id);
  }

  pauseMonitor(id: number, now: number): void {
    this.sql.exec(
      `UPDATE monitors SET enabled = 0, baseline_pending = 1, next_poll_at = NULL, backoff_until = NULL,
         updated_at = ?
       WHERE id = ?`,
      now,
      id,
    );
    this.finalizePendingMonitorHits(id);
  }

  deleteMonitor(id: number): boolean {
    if (!this.getMonitor(id)) return false;
    this.sql.exec("DELETE FROM monitors WHERE id = ?", id);
    this.sql.exec("DELETE FROM monitor_hits WHERE monitor_id = ?", id);
    this.sql.exec("DELETE FROM kv WHERE key LIKE ?", `notify:%:monitor:${id}:%`);
    this.sql.exec("DELETE FROM kv WHERE key LIKE ?", `notify:%:monitor:${id}:at`);
    return true;
  }

  /** 到期的监控：启用、next_poll_at 到期、不在退避中且不在账号级 FloodWait 冷却期 */
  dueMonitors(now: number, limit = 20): Monitor[] {
    const cooldown = this.getMonitorCooldownUntil();
    if (cooldown !== null && cooldown > now) return [];
    return this.rows<MonitorRow>(
      `SELECT * FROM monitors
       WHERE enabled = 1 AND next_poll_at IS NOT NULL AND next_poll_at <= ?
         AND (backoff_until IS NULL OR backoff_until <= ?)
       ORDER BY CASE WHEN COALESCE(backoff_until, 0) > next_poll_at THEN backoff_until ELSE next_poll_at END ASC,
         id ASC
       LIMIT ?`,
      now,
      now,
      limit,
    ).map(rowToMonitor);
  }

  /** 最早的监控唤醒时间（next_poll_at、backoff_until 与账号级冷却取较晚者） */
  earliestMonitorWakeAt(now?: number): number | null {
    const rows = this.rows<{ next: number | null }>(
      `SELECT MIN(CASE WHEN COALESCE(next_poll_at, 0) >= COALESCE(backoff_until, 0)
                       THEN next_poll_at ELSE backoff_until END) AS next
       FROM monitors
       WHERE enabled = 1 AND (next_poll_at IS NOT NULL OR backoff_until IS NOT NULL)`,
    );
    const next = rows.length ? rows[0].next : null;
    const cooldown = this.getMonitorCooldownUntil();
    const activeCooldown = cooldown !== null && (now === undefined || cooldown > now) ? cooldown : null;
    if (activeCooldown === null) return next;
    if (next === null || activeCooldown > next) return activeCooldown;
    return next;
  }

  /** 账号级监控冷却（FloodWait）：按 Telegram 账号 id 命名空间保存，所有监控共享 */
  private monitorAccountNamespace(accountId?: string): string {
    const explicit = String(accountId ?? "").trim();
    if (explicit) return explicit;
    const me = parseJson<{ id?: unknown } | null>(this.getKv("account:me") ?? "null", null);
    const id = me && me.id !== undefined && me.id !== null ? String(me.id).trim() : "";
    return id || "unknown";
  }

  /** 旧版本使用无命名空间的全局冷却键：迁移到当前账号命名空间并兼容读取 */
  private migrateLegacyMonitorCooldown(accountId?: string): void {
    const legacy = this.getKv("monitor:cooldownUntil");
    if (!legacy) return;
    const ns = this.monitorAccountNamespace(accountId);
    const value = Number(legacy);
    if (Number.isFinite(value) && value > 0) {
      const key = `monitor:cooldownUntil:${ns}`;
      const current = Number(this.getKv(key) ?? 0) || 0;
      if (value > current) this.setKv(key, String(Math.floor(value)));
    }
    this.deleteKv("monitor:cooldownUntil");
  }

  getMonitorCooldownUntil(accountId?: string): number | null {
    this.migrateLegacyMonitorCooldown(accountId);
    const raw = this.getKv(`monitor:cooldownUntil:${this.monitorAccountNamespace(accountId)}`);
    if (!raw) return null;
    const value = Number(raw);
    return Number.isFinite(value) && value > 0 ? value : null;
  }

  setMonitorCooldown(until: number, accountId?: string): void {
    if (!Number.isFinite(until) || until <= 0) return;
    this.migrateLegacyMonitorCooldown(accountId);
    const key = `monitor:cooldownUntil:${this.monitorAccountNamespace(accountId)}`;
    const current = this.getMonitorCooldownUntil(accountId) ?? 0;
    if (until > current) this.setKv(key, String(Math.floor(until)));
  }

  clearMonitorCooldown(accountId?: string): void {
    this.migrateLegacyMonitorCooldown(accountId);
    this.deleteKv(`monitor:cooldownUntil:${this.monitorAccountNamespace(accountId)}`);
  }

  /** 登出/切换账号：清理该账号的监控冷却与来源维度自身消息登记 */
  deleteMonitorAccountState(accountId?: string): void {
    const ns = this.monitorAccountNamespace(accountId);
    this.deleteKv(`monitor:cooldownUntil:${ns}`);
    this.deleteKv("monitor:cooldownUntil");
    this.deleteKvPrefix(`monitor:own:${ns}:`);
  }

  /** 最后一个引用该来源的监控删除/改走时回收该来源的自身消息登记 */
  deleteMonitorOwnForSource(sourceKey: string): void {
    const key = String(sourceKey ?? "").trim().toLowerCase();
    if (!key) return;
    this.sql.exec(
      "DELETE FROM kv WHERE key LIKE ? ESCAPE '\\'",
      `monitor:own:%:${escapeLike(key)}`,
    );
  }

  earliestMonitorNextPollAt(): number | null {
    const rows = this.rows<{ next: number | null }>(
      "SELECT MIN(next_poll_at) AS next FROM monitors WHERE enabled = 1 AND next_poll_at IS NOT NULL",
    );
    return rows.length ? rows[0].next : null;
  }

  earliestMonitorBackoffUntil(): number | null {
    const rows = this.rows<{ next: number | null }>(
      "SELECT MIN(backoff_until) AS next FROM monitors WHERE enabled = 1 AND backoff_until IS NOT NULL",
    );
    return rows.length ? rows[0].next : null;
  }

  insertMonitorHit(entry: {
    monitorId: number;
    sourceMsgId: number;
    generation?: number;
    source?: Target | null;
    matched: string | null;
    excerpt: string | null;
    at: number;
  }): { hit: MonitorHit; created: boolean } {
    const source = entry.source ?? null;
    const generation = Math.max(1, Math.floor(entry.generation ?? 1));
    this.sql.exec(
      `INSERT OR IGNORE INTO monitor_hits (monitor_id, source_msg_id, generation, source, source_username, source_id,
         matched, excerpt, status, forwarded, forwarded_at, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, NULL, ?)`,
      entry.monitorId,
      entry.sourceMsgId,
      generation,
      source ? JSON.stringify(source) : null,
      source?.username ?? null,
      source?.id ?? null,
      entry.matched,
      entry.excerpt,
      entry.at,
    );
    const changes = this.rows<{ changes: number | null }>("SELECT changes() AS changes");
    const created = Number(changes[0]?.changes ?? 0) > 0;
    const hit = this.getMonitorHitBySource(entry.monitorId, entry.sourceMsgId, generation);
    if (!hit) {
      return {
        created: false,
        hit: {
          id: 0,
          monitorId: entry.monitorId,
          sourceMsgId: entry.sourceMsgId,
          generation,
          matched: entry.matched,
          excerpt: entry.excerpt,
          status: "pending",
          forwarded: false,
          at: entry.at,
          source,
          sourceUsername: source?.username ?? null,
          sourceId: source?.id ?? null,
          forwardedAt: null,
        },
      };
    }
    return { hit, created };
  }

  getMonitorHit(id: number): MonitorHit | null {
    const rows = this.rows<MonitorHitRow>("SELECT * FROM monitor_hits WHERE id = ?", id);
    return rows.length ? rowToMonitorHit(rows[0]) : null;
  }

  getMonitorHitBySource(monitorId: number, sourceMsgId: number, generation?: number): MonitorHit | null {
    if (generation !== undefined) {
      const rows = this.rows<MonitorHitRow>(
        "SELECT * FROM monitor_hits WHERE monitor_id = ? AND source_msg_id = ? AND generation = ?",
        monitorId,
        sourceMsgId,
        Math.max(1, Math.floor(generation)),
      );
      return rows.length ? rowToMonitorHit(rows[0]) : null;
    }
    const rows = this.rows<MonitorHitRow>(
      "SELECT * FROM monitor_hits WHERE monitor_id = ? AND source_msg_id = ? ORDER BY id DESC LIMIT 1",
      monitorId,
      sourceMsgId,
    );
    return rows.length ? rowToMonitorHit(rows[0]) : null;
  }

  markMonitorHitSending(id: number): void {
    this.sql.exec("UPDATE monitor_hits SET status = 'sending' WHERE id = ?", id);
  }

  /**
   * 原子占用当日转发名额：统计发送日 forwarded_at 落在本地日内的已发送/在途命中，
   * 未达上限时置 sending 并写入 forwarded_at；自动重试与手动转发共用。
   */
  claimMonitorForward(
    hitId: number,
    monitorId: number,
    dailyCap: number,
    now: number,
    timezone: number,
  ): boolean {
    const dayStart = localDayStart(now, timezone);
    const dayEnd = dayStart + 86_400_000;
    const cap = Math.max(1, Math.floor(dailyCap));
    this.sql.exec(
      `UPDATE monitor_hits SET status = 'sending', forwarded_at = ?
       WHERE id = ? AND (
         SELECT COUNT(*) FROM monitor_hits
         WHERE monitor_id = ? AND id <> ?
           AND forwarded_at IS NOT NULL AND forwarded_at >= ? AND forwarded_at < ?
           AND (forwarded = 1 OR status = 'sending')
       ) < ?`,
      now,
      hitId,
      monitorId,
      hitId,
      dayStart,
      dayEnd,
      cap,
    );
    const changes = this.rows<{ changes: number | null }>("SELECT changes() AS changes");
    return Number(changes[0]?.changes ?? 0) > 0;
  }

  markMonitorHitConfirmed(id: number, forwarded: 0 | 1): void {
    if (forwarded === 1) {
      this.sql.exec("UPDATE monitor_hits SET status = 'confirmed', forwarded = 1 WHERE id = ?", id);
    } else {
      this.sql.exec(
        "UPDATE monitor_hits SET status = 'confirmed', forwarded = 0, forwarded_at = NULL WHERE id = ?",
        id,
      );
    }
  }

  markMonitorHitPending(id: number): void {
    this.sql.exec("UPDATE monitor_hits SET status = 'pending', forwarded_at = NULL WHERE id = ?", id);
  }

  markMonitorHitUncertain(id: number): void {
    this.sql.exec("UPDATE monitor_hits SET status = 'uncertain', forwarded_at = NULL WHERE id = ?", id);
  }

  /** 崩溃遗留的 sending 全部标记为 uncertain（不自动重转） */
  markStaleMonitorSendingUncertain(monitorId: number): number {
    this.sql.exec(
      "UPDATE monitor_hits SET status = 'uncertain', forwarded_at = NULL WHERE monitor_id = ? AND status = 'sending'",
      monitorId,
    );
    const changes = this.rows<{ changes: number | null }>("SELECT changes() AS changes");
    return Number(changes[0]?.changes ?? 0);
  }

  /** 停用/重新启用时把旧 pending 命中转为未转发终态，避免重新启用后自动补发 */
  finalizePendingMonitorHits(monitorId: number): number {
    this.sql.exec(
      `UPDATE monitor_hits SET status = 'confirmed', forwarded = 0, forwarded_at = NULL
       WHERE monitor_id = ? AND status = 'pending'`,
      monitorId,
    );
    const changes = this.rows<{ changes: number | null }>("SELECT changes() AS changes");
    return Number(changes[0]?.changes ?? 0);
  }

  listPendingMonitorHits(monitorId: number, limit = 20): MonitorHit[] {
    return this.rows<MonitorHitRow>(
      "SELECT * FROM monitor_hits WHERE monitor_id = ? AND status = 'pending' ORDER BY id ASC LIMIT ?",
      monitorId,
      Math.max(1, Math.min(200, Math.floor(limit))),
    ).map(rowToMonitorHit);
  }

  listMonitorHits(monitorId: number, limit = 50): MonitorHit[] {
    return this.rows<MonitorHitRow>(
      "SELECT * FROM monitor_hits WHERE monitor_id = ? ORDER BY id DESC LIMIT ?",
      monitorId,
      Math.max(1, Math.min(200, Math.floor(limit))),
    ).map(rowToMonitorHit);
  }

  countMonitorHitsSince(monitorId: number, since: number): number {
    const rows = this.rows<{ total: number | null }>(
      "SELECT COUNT(*) AS total FROM monitor_hits WHERE monitor_id = ? AND at >= ?",
      monitorId,
      since,
    );
    return rows.length ? Number(rows[0].total ?? 0) : 0;
  }

  /** 命中时间落在 [from, to) 的条数（日报/周报区间统计用） */
  countMonitorHitsBetween(monitorId: number, from: number, to: number): number {
    const rows = this.rows<{ total: number | null }>(
      "SELECT COUNT(*) AS total FROM monitor_hits WHERE monitor_id = ? AND at >= ? AND at < ?",
      monitorId,
      from,
      to,
    );
    return rows.length ? Number(rows[0].total ?? 0) : 0;
  }

  countMonitorForwardedSince(monitorId: number, since: number): number {
    const rows = this.rows<{ total: number | null }>(
      "SELECT COUNT(*) AS total FROM monitor_hits WHERE monitor_id = ? AND forwarded = 1 AND forwarded_at IS NOT NULL AND forwarded_at >= ?",
      monitorId,
      since,
    );
    return rows.length ? Number(rows[0].total ?? 0) : 0;
  }

  countMonitorForwardedBetween(monitorId: number, from: number, to: number): number {
    const rows = this.rows<{ total: number | null }>(
      `SELECT COUNT(*) AS total FROM monitor_hits
       WHERE monitor_id = ? AND forwarded = 1 AND forwarded_at IS NOT NULL AND forwarded_at >= ? AND forwarded_at < ?`,
      monitorId,
      from,
      to,
    );
    return rows.length ? Number(rows[0].total ?? 0) : 0;
  }

  /** 分批清理 30 天前的命中记录：单次最多删除 limit 行（默认 200），返回实际删除数 */
  pruneMonitorHits(before: number, limit = 200): number {
    const capped = Math.max(1, Math.min(200, Math.floor(limit)));
    this.sql.exec(
      `DELETE FROM monitor_hits WHERE id IN (
         SELECT id FROM monitor_hits WHERE at < ? ORDER BY id ASC LIMIT ?
       )`,
      before,
      capped,
    );
    const rows = this.rows<{ changes: number | null }>("SELECT changes() AS changes");
    return rows.length ? Number(rows[0].changes ?? 0) : 0;
  }
}

interface MetricRow extends Row {
  id: number;
  task_id: number;
  target_key: string;
  rule_id: string;
  rule_name: string;
  value_num: number | null;
  value_text: string | null;
  raw: string | null;
  at: number;
  log_id: number | null;
}

function rowToMetric(row: MetricRow): MetricPoint {
  return {
    id: Number(row.id),
    taskId: Number(row.task_id),
    targetKey: row.target_key ?? "",
    ruleId: row.rule_id,
    ruleName: row.rule_name,
    valueNum: row.value_num === null || row.value_num === undefined ? null : Number(row.value_num),
    valueText: row.value_text ?? null,
    raw: row.raw ?? null,
    at: Number(row.at),
    logId: row.log_id === null || row.log_id === undefined ? null : Number(row.log_id),
  };
}

function metricGroupKey(taskId: number | string, targetKey: string, ruleId: string): string {
  return `${Number(taskId)}\u0000${targetKey}\u0000${ruleId}`;
}
