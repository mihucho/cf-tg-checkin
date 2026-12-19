/**
 * TgAgent —— 唯一的 Durable Object，负责：
 *  1. 持有 Telegram session（StringSession 存在 DO 内嵌 SQLite）
 *  2. 用 DO alarm 做调度（每个 alarm 重连一次，做完就断开，避免长时间占着 socket）
 *  3. 轮询控制会话里的触发消息（收藏夹发 `9.30 签到` 即可建任务）
 *  4. 执行签到动作（发消息 / 点按钮 / 判定成功）
 *  5. 给管理界面提供 JSON API
 */
import { Api } from "teleproto";
import { password as PasswordModule } from "teleproto";
import type { TelegramClient } from "teleproto";
import { Store } from "./db";
import type {
  AccountInfo,
  AgentState,
  LogEntry,
  LogSource,
  Settings,
  Target,
  Task,
  TaskInput,
  WebhookKind,
} from "./types";
import {
  buildDigest,
  buildWeeklyDigest,
  countTasks,
  digestFailureMessage,
  failedTaskNames,
  nextDigestAt,
  nextDigestRetryAt,
  nextWeeklyAt,
  shouldLogDigestFailure,
  shouldSendDigest,
  shouldSendWeeklyDigest,
  topFailingTasks,
  weekStart,
} from "./notify/digest";
import { describeLowRate, pickLowRateTasks, taskRates } from "./notify/rate";
import { buildTestMessage } from "./notify/test";
import {
  failureNoticeText,
  NOTIFY_EVENTS,
  isFailureEvent,
  isNotifyEventId,
  isThrottledEvent,
  normalizeNotifyEvents,
  throttleWindowMs,
} from "./notify/events";
import type { NotifyEventId } from "./notify/events";
import {
  WEBHOOK_TEMPLATES,
  buildWebhookPayload,
  detectWebhookKind,
  maskWebhookUrl,
  normalizeWebhookUrl,
  parseWebhookResult,
  usableWebhookToken,
  webhookUrlFromToken,
} from "./notify/webhook";
import { createTgClient, createTgClientOnDc, errorMessage, isConnectionError, migrateDcFromError } from "./telegram/client";
import { classifyPeer, executeTask, resolveEntity, type EntityLike, type ExecHooks } from "./telegram/executor";
import { computeNextRun, formatInTimezone, localDayElapsedMs, localDayStart } from "./schedule/time";
import { decideRun, pickRetryTasks, shouldAutoPause } from "./schedule/guard";
import { taskToCommand } from "./schedule/command";
import {
  defaultName,
  findTimeToken,
  parseTrigger,
  renameForTarget,
  stripTriggerPrefix,
  targetIdentityKey,
  tokenize,
  type TriggerContext,
} from "./schedule/dsl";
import { messageTargetHint, usernameFromLink, type MessageLike, type MessageTargetHint } from "./telegram/targets";
import type { Env } from "./env";
import { bucketDaily } from "./events";
import {
  applyTargetPatch,
  mergeResolvedTarget,
  normalizeTaskInput,
  preserveTargetMeta,
  syncPrimaryTarget,
  shouldAutoRename,
  shouldCleanupPrevious,
  shouldMigrateLegacySentKey,
  taskFingerprint,
  taskToExport,
} from "./task";
import { BUILD } from "./version";
import { affectsAlarmSchedule, maskValue, redactLog, redactSettingsForClient, redactState, redactTarget, redactTask, scrubSensitiveText, shouldAutoFillAdminId } from "./settings";
import {
  addOwnIds,
  addPendingOwn,
  capOwnRanges,
  countOwnIds,
  decideTriggerMessage,
  isControlChatTarget,
  pruneOwnRanges,
  reconcilePendingOwn,
  type OwnRange,
  type PendingOwnMessage,
} from "./ownMessages";

interface Credentials {
  apiId: number | null;
  apiHash: string;
}

interface PendingLogin {
  apiId: number;
  apiHash: string;
  phone: string;
  phoneCodeHash: string;
  session: string;
  stage: "code" | "password";
  at: number;
}

/** 手动执行的实时进度（按任务保存，前端轮询读取） */
interface LiveEvent {
  at: number;
  level: "info" | "warn" | "error";
  message: string;
}

interface LiveRun {
  taskId: number;
  taskName: string;
  startedAt: number;
  finishedAt: number | null;
  running: boolean;
  ok: boolean | null;
  message: string | null;
  events: LiveEvent[];
}

/** 实时进度保留时间（结束后仍可被前端读取） */
const LIVE_KEEP_MS = 5 * 60_000;
const LIVE_MAX_EVENTS = 200;

const KV_SESSION = "account:session";
const KV_ME = "account:me";
const KV_CREDS = "account:creds";
const KV_PENDING = "account:pending";
const KV_PHONE = "account:phone";
const KV_LAST_ERROR = "account:lastError";
/** 控制会话里最近一次"转发/回复过来的目标"（先转发机器人、再单独发配置时用） */
const KV_TRIGGER_TARGET = "trigger:target";
/** 触发消息单批拉取条数 / 最多回溯几批（多了会拖慢轮询，少了会丢指令） */
const TRIGGER_FETCH_BATCH = 100;
const TRIGGER_FETCH_BATCHES = 5;
/** 自身消息登记硬上限；超限时保留最新记录并推进游标，避免 KV 无限增长 */
const MAX_OWN_MESSAGES = 5000;
/** 日报 / 周报发送失败后的重试退避与当天次数上限 */
const DIGEST_RETRY_MS = 10 * 60_000;
const DIGEST_MAX_ATTEMPTS_PER_DAY = 6;
/** 延迟删除失败后的重试间隔与放弃阈值 */
const DELETE_RETRY_MS = 60 * 60_000;
const MAX_DELETE_ATTEMPTS = 5;
/** run-all 单批默认任务数（前端也可以自己传 limit） */
const RUN_ALL_BATCH = 8;
/** run-all 单批最多占用的时间：超过就交给前端下一轮 */
const RUN_ALL_BATCH_BUDGET_MS = 80_000;
/** 定时批次耗到这个时间就不再补跑链式重试，避免一次 alarm 拖太久 */
const CHAIN_RETRY_MAX_ELAPSED_MS = 5 * 60_000;
/**
 * 实体缓存（[markedId, accessHash, username, phone, name]）。
 * teleproto 把这份缓存放在 session 对象里，StringSession.save() 不会带上它，
 * 而我们的 client 每次执行都是新建的 —— 不落地的话数字 id 永远解析不出来。
 */
const KV_ENTITIES = "entities:cache";
/**
 * 连接复用窗口（毫秒）。
 *
 * DO 里的长连接是可行的（Cloudflare 2026 起，活跃的 outbound 连接会阻止驱逐，
 * 单连接上限 15 分钟），但会被部署/迁移/驱逐随时打断，所以不当成可用性前提。
 * 这里只做「短时间内复用」：连着点几个任务、或一次 tick 里跑多个任务时不必反复重连；
 * 空闲超过这个时间就主动断开，省得白占 DO 常驻时长。
 *
 * 设成 0 表示每次操作都新建连接。
 */
const CLIENT_IDLE_REUSE_MS = 30_000;

const REPLY_MARKERS = ["✅", "❌", "⚠️", "📋", "💡", "⚙️", "🔧", "📝", "🚀", "⏰", "🗑️"];

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function jsonError(error: unknown, status = 400): Response {
  return json({ error: publicError(error) }, status);
}

/** 请求体 JSON 格式错误：统一转 400，不落进 500 分支漏出解析器原文 */
class BadRequestError extends Error {}

async function readJson<T>(request: Request): Promise<T> {
  try {
    return (await request.json()) as T;
  } catch {
    throw new BadRequestError("请求格式错误");
  }
}

/** 把内部错误翻译成对外可读、且不泄露实现细节的信息 */
function publicError(error: unknown): string {
  const message = errorMessage(error);
  // 数据库/驱动层错误不外泄（例如 "datatype mismatch: SQLITE_MISMATCH"）
  if (/SQLITE|datatype|constraint|no such (table|column)/i.test(message)) {
    return "请求参数不合法";
  }
  return message;
}

/** 目标类型的中文写法（消息里显示用） */
const PEER_KIND_TEXT: Record<string, string> = {
  bot: "机器人",
  group: "群组",
  channel: "频道",
  user: "用户",
};

/** 字节数转人话（存储告警用） */
function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value < 10 && unit > 0 ? 1 : 0)} ${units[unit]}`;
}

/** 按消息 id 去重（分批拉取时相邻批次可能重叠） */
function dedupeById<T extends { id: number }>(items: T[]): T[] {
  const seen = new Map<number, T>();
  for (const item of items) if (!seen.has(item.id)) seen.set(item.id, item);
  return [...seen.values()];
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** query/body 里的数字参数：非数字一律回落到默认值，避免把 "abc" 塞进 SQL */
function intParam(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

function isOwnReply(text: string): boolean {
  const trimmed = text.trimStart();
  return REPLY_MARKERS.some((marker) => trimmed.startsWith(marker));
}

export class TgAgent implements DurableObject {
  private readonly store: Store;
  private queue: Promise<unknown> = Promise.resolve();
  /** 复用的 client（见 CLIENT_IDLE_REUSE_MS） */
  private cachedClient: TelegramClient | null = null;
  private cachedClientKey: string | null = null;
  private cachedClientTouchedAt = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  /** 当前是否真的有活跃的 MTProto 连接（内存态，驱逐后自然为 false） */
  private connected = false;
  /** 正在进行的 withClient 操作数：空闲计时器不能在这时候掐连接 */
  private activeOps = 0;
  /** 手动执行的实时进度（与 kv 同步，读请求可以直接拿到最新状态） */
  private liveRuns = new Map<number, LiveRun>();
  /** 已受理但还没轮到执行的手动任务（防止连接建立前重复提交） */
  private pendingManualRuns = new Set<number>();

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: Env,
  ) {
    this.store = new Store(ctx.storage.sql);
  }

  /** 串行化所有会改状态的操作（DO 里仍可能并发交错 await） */
  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    try {
      const colo = request.headers.get("x-cf-colo");
      if (colo && this.store.getKv("runtime:colo") !== colo) this.store.setKv("runtime:colo", colo);
      if (path === "/state" && method === "GET") return json(redactState(this.buildState()));
      if (path === "/settings" && method === "POST") {
        type SettingsBody = Partial<Settings> & {
          clearTurnstileSecret?: boolean;
          clearNotifyWebhookSecret?: boolean;
          clearNotifyWebhook?: boolean;
          clearAdminUserId?: boolean;
          notifyWebhookToken?: string;
        };
        const body = await readJson<SettingsBody>(request);
        const {
          clearTurnstileSecret,
          clearNotifyWebhookSecret,
          clearNotifyWebhook,
          clearAdminUserId,
          notifyWebhookToken,
          ...rest
        } = body;
        const patch: Partial<Settings> = { ...rest };
        // 地址回传时是脱敏的：留空或带 ****（直接调 API 回传脱敏值）都表示"不修改"，要清空请勾「清除 Webhook」
        if (
          patch.notifyWebhook !== undefined &&
          (!String(patch.notifyWebhook).trim() || String(patch.notifyWebhook).includes("****")) &&
          !clearNotifyWebhook
        ) {
          delete patch.notifyWebhook;
        }
        if (clearNotifyWebhook) patch.notifyWebhook = "";
        // 管理员 ID 回传时也是脱敏的：留空/带 **** 表示"不修改"，要清空请勾「清除管理员 ID」
        if (
          patch.adminUserId !== undefined &&
          (!String(patch.adminUserId).trim() || String(patch.adminUserId).includes("****")) &&
          !clearAdminUserId
        ) {
          delete patch.adminUserId;
        }
        if (clearAdminUserId) {
          patch.adminUserId = "";
          // 明确清空过就别再自动回填
          this.store.setKv("adminId:autoFilled", "1");
        }
        // 固定渠道（钉钉/企微/飞书）只提交 token，地址由模板生成；空值与脱敏值表示保持不变。
        if (notifyWebhookToken !== undefined) {
          const token = usableWebhookToken(notifyWebhookToken);
          if (token) {
            const kind = (patch.notifyWebhookKind ?? this.store.getSettings().notifyWebhookKind ?? "generic") as WebhookKind;
            patch.notifyWebhook = webhookUrlFromToken(kind, token);
          }
        }
        if (clearTurnstileSecret) patch.turnstileSecretKey = "";
        const before = this.store.getSettings();
        this.store.saveSettings(sanitizeSettings(patch));
        if (clearTurnstileSecret) this.store.saveSettings({ turnstileSecretKey: "" });
        if (clearNotifyWebhookSecret) this.store.saveSettings({ notifyWebhookSecret: "" });
        // 只粘了 token / 少了 https:// 的地址，按渠道补全（再存一次）
        const effective = this.store.getSettings();
        const normalizedUrl = normalizeWebhookUrl(effective.notifyWebhook ?? "", effective.notifyWebhookKind ?? "generic");
        if (normalizedUrl !== (effective.notifyWebhook ?? "")) {
          this.store.saveSettings({ notifyWebhook: normalizedUrl });
        }
        const after = this.store.getSettings();
        if (before.controlChat !== after.controlChat) {
          this.resetTriggerCursor([before.controlChat || "self", after.controlChat || "self"]);
        }
        if (affectsAlarmSchedule(before, after)) await this.scheduleNextAlarm();
        return json({ settings: redactSettingsForClient(after) });
      }

      if (path === "/tasks" && method === "POST") {
        const body = await readJson<unknown>(request);
        if (!isObjectRecord(body)) return jsonError("请求体必须是对象", 400);
        let result: { task: Task; created: boolean };
        try {
          const input = this.session()
            ? this.hydratePrivateTargets(body as TaskInput)
            : (body as TaskInput);
          result = this.createTask(input);
        } catch (error) {
          return jsonError(error, 400);
        }
        const { task, created } = result;
        if (!created) return json({ task: redactTask(task), error: `已存在相同任务 #${task.id}` }, 409);
        await this.scheduleNextAlarm();
        return json({ task: redactTask(task) });
      }
      if (path === "/tasks/export" && method === "GET") {
        // ?group=名称 只导出这个分组；?group=__ungrouped 只导出未分组的；不传 = 全部
        const groupParam = (url.searchParams.get("group") ?? "").trim();
        const all = this.store.listTasks().map(taskToExport);
        const tasks = !groupParam
          ? all
          : groupParam === "__ungrouped"
            ? all.filter((task) => !(task.group ?? "").trim())
            : all.filter((task) => (task.group ?? "").trim() === groupParam);
        return json({
          format: "cf-tg-checkin.tasks",
          version: 1,
          exportedAt: Date.now(),
          ...(groupParam ? { group: groupParam === "__ungrouped" ? "" : groupParam } : {}),
          tasks,
        });
      }

      if (path === "/tasks/batch-update" && method === "POST") {
        const body = await readJson<{ ids?: number[]; enabled?: boolean; group?: string | null }>(request);
        const ids = Array.isArray(body.ids)
          ? [...new Set(body.ids.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0))].slice(0, 200)
          : [];
        if (!ids.length) return jsonError("没有选中任务", 400);
        const patch: Partial<TaskInput> = {};
        if (typeof body.enabled === "boolean") patch.enabled = body.enabled;
        if (body.group !== undefined) patch.group = String(body.group ?? "").trim().slice(0, 20);
        if (!Object.keys(patch).length) return jsonError("没有要修改的内容", 400);

        let updated = 0;
        for (const id of ids) {
          if (!this.store.getTask(id)) continue;
          this.updateTask(id, patch);
          updated += 1;
        }
        await this.scheduleNextAlarm();
        const bits = [
          patch.enabled === undefined ? "" : patch.enabled ? "启用" : "停用",
          patch.group === undefined ? "" : `分组改为「${patch.group || "未分组"}」`,
        ].filter(Boolean);
        this.store.addLog({
          taskId: null,
          taskName: null,
          at: Date.now(),
          ok: true,
          level: "info",
          message: `批量修改任务：${updated} 个（${bits.join("，")}）`,
          detail: null,
          source: "system",
        });
        return json({ ok: true, updated });
      }

      if (path === "/tasks/delete-batch" && method === "POST") {
        const body = await readJson<{ ids?: number[] }>(request);
        const ids = Array.isArray(body.ids)
          ? [...new Set(body.ids.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0))].slice(0, 200)
          : [];
        if (!ids.length) return jsonError("没有选中任务", 400);
        let deleted = 0;
        for (const id of ids) {
          if (!this.store.getTask(id)) continue;
          this.store.deleteTask(id);
          this.liveRuns.delete(id);
          deleted += 1;
        }
        await this.scheduleNextAlarm();
        this.store.addLog({
          taskId: null,
          taskName: null,
          at: Date.now(),
          ok: true,
          level: "info",
          message: `批量删除任务：${deleted} 个`,
          detail: ids.length > deleted ? `另有 ${ids.length - deleted} 个已经不存在` : null,
          source: "system",
        });
        return json({ ok: true, deleted });
      }

      if (path === "/tasks/group-rename" && method === "POST") {
        const body = await readJson<{ from?: string; to?: string }>(request);
        const from = String(body.from ?? "").trim();
        const to = String(body.to ?? "").trim().slice(0, 20);
        if (!to) return jsonError("新分组名不能为空", 400);
        if (to === from) return json({ ok: true, updated: 0, from, to });
        const updated = this.store.renameGroup(from, to, Date.now());
        this.store.addLog({
          taskId: null,
          taskName: null,
          at: Date.now(),
          ok: true,
          level: "info",
          message: `分组改名：${from || "未分组"} → ${to}（${updated} 个任务）`,
          detail: null,
          source: "system",
        });
        return json({ ok: true, updated, from, to });
      }

      if (path === "/tasks/import" && method === "POST") {
        const body = await readJson<{ tasks?: TaskInput[]; group?: string }>(request);
        const fallbackGroup = String(body.group ?? "").trim().slice(0, 20);
        const incoming = (Array.isArray(body.tasks) ? body.tasks.slice(0, 200) : [])
          .filter((item) => item && typeof item === "object")
          .map((item) =>
            // 导入到当前分组：文件里自带分组的保持原样，没分组的落到目标分组
            fallbackGroup && !String(item?.group ?? "").trim() ? { ...item, group: fallbackGroup } : item,
          );
        if (!incoming.length) return jsonError("没有可导入的任务", 400);

        const created: number[] = [];
        const skipped: Array<{ name: string; reason: string }> = [];
        for (const item of incoming) {
          try {
            const result = this.createTask(item);
            if (result.created) created.push(result.task.id);
            else skipped.push({ name: String(item?.name ?? "未命名"), reason: `已存在相同任务 #${result.task.id}` });
          } catch (error) {
            skipped.push({ name: String(item?.name ?? "未命名"), reason: publicError(error) });
          }
        }
        await this.scheduleNextAlarm();
        return json({ ok: true, created: created.length, ids: created, skipped });
      }

      if (path === "/tasks/run-all" && method === "POST") {
        // 一次跑太多会撞网关超时（前端看到 524、其实任务还在跑）：
        // 每次只处理一批，把剩余数量返回给前端，由前端接着调。
        const limit = intParam(url.searchParams.get("limit"), RUN_ALL_BATCH, 1, 50);
        // 续跑游标 after = 已执行到的任务 id（keyset）；不传 = 从头开始
        const afterRaw = url.searchParams.get("after");
        const offsetRaw = url.searchParams.get("offset");
        if (afterRaw === null && offsetRaw !== null && intParam(offsetRaw, 0, 0, Number.MAX_SAFE_INTEGER) > 0) {
          return jsonError("接口已更新，请刷新页面后重试", 400);
        }
        const after =
          afterRaw !== null ? intParam(afterRaw, 0, 0, Number.MAX_SAFE_INTEGER) : 0;
        // ?group=名称 只跑这个分组（__ungrouped = 未分组），不传 = 全部
        const group = (url.searchParams.get("group") ?? "").trim();
        const result = await this.serialize(() => this.runAllTasksBatch(after, limit, group));
        await this.scheduleNextAlarm();
        return json(result);
      }

      const taskMatch = /^\/tasks\/(\d+)(\/run|\/logs|\/command|\/clone|\/live)?$/.exec(path);
      if (taskMatch) {
        const id = Number(taskMatch[1]);
        const suffix = taskMatch[2];
        const task = this.store.getTask(id);
        if (!task) return jsonError("任务不存在", 404);

        if (suffix === "/clone" && method === "POST") {
          const base = taskToExport(task);
          const clone = this.createTask({
            ...base,
            name: `${task.name} 副本`,
            // 副本默认停用：复制出来通常还要改时间和目标，避免复制完立刻跑一遍
            enabled: false,
            nameAuto: false,
          });
          await this.scheduleNextAlarm();
          this.store.addLog({
            taskId: clone.task.id,
            taskName: clone.task.name,
            at: Date.now(),
            ok: true,
            level: "info",
            message: `从任务 #${task.id} 复制出 #${clone.task.id}（默认停用）`,
            detail: null,
            source: "system",
          });
          return json({ task: redactTask(clone.task) });
        }
        if (suffix === "/run" && method === "POST") {
          if (this.pendingManualRuns.has(id) || this.liveOf(id)?.running) {
            return jsonError("任务正在执行中，请等待当前执行结束", 409);
          }
          this.pendingManualRuns.add(id);
          try {
            const log = await this.serialize(() => this.runTasks([task], undefined, { manual: true }));
            await this.scheduleNextAlarm();
            const entry = log[0];
            return json({ ok: entry?.ok ?? false, log: entry ? redactLog(entry) : entry });
          } finally {
            this.pendingManualRuns.delete(id);
          }
        }
        if (suffix === "/live" && method === "GET") {
          const live = this.liveOf(id);
          return json(
            live
              ? this.redactLiveRun(live)
              : {
                  taskId: id,
                  taskName: task.name,
                  startedAt: null,
                  finishedAt: null,
                  running: false,
                  ok: null,
                  message: null,
                  events: [],
                },
          );
        }
        if (suffix === "/command" && method === "GET") {
          const settings = this.store.getSettings();
          return json({ command: taskToCommand(task, settings.triggerPrefix ?? "") });
        }
        if (suffix === "/logs" && method === "GET") {
          const limit = intParam(url.searchParams.get("limit"), 20, 1, 100);
          return json({
            logs: this.store
              .listLogs({
                limit,
                taskId: id,
                beforeId: intParam(url.searchParams.get("before"), 0, 0, Number.MAX_SAFE_INTEGER) || null,
              })
              .map(redactLog),
          });
        }
        if (!suffix && (method === "PATCH" || method === "PUT")) {
          const rawPatch = await readJson<unknown>(request);
          if (!isObjectRecord(rawPatch)) return jsonError("请求体必须是对象", 400);
          const patch = rawPatch as Partial<TaskInput>;
          let updated: Task | null;
          try {
            if (this.session()) {
              if (patch.target !== undefined && isObjectRecord(patch.target)) {
                const primary = this.hydratePrivateTarget(patch.target as unknown as Target);
                patch.target = primary;
                if (Array.isArray(patch.targets)) {
                  patch.targets = patch.targets.length
                    ? [
                        primary,
                        ...patch.targets
                          .slice(1)
                          .map((target) =>
                            isObjectRecord(target) ? this.hydratePrivateTarget(target as unknown as Target) : target,
                          ),
                      ]
                    : patch.targets;
                }
              } else if (Array.isArray(patch.targets)) {
                patch.targets = patch.targets.map((target) =>
                  isObjectRecord(target) ? this.hydratePrivateTarget(target as unknown as Target) : target,
                );
              }
            }
            updated = this.updateTask(id, patch);
          } catch (error) {
            return jsonError(error, 400);
          }
          await this.scheduleNextAlarm();
          return json({ task: updated ? redactTask(updated) : null });
        }
        if (!suffix && method === "DELETE") {
          this.store.deleteTask(id);
          this.liveRuns.delete(id);
          await this.scheduleNextAlarm();
          return json({ ok: true });
        }
      }

      if (path === "/logs" && method === "GET") {
        const pageSize = intParam(url.searchParams.get("pageSize") ?? url.searchParams.get("limit"), 20, 1, 100);
        const level = url.searchParams.get("level");
        const taskIdParam = intParam(url.searchParams.get("taskId"), 0, 0, Number.MAX_SAFE_INTEGER) || null;
        const query = url.searchParams.get("q");
        const beforeId = intParam(url.searchParams.get("before"), 0, 0, Number.MAX_SAFE_INTEGER) || null;
        const sinceHours = intParam(url.searchParams.get("sinceHours"), 0, 0, 24 * 365);
        const since = sinceHours > 0 ? Date.now() - sinceHours * 3600 * 1000 : null;

        const filter = { limit: pageSize, beforeId, level, taskId: taskIdParam, query, since };
        const total = this.store.countLogs(filter);
        const pages = Math.max(1, Math.ceil(total / pageSize));
        const page = Math.min(pages, intParam(url.searchParams.get("page"), 1, 1, 100_000));

        const logs = this.store.listLogs({ ...filter, offset: (page - 1) * pageSize }).map(redactLog);
        return json({
          logs,
          total,
          page,
          pageSize,
          pages,
          // 游标模式下仍然返回（兼容旧调用）
          nextBefore: beforeId && logs.length === pageSize ? logs[logs.length - 1].id : null,
        });
      }
      if (path === "/notify/test" && method === "POST") {
        return await this.serialize(async () => {
          // 允许前端带上「表单里当前的值」来测：改完地址不用先保存也能验证
          const overlay = (await request.json().catch(() => ({}))) as Partial<Settings>;
          const stored = this.store.getSettings();
          const merged = { ...stored, ...sanitizeSettings(overlay) };
          const overlayKind = (merged.notifyWebhookKind ?? "generic") as WebhookKind;
          const overlayToken = usableWebhookToken((overlay as { notifyWebhookToken?: string }).notifyWebhookToken);
          // 空值与脱敏值表示沿用已保存的地址。
          const overlayUrl = String(overlay.notifyWebhook ?? "").trim();
          const settings: Settings = {
            ...merged,
            notifyWebhook: overlayToken
              ? webhookUrlFromToken(overlayKind, overlayToken)
              : normalizeWebhookUrl(
                  overlayUrl && !overlayUrl.includes("****") ? overlayUrl : String(stored.notifyWebhook ?? ""),
                  overlayKind,
                ),
            // 密钥留空表示沿用已保存的（和保存设置的语义一致）
            notifyWebhookSecret: String(overlay.notifyWebhookSecret ?? "").trim() || stored.notifyWebhookSecret,
          };
          const sample = buildTestMessage(settings);
          const result: {
            telegram: { ok: boolean; error?: string; skipped?: boolean };
            webhook: { ok: boolean; kind: string; error?: string; skipped?: boolean; target?: string };
          } = {
            telegram: { ok: false, skipped: true },
            webhook: { ok: false, kind: settings.notifyWebhookKind ?? "generic", skipped: true },
          };

          // Telegram：只有登录过、且开着私聊提醒才发
          if (settings.notifyOnFailure !== false && this.store.getKv(KV_SESSION)) {
            result.telegram = { ok: false };
            try {
              await this.withClient((client) =>
                this.sendControlMessage(client, "me", `${sample.title}\n${sample.text}`),
              );
              result.telegram = { ok: true };
            } catch (error) {
              result.telegram = { ok: false, error: errorMessage(error) };
            }
          } else {
            result.telegram = {
              ok: false,
              skipped: true,
              error: settings.notifyOnFailure === false ? "私聊提醒已关闭" : "还没登录 Telegram",
            };
          }

          // Webhook：配了地址就真打一遍（带上 card，能看到真实排版）
          if ((settings.notifyWebhook ?? "").trim()) {
            const sent = await this.sendWebhook(settings, {
              title: sample.title,
              text: sample.text,
              card: sample.card,
            });
            result.webhook = {
              ok: sent.ok,
              kind: sent.kind,
              error: sent.error,
              target: maskWebhookUrl(settings.notifyWebhook ?? ""),
            };
          } else {
            result.webhook = { ok: false, kind: result.webhook.kind, skipped: true, error: "还没有填 Webhook 地址" };
          }

          return json({ ok: result.telegram.ok || result.webhook.ok, result });
        });
      }

      if (path === "/notify/event" && method === "POST") {
        // 只给 Worker 内部调用（登录失败发生在 Worker 侧，那里拿不到 Telegram client）
        if (request.headers.get("x-internal-call") !== "notify") return jsonError("仅限内部调用", 403);
        const body = await readJson<{ type?: string; detail?: string }>(request);
        if (!isNotifyEventId(body.type)) return jsonError("未知通知类型", 400);
        await this.notifyEvent(null, body.type, {
          title: body.type === "login_failed" ? "🔒 管理界面登录被暂时锁定" : "通知",
          text: String(body.detail ?? "").slice(0, 300),
        });
        return json({ ok: true });
      }

      if (path === "/events" && method === "POST") {
        const body = await readJson<{ name?: string }>(request);
        const allowed = new Set(["failure_handled", "template_used", "command_copied"]);
        const name = String(body.name ?? "");
        if (!allowed.has(name)) return jsonError("未知事件", 400);
        this.store.recordEvent(name);
        return json({ ok: true });
      }

      if (path === "/logs/clear" && method === "POST") {
        this.store.clearLogs();
        return json({ ok: true });
      }

      if (path === "/auth/turnstile" && method === "GET") {
        // 这个接口会回传 Turnstile 的 secret，只给 Worker 内部用：
        // proxyToAgent 会重建请求头（只带 content-type / x-cf-colo），外部请求塞不进这个标记
        if (request.headers.get("x-internal-call") !== "turnstile") {
          return jsonError("仅限内部调用", 403);
        }
        const settings = this.store.getSettings();
        const siteKey = (this.env.TURNSTILE_SITE_KEY ?? "").trim() || settings.turnstileSiteKey;
        const secretKey = (this.env.TURNSTILE_SECRET_KEY ?? "").trim() || settings.turnstileSecretKey;
        return json({
          siteKey: siteKey || null,
          secretKey: secretKey || null,
          source: (this.env.TURNSTILE_SECRET_KEY ?? "").trim() ? "env" : secretKey ? "settings" : null,
        });
      }

      if (path === "/auth/attempt" && method === "POST") {
        const body = await readJson<{ ip?: string; mode?: "peek" | "fail" | "success" }>(request);
        const ip = String(body.ip ?? "unknown").slice(0, 64);
        const mode = body.mode === "fail" || body.mode === "success" ? body.mode : "peek";
        const now = Date.now();
        const limit = 10;
        const windowMs = 10 * 60_000;

        if (mode === "peek") {
          const failures = this.store.countAuthFailures(ip, now - windowMs);
          return json({
            allowed: failures < limit,
            failures,
            justLocked: false,
            retryAfterSeconds: failures < limit ? 0 : 600,
          });
        }

        if (mode === "success") {
          this.store.clearAuthAttempts(ip);
          return json({ allowed: true, attempts: 0, justLocked: false });
        }

        // 先记账后校验：failures 已包含本次占位；10 次是窗口内允许的总尝试次数
        // （第 10 次仍可验证，第 11 次返回 allowed=false）
        const verdict = this.store.reserveAuthFailure(ip, now, limit, windowMs);
        return json({
          ...verdict,
          retryAfterSeconds: verdict.allowed ? 0 : 600,
        });
      }

      if (path === "/command" && method === "POST") {
        const body = await readJson<TaskInput>(request);
        const settings = this.store.getSettings();
        const normalized = normalizeTaskInput({ ...body, name: body.name ?? "" });
        return json({ command: taskToCommand(normalized, settings.triggerPrefix ?? "") });
      }

      if (path === "/trigger/parse" && method === "POST") {
        const body = await readJson<{ text?: string }>(request);
        const settings = this.store.getSettings();
        const ctx: TriggerContext = { defaultTarget: settings.defaultTarget || undefined, allowMissingTarget: true };
        const rawText = String(body.text ?? "");
        const prefix = (settings.triggerPrefix ?? "").trim();
        let parseText = rawText;
        if (prefix) {
          const stripped = stripTriggerPrefix(rawText, prefix);
          if (!stripped.matched) {
            return json({
              ok: false,
              error: `消息要以「${prefix}」开头，例如：${prefix} ${rawText.slice(0, 60)}`,
            });
          }
          parseText = stripped.rest;
        }
        const parsed = parseTrigger(parseText, ctx);
        if (!parsed.ok) return json({ ok: false, error: parsed.error });
        const result = parsed.result;
        if (result.kind !== "create" || !result.task) {
          return json({ ok: true, command: result.kind, argument: result.argument });
        }
        const now = Date.now();
        // 试算也尽量把目标补全（显示名 / access_hash），和真正建任务时保持一致
        let previewInput = result.task as TaskInput;
        if (this.session()) {
          try {
            previewInput = await this.serialize(() =>
              this.withClient((client) => this.enrichTarget(client, result.task as TaskInput), { replay: true }),
            );
          } catch {
            /* 没连上就按原样展示 */
          }
        }
        if (result.autoName) {
          previewInput = { ...previewInput, name: defaultName(previewInput.target, previewInput.steps ?? []) };
        }
        const preview: Task = {
          ...previewInput,
          id: 0,
          nextRunAt: computeNextRun(previewInput.schedule, now, settings.timezone),
          lastRunAt: null,
          lastResult: null,
          lastMessage: null,
          createdAt: now,
          updatedAt: now,
        } as Task;
        return json({ ok: true, task: redactTask(preview), explanation: result.explanation });
      }

      if (path === "/account/send-code" && method === "POST") {
        const body = await readJson<{ apiId?: number; apiHash?: string; phone?: string }>(request);
        return json(await this.serialize(() => this.sendCode(body)));
      }
      if (path === "/account/sign-in" && method === "POST") {
        const body = await readJson<{ code?: string; password?: string }>(request);
        return json(await this.serialize(() => this.signIn(body)));
      }
      if (path === "/account/logout" && method === "POST") {
        return json(await this.serialize(() => this.logout()));
      }
      if (path === "/resolve" && method === "POST") {
        const body = await readJson<{ query?: string }>(request);
        const resolved = await this.resolvePeer(String(body.query ?? ""));
        return json({ ...resolved, peer: redactTarget(resolved.peer) });
      }
      if (path === "/tick" && method === "POST") {
        const ran = await this.serialize(() => this.tick());
        return json({ ok: true, ran, nextRunAt: this.store.earliestNextRun() });
      }

      return jsonError(
        `未找到该接口：${method} ${path}（如果这是新接口，多半是部署的版本过旧，看 GET /api/version）`,
        404,
      );
    } catch (error) {
      if (error instanceof BadRequestError) return jsonError(error, 400);
      return jsonError(error, 500);
    }
  }

  async alarm(): Promise<void> {
    await this.serialize(() => this.tick());
  }

  // ---------------------------------------------------------------- 调度

  private pollIntervalMs(): number {
    const settings = this.store.getSettings();
    return Math.max(15, Math.min(3600, settings.pollSeconds || 60)) * 1000;
  }

  private async scheduleNextAlarm(): Promise<void> {
    const now = Date.now();
    const settings = this.store.getSettings();
    const candidates: number[] = [];

    const nextRun = this.store.earliestNextRun();
    if (nextRun) candidates.push(nextRun);

    if (settings.triggerEnabled && this.store.getKv(KV_SESSION)) {
      const lastPoll = Number(this.store.getKv("trigger:lastPoll") ?? 0);
      candidates.push(lastPoll ? lastPoll + this.pollIntervalMs() : now + 1_000);
    }

    const nextDeletion = this.store.nextDeletionAt();
    if (nextDeletion) candidates.push(nextDeletion);

    const digestAt = this.nextDigestAtMs(settings);
    if (digestAt) candidates.push(digestAt);
    const digestRetry = this.digestRetryAtMs("digest", settings, now);
    if (digestRetry) candidates.push(digestRetry);

    const weeklyAt = this.nextWeeklyAtMs(settings);
    if (weeklyAt) candidates.push(weeklyAt);
    const weeklyRetry = this.digestRetryAtMs("weekly", settings, now);
    if (weeklyRetry) candidates.push(weeklyRetry);

    if (!candidates.length) {
      await this.ctx.storage.deleteAlarm();
      return;
    }

    const at = Math.max(Math.min(...candidates), now + 5_000);
    const existing = await this.ctx.storage.getAlarm();
    if (existing === null || Math.abs(existing - at) > 1_000) {
      await this.ctx.storage.setAlarm(at);
    }
  }

  /** 下一次日报时间（没开启日报就是 null） */
  private nextDigestAtMs(settings: Settings): number | null {
    if (!(settings.notifyEvents ?? []).includes("daily_digest")) return null;
    const now = Date.now();
    return nextDigestAt(settings.digestHour ?? 22, 0, now, settings.timezone ?? 8);
  }

  /** 日报/周报当天的失败次数（跨天自动归零） */
  private digestFailCount(kind: "digest" | "weekly", now: number, timezone: number): number {
    const dayKey = String(localDayStart(now, timezone));
    if (this.store.getKv(`notify:${kind}:failDay`) !== dayKey) return 0;
    return Number(this.store.getKv(`notify:${kind}:failCount`) ?? 0);
  }

  /** 失败后的重试唤醒时间（没有待重试则 null）——没有其他任务/轮询时也要能唤醒 DO 重试 */
  private digestRetryAtMs(kind: "digest" | "weekly", settings: Settings, now: number): number | null {
    const eventId = kind === "digest" ? "daily_digest" : "weekly_digest";
    if (!(settings.notifyEvents ?? []).includes(eventId)) return null;
    const timezone = settings.timezone ?? 8;
    const hasChannel =
      (settings.notifyOnFailure !== false && Boolean(this.store.getKv(KV_SESSION))) ||
      Boolean((settings.notifyWebhook ?? "").trim());
    return nextDigestRetryAt({
      kind,
      now,
      timezone,
      digestHour: settings.digestHour ?? 22,
      digestWeekday: settings.digestWeekday ?? 0,
      weeklyHour: settings.weeklyHour ?? 22,
      lastSentAt: Number(this.store.getKv(`notify:${kind}:lastAt`) ?? 0) || null,
      lastAttemptAt: Number(this.store.getKv(`notify:${kind}:lastAttemptAt`) ?? 0) || null,
      failDay: this.store.getKv(`notify:${kind}:failDay`) ?? null,
      failCount: this.digestFailCount(kind, now, timezone),
      maxAttemptsPerDay: DIGEST_MAX_ATTEMPTS_PER_DAY,
      retryMs: DIGEST_RETRY_MS,
      hasChannel,
    });
  }

  /** 记录一次日报/周报发送失败：只在失败原因变化时写日志；达到当天上限时必记最终日志 */
  private noteDigestFailure(kind: "digest" | "weekly", now: number, timezone: number, reason: string): void {
    const dayKey = String(localDayStart(now, timezone));
    const prev = this.digestFailCount(kind, now, timezone) + 1;
    const lastLoggedReason = this.store.getKv(`notify:${kind}:lastFailMessage`);
    this.store.setKv(`notify:${kind}:failDay`, dayKey);
    this.store.setKv(`notify:${kind}:failCount`, String(prev));
    if (
      !shouldLogDigestFailure({
        prev,
        lastLoggedReason,
        reason,
        maxAttemptsPerDay: DIGEST_MAX_ATTEMPTS_PER_DAY,
      })
    ) {
      return;
    }
    this.store.setKv(`notify:${kind}:lastFailMessage`, reason);
    this.store.addLog({
      taskId: null,
      taskName: null,
      at: now,
      ok: false,
      level: "warn",
      message: digestFailureMessage({
        kind,
        prev,
        reason,
        maxAttemptsPerDay: DIGEST_MAX_ATTEMPTS_PER_DAY,
        retryMs: DIGEST_RETRY_MS,
      }),
      detail: null,
      source: "system",
    });
  }

  /** 成功发送后的状态收尾：写 lastAt、清掉重试状态 */
  private markDigestSent(kind: "digest" | "weekly", now: number): void {
    this.store.setKv(`notify:${kind}:lastAt`, String(now));
    this.store.deleteKv(`notify:${kind}:lastAttemptAt`);
    this.store.deleteKv(`notify:${kind}:failCount`);
    this.store.deleteKv(`notify:${kind}:failDay`);
    this.store.deleteKv(`notify:${kind}:lastFailMessage`);
  }

  /**
   * 到点就发当天日报：统计来自事件计数，失败任务名来自日志。
   * 用 kv 里的 lastSentAt 保证一天只发一次（alarm 可能一小时内被唤醒很多次）。
   */
  private async maybeSendDigest(now: number): Promise<void> {
    const settings = this.store.getSettings();
    if (!(settings.notifyEvents ?? []).includes("daily_digest")) return;

    const lastSentAt = Number(this.store.getKv("notify:digest:lastAt") ?? 0) || null;
    const due = shouldSendDigest({
      now,
      hour: settings.digestHour ?? 22,
      minute: 0,
      timezone: settings.timezone ?? 8,
      lastSentAt,
    });
    if (!due) return;

    // 一个通道都没配就别假装发了（也不写 lastAt，配好后当天还能补发）
    const hasTelegram = settings.notifyOnFailure !== false && Boolean(this.store.getKv(KV_SESSION));
    const hasWebhook = Boolean((settings.notifyWebhook ?? "").trim());
    if (!hasTelegram && !hasWebhook) return;

    // 失败后的退避与当天次数上限（推送前写 lastAttemptAt：scheduleNextAlarm 靠它安排下一次唤醒）
    const timezone = settings.timezone ?? 8;
    const lastAttempt = Number(this.store.getKv("notify:digest:lastAttemptAt") ?? 0);
    if (lastAttempt && now - lastAttempt < DIGEST_RETRY_MS) return;
    if (this.digestFailCount("digest", now, timezone) >= DIGEST_MAX_ATTEMPTS_PER_DAY) return;
    this.store.setKv("notify:digest:lastAttemptAt", String(now));

    try {
      const tasks = this.store.listTasks();
      const counts = countTasks(tasks);
      // 统计以日志为准：连接级失败不写 run_finished 事件，用事件计数会漏报
      const dayStart = now - localDayElapsedMs(now, settings.timezone ?? 8);
      const logs = this.store.listLogs({ limit: 500, since: dayStart });
      const runs = logs.filter((item) => item.source === "auto" || item.source === "manual");
      const bucket = {
        ok: runs.filter((item) => item.ok).length,
        fail: runs.filter((item) => !item.ok).length,
      };
      const content = buildDigest(
        {
          ok: bucket.ok,
          fail: bucket.fail,
          failedTasks: failedTaskNames(logs),
          totalTasks: counts.total,
          enabledTasks: counts.enabled,
          nextRunAt: this.store.earliestNextRun(),
          lastMessage: tasks.find((task) => task.lastMessage)?.lastMessage ?? null,
        },
        { timezone: settings.timezone ?? 8, now },
      );

      // 日报直接发给两个通道（不再走事件节流：一天本来就只发一次）
      let delivered = false;
      if (hasTelegram) {
        try {
          await this.withClient((client) =>
            this.sendControlMessage(client, "me", `${content.title}\n${content.text}`),
          );
          delivered = true;
        } catch {
          /* 发不出去就只发 webhook */
        }
      }
      const webhook = await this.sendWebhook(settings, { title: content.title, text: content.text, card: content.card });
      if (webhook.ok) delivered = true;
      if (!delivered) {
        this.noteDigestFailure("digest", now, timezone, "所有通道都没发出去");
        return;
      }
      this.markDigestSent("digest", now);
      this.store.addLog({
        taskId: null,
        taskName: null,
        at: now,
        ok: true,
        level: "info",
        message: "已发送日报",
        detail: `${content.title}\n${content.text}`,
        source: "system",
      });
    } catch (error) {
      this.noteDigestFailure("digest", now, timezone, errorMessage(error));
    }
  }

  private nextWeeklyAtMs(settings: Settings): number | null {
    if (!(settings.notifyEvents ?? []).includes("weekly_digest")) return null;
    return nextWeeklyAt(
      settings.digestWeekday ?? 0,
      settings.weeklyHour ?? 22,
      0,
      Date.now(),
      settings.timezone ?? 8,
    );
  }

  /** 周报：本周 vs 上周 + 失败最多的任务（同一周只发一次） */
  private async maybeSendWeeklyDigest(now: number): Promise<void> {
    const settings = this.store.getSettings();
    if (!(settings.notifyEvents ?? []).includes("weekly_digest")) return;

    const lastSentAt = Number(this.store.getKv("notify:weekly:lastAt") ?? 0) || null;
    const due = shouldSendWeeklyDigest({
      now,
      weekday: settings.digestWeekday ?? 0,
      hour: settings.weeklyHour ?? 22,
      minute: 0,
      timezone: settings.timezone ?? 8,
      lastSentAt,
    });
    if (!due) return;

    const hasTelegram = settings.notifyOnFailure !== false && Boolean(this.store.getKv(KV_SESSION));
    const hasWebhook = Boolean((settings.notifyWebhook ?? "").trim());
    if (!hasTelegram && !hasWebhook) return;

    const tz = settings.timezone ?? 8;
    const lastAttempt = Number(this.store.getKv("notify:weekly:lastAttemptAt") ?? 0);
    if (lastAttempt && now - lastAttempt < DIGEST_RETRY_MS) return;
    if (this.digestFailCount("weekly", now, tz) >= DIGEST_MAX_ATTEMPTS_PER_DAY) return;
    this.store.setKv("notify:weekly:lastAttemptAt", String(now));

    try {
      const thisWeek = weekStart(now, tz);
      const lastWeek = thisWeek - 7 * 86_400_000;
      const logs = this.store.listLogs({ limit: 1000, since: lastWeek });
      const runs = logs.filter((item) => item.source === "auto" || item.source === "manual");
      const current = runs.filter((item) => item.at >= thisWeek);
      const previous = runs.filter((item) => item.at < thisWeek);
      const tasks = this.store.listTasks();
      const counts = countTasks(tasks);

      const content = buildWeeklyDigest(
        {
          ok: current.filter((item) => item.ok).length,
          fail: current.filter((item) => !item.ok).length,
          prevOk: previous.filter((item) => item.ok).length,
          prevFail: previous.filter((item) => !item.ok).length,
          topFailed: topFailingTasks(current),
          totalTasks: counts.total,
          enabledTasks: counts.enabled,
          nextRunAt: this.store.earliestNextRun(),
        },
        { timezone: tz, now },
      );

      let delivered = false;
      if (hasTelegram) {
        try {
          await this.withClient((client) =>
            this.sendControlMessage(client, "me", `${content.title}\n${content.text}`),
          );
          delivered = true;
        } catch {
          /* 发不出去就只发 webhook */
        }
      }
      const webhook = await this.sendWebhook(settings, { title: content.title, text: content.text, card: content.card });
      if (webhook.ok) delivered = true;
      if (!delivered) {
        this.noteDigestFailure("weekly", now, tz, "所有通道都没发出去");
        return;
      }
      this.markDigestSent("weekly", now);
      this.store.addLog({
        taskId: null,
        taskName: null,
        at: now,
        ok: true,
        level: "info",
        message: "已发送周报",
        detail: `${content.title}\n${content.text}`,
        source: "system",
      });
    } catch (error) {
      this.noteDigestFailure("weekly", now, tz, errorMessage(error));
    }
  }

  /** 存储用量（字节）。DO 的 SQLite 存储上限按 10 GB 估算百分比。 */
  storageUsage(): { bytes: number; limitBytes: number; percent: number } {
    const limitBytes = 10 * 1024 * 1024 * 1024;
    let bytes = 0;
    try {
      bytes = this.ctx.storage.sql.databaseSize;
    } catch {
      bytes = 0;
    }
    return { bytes, limitBytes, percent: Math.min(100, Math.round((bytes / limitBytes) * 1000) / 10) };
  }

  /** 存储告警：超过阈值时提醒（每 24 小时最多一条） */
  private async maybeCheckStorage(now: number): Promise<void> {
    const settings = this.store.getSettings();
    if (!(settings.notifyEvents ?? []).includes("storage_warning")) return;
    const threshold = settings.storageWarnPercent ?? 0;
    if (!threshold) return;

    // 每 6 小时最多检查一次，别让 alarm 每次都读体积
    const lastCheck = Number(this.store.getKv("notify:storage:lastCheckAt") ?? 0);
    if (now - lastCheck < 6 * 3600_000) return;
    this.store.setKv("notify:storage:lastCheckAt", String(now));

    const usage = this.storageUsage();
    if (usage.percent < threshold) return;

    await this.notifyEvent(null, "storage_warning", {
      title: "💾 存储用量偏高",
      text:
        `已用 ${formatBytes(usage.bytes)}（约 ${usage.percent}%，阈值 ${threshold}%）。\n` +
        "可以先清空日志，或减少任务数量；长期偏高说明该换更大额度了。",
    });
  }

  /** 成功率告警：每小时最多算一次，每个任务每天最多提醒一条 */
  private async maybeCheckSuccessRate(now: number): Promise<void> {
    const settings = this.store.getSettings();
    if (!(settings.notifyEvents ?? []).includes("success_rate_low")) return;
    const threshold = settings.successRateThreshold ?? 0;
    if (!threshold) return;

    const lastCheck = Number(this.store.getKv("notify:rate:lastCheckAt") ?? 0);
    if (now - lastCheck < 3600_000) return;
    this.store.setKv("notify:rate:lastCheckAt", String(now));

    const windowDays = 7;
    const since = now - windowDays * 86_400_000;
    const logs = this.store.listLogs({ limit: 1000, since });
    const low = pickLowRateTasks(taskRates(logs, { threshold }), { threshold, minSamples: 3 });
    for (const item of low.slice(0, 5)) {
      const task = item.taskId ? this.store.getTask(item.taskId) : null;
      await this.notifyEvent(null, "success_rate_low", {
        title: `📉 任务「${item.name}」成功率偏低`,
        text: describeLowRate(item, { threshold, windowDays }),
        task,
      });
    }
  }

  private async tick(): Promise<LogEntry[]> {
    const now = Date.now();
    const settings = this.store.getSettings();
    // 日报 / 周报 / 存储 / 成功率这些检查都不依赖 Telegram 连接，先处理掉
    await this.maybeSendDigest(now);
    await this.maybeSendWeeklyDigest(now);
    await this.maybeCheckStorage(now);
    await this.maybeCheckSuccessRate(now);
    const ran: LogEntry[] = [];
    const logs: string[] = [];

    const shouldPoll =
      settings.triggerEnabled &&
      !!this.store.getKv(KV_SESSION) &&
      now - Number(this.store.getKv("trigger:lastPoll") ?? 0) >= this.pollIntervalMs();
    const due = this.store.dueTasks(now);
    const deletions = this.store.dueDeletions(now);

    if (!shouldPoll && !due.length && !deletions.length) {
      await this.scheduleNextAlarm();
      return ran;
    }

    try {
      await this.withClient(async (client) => {
        if (deletions.length) {
          try {
            await this.processDeletions(client, deletions);
          } catch (error) {
            logs.push(`延迟删除失败：${errorMessage(error)}`);
          }
        }
        if (shouldPoll) {
          this.store.setKv("trigger:lastPoll", String(now));
          const controlChat = settings.controlChat || "self";
          try {
            await this.pollTriggers(client, logs);
          } catch (error) {
            const message = errorMessage(error);
            logs.push(`触发器轮询失败（控制会话 ${controlChat}）：${message}`);
            // 连接类错误：换一条新连接重试一次（复用的 socket 可能已经半死）
            const transient = isConnectionError(message);
            let recovered = false;
            if (transient) {
              try {
                await this.dropClient();
                await this.withClient((fresh) => this.pollTriggers(fresh, logs));
                recovered = true;
                this.store.addLog({
                  taskId: null,
                  taskName: null,
                  at: Date.now(),
                  ok: true,
                  level: "info",
                  message: "触发器轮询：重连后成功",
                  source: "system",
                  detail: `控制会话 ${controlChat}`,
                });
              } catch (retryError) {
                logs.push(`重试仍失败：${errorMessage(retryError)}`);
              }
            }
            if (!recovered) {
              this.store.addLog({
                taskId: null,
                taskName: null,
                at: Date.now(),
                ok: false,
                level: "warn",
                message: `触发器轮询失败（控制会话 ${controlChat}）：${message}`,
                source: "system",
                detail: transient ? "已自动重连重试一次，仍失败" : null,
              });
            }
          }
        }
        if (due.length) {
          // 护栏：同一任务 45 秒内不重复执行（防止调度 bug / 窗口边界造成连发）
          const runnable: Task[] = [];
          for (const task of due) {
            const decision = decideRun(task, now, settings.timezone);
            if (!decision.run) {
              if (decision.reason !== "not-due") {
                this.store.addLog({
                  taskId: task.id,
                  taskName: task.name,
                  at: now,
                  ok: false,
                  level: "warn",
                  source: "system",
                  message:
                    decision.reason === "already-ran-today"
                      ? "跳过：今天已经执行过（每天类型任务一天只跑一次）"
                      : `跳过：${decision.detail ?? "刚执行过"}`,
                  detail: decision.detail ?? null,
                });
                if (decision.nextRunAt) this.store.setTaskNextRun(task.id, decision.nextRunAt);
              }
              continue;
            }
            runnable.push(task);
          }
          if (runnable.length) {
            const firstLogs = await this.runTasks(runnable, client);
            ran.push(...firstLogs);
            // 链式重试：开了自动重试的任务失败了就立刻再跑一次
            const retryCandidates = pickRetryTasks(runnable, firstLogs);
            if (retryCandidates.length) {
              const elapsed = Date.now() - now;
              if (elapsed > CHAIN_RETRY_MAX_ELAPSED_MS) {
                this.store.addLog({
                  taskId: null,
                  taskName: null,
                  at: Date.now(),
                  ok: true,
                  level: "warn",
                  message: `跳过链式重试：本轮调度已耗时 ${Math.round(elapsed / 1000)} 秒`,
                  detail: "失败任务不再补跑，等待下一次定时执行",
                  source: "system",
                });
              } else {
                // 用最新任务状态复查：第一轮失败可能已触发自动暂停，once 任务跑过也会被停用
                const retryTasks = retryCandidates
                  .map((task) => this.store.getTask(task.id))
                  .filter((task): task is Task => Boolean(task && task.enabled && task.autoRetry));
                if (retryTasks.length)
                  ran.push(...(await this.runTasks(retryTasks, client, { retry: true })));
              }
            }
          }
        }
      });
    } catch (error) {
      // 连不上 Telegram（或凭证失效）：把到期的任务顺延，避免每个 alarm 都重试同一批
      const failure = errorMessage(error);
      for (const task of due) {
        if (task.schedule.kind === "once") {
          this.store.updateTask(task.id, { enabled: false, nextRunAt: null }, Date.now());
        } else {
          this.store.setTaskNextRun(task.id, computeNextRun(task.schedule, Date.now(), settings.timezone));
        }
      }
      for (const deletion of deletions) this.noteDeletionFailure(deletion, failure);
      this.store.setKv(KV_LAST_ERROR, failure);
      this.store.addLog({
        taskId: null,
        taskName: null,
        at: Date.now(),
        ok: false,
        level: "error",
        message: `调度出错：${failure}`,
        source: "system",
        detail: logs.join("\n") || null,
      });
      // 连不上 / 会话过期会导致整批任务都跑不了，单独推一条
      await this.notifyConnectionProblem(null, failure);
    }

    await this.scheduleNextAlarm();
    return ran;
  }

  // ---------------------------------------------------------------- Telegram 会话

  private credentials(): Credentials {
    const stored = this.store.getJson<Credentials>(KV_CREDS, { apiId: null, apiHash: "" });
    if (stored.apiId && stored.apiHash) return stored;
    const apiId = Number(this.env.TG_API_ID ?? 0);
    const apiHash = String(this.env.TG_API_HASH ?? "");
    if (apiId && apiHash) return { apiId, apiHash };
    return stored;
  }

  private session(): string {
    return this.store.getKv(KV_SESSION) ?? "";
  }

  private requireCredentials(): { apiId: number; apiHash: string; session: string } {
    const creds = this.credentials();
    if (!creds.apiId || !creds.apiHash) throw new Error("还没配置 apiId / apiHash");
    return { apiId: Number(creds.apiId), apiHash: creds.apiHash, session: this.session() };
  }

  /**
   * 一次操作用一个连接；如果上一个操作刚结束不久（CLIENT_IDLE_REUSE_MS 内），
   * 直接复用仍然活着的 client，省掉一次重连 + 实体缓存回灌。
   *
   * 复用连接失败（socket 被 CM 掐断、DO 侧被驱逐前的半死状态）时**默认只丢弃连接、不重放 fn**：
   * fn 里可能已经发出消息 / 点了按钮，整段重放会把副作用再做一遍（约束 10）。
   * 只有明确无副作用的只读操作才可以传 `{ replay: true }` 在丢弃连接后重跑一次。
   */
  private async withClient<T>(
    fn: (client: TelegramClient) => Promise<T>,
    options: { replay?: boolean } = {},
  ): Promise<T> {
    const creds = this.requireCredentials();
    if (!creds.session) throw new Error("还没登录 Telegram");

    this.activeOps += 1;
    try {
      const reusable = this.reusableClient(creds);
      if (reusable) {
        try {
          const result = await fn(reusable);
          this.afterUse(reusable);
          return result;
        } catch (error) {
          if (!isConnectionError(error)) throw error;
          // 复用的连接可能已经半死：丢掉它；只有只读操作才重连重跑
          this.store.setKv(KV_LAST_ERROR, errorMessage(error));
          await this.dropClient();
          if (!options.replay) throw error;
          return await this.runWithFreshClient(creds, fn);
        }
      }

      return await this.runWithFreshClient(creds, fn);
    } finally {
      this.activeOps -= 1;
    }
  }

  private async runWithFreshClient<T>(
    creds: { apiId: number; apiHash: string; session: string },
    fn: (client: TelegramClient) => Promise<T>,
  ): Promise<T> {
    const client = createTgClient(creds);
    try {
      await client.connect();
      this.connected = true;
      this.store.setKv("connection:lastOkAt", String(Date.now()));
      this.restoreEntities(client);
      const result = await fn(client);
      this.afterUse(client);
      return result;
    } catch (error) {
      this.connected = false;
      this.store.setKv(KV_LAST_ERROR, errorMessage(error));
      throw error;
    } finally {
      if (CLIENT_IDLE_REUSE_MS > 0) this.keepWarm(client);
      else {
        await client.disconnect().catch(() => undefined);
        this.connected = false;
      }
    }
  }

  private reusableClient(creds: { apiId: number; session: string }): TelegramClient | null {
    if (CLIENT_IDLE_REUSE_MS <= 0) return null;
    const client = this.cachedClient;
    if (!client) return null;
    if (this.cachedClientKey !== `${creds.apiId}:${creds.session}`) return null;
    if (!client.connected) return null;
    return client;
  }

  /** 保存 session / 实体缓存，并刷新"最近使用"时间 */
  private afterUse(client: TelegramClient): void {
    this.persistEntities(client);
    this.persistSession(client);
    this.store.deleteKv(KV_LAST_ERROR);
    this.cachedClientTouchedAt = Date.now();
    // 复用路径的操作结束时重排空闲计时器（timer 在并发操作期间触发时会直接 return 不重排）
    if (CLIENT_IDLE_REUSE_MS > 0 && (this.cachedClient === client || this.cachedClient === null)) {
      this.keepWarm(client);
    }
  }

  private keepWarm(client: TelegramClient): void {
    if (!client.connected) return;
    this.cachedClient = client;
    this.cachedClientKey = this.credentialsKey();
    this.cachedClientTouchedAt = Date.now();
    if (this.idleTimer !== null) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      // 还有操作在跑：绝对不能断开，等它结束后 afterUse() 会重新排计时器
      if (this.activeOps > 0) return;
      const idleFor = Date.now() - this.cachedClientTouchedAt;
      if (idleFor >= CLIENT_IDLE_REUSE_MS) void this.dropClient();
      else this.keepWarm(this.cachedClient as TelegramClient);
    }, CLIENT_IDLE_REUSE_MS);
  }

  private credentialsKey(): string {
    const creds = this.credentials();
    return `${creds.apiId}:${this.session()}`;
  }

  /** 丢弃缓存的连接（登录态变化、出错、空闲超时都会走这里） */
  private async dropClient(): Promise<void> {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const client = this.cachedClient;
    this.cachedClient = null;
    this.cachedClientKey = null;
    this.connected = false;
    if (client) await client.disconnect().catch(() => undefined);
  }

  /**
   * 登录阶段的连接封装。
   *
   * 账号归属的 DC 不是默认 DC2 时，Telegram 会返回 `PHONE_MIGRATE_5` 之类的错误，
   * 要求去目标 DC 上重新发起登录（验证码要在那个 DC 上申请）。
   * teleproto 内部的重试本来会处理，但登录流程要拿到迁移后的 session，
   * 这里再自己兜一层：命中迁移错误就换到目标 DC 重连重试一次。
   */
  private async withLoginClient<T>(
    creds: { apiId: number; apiHash: string; session?: string },
    fn: (client: TelegramClient) => Promise<T>,
    options: { retryOnMigrate: boolean; startDc?: number | null } = { retryOnMigrate: true },
  ): Promise<T> {
    let pinnedDc: number | null = options.startDc ?? null;
    let retried = false;
    let lastError: unknown = null;

    for (let attempt = 0; attempt < 2; attempt++) {
      const usePinned = pinnedDc !== null && !creds.session;
      const client = usePinned
        ? createTgClientOnDc(creds, pinnedDc as number)
        : createTgClient({ apiId: creds.apiId, apiHash: creds.apiHash, session: creds.session ?? "" });
      try {
        await client.connect();
        return await fn(client);
      } catch (error) {
        lastError = error;
        const targetDc = migrateDcFromError(error);
        if (targetDc !== null) this.store.setKv("account:dc", String(targetDc));
        if (targetDc !== null && options.retryOnMigrate && !retried) {
          retried = true;
          pinnedDc = targetDc;
          continue;
        }
        if (targetDc !== null && !options.retryOnMigrate) {
          throw new Error(
            `该账号归属 DC${targetDc}，验证码需要在该数据中心申请：请重新点击「获取验证码」再登录（已自动记住 DC${targetDc}）`,
          );
        }
        if (targetDc !== null) {
          // 已经在目标 DC 上重试过，仍被要求迁移 —— 把上下文说清楚，方便排查
          throw new Error(
            `账号归属 DC${targetDc}，已在该 DC 重试仍被要求迁移（${errorMessage(error)}）。` +
              `请确认 apiId/apiHash 属于你自己的应用，并稍后重试`,
          );
        }
        throw error;
      } finally {
        await client.disconnect().catch(() => undefined);
      }
    }

    throw lastError ?? new Error("登录失败");
  }

  /** 把落地的实体缓存灌回新 client 的 session */
  private restoreEntities(client: TelegramClient): void {
    try {
      const rows = this.store.getJson<Array<[string, string, string | null, string | null, string | null]>>(
        KV_ENTITIES,
        [],
      );
      if (!rows.length) return;
      const cache = (client.session as unknown as { _entities?: Map<string, unknown> })._entities;
      if (!cache) return;
      for (const row of rows) {
        if (row?.[0]) cache.set(String(row[0]), row);
      }
    } catch {
      /* 缓存不可用就算了 */
    }
  }

  /** 把 session 里的实体缓存落地，下次连接直接用 */
  private persistEntities(client: TelegramClient): void {
    try {
      const cache = (client.session as unknown as { _entities?: Map<string, unknown[]> })._entities;
      if (!cache || cache.size === 0) return;
      const rows = [...cache.values()]
        .slice(-600)
        .map((row) => [
          row[0] != null ? String(row[0]) : "",
          row[1] != null ? String(row[1]) : "",
          (row[2] as string | null) ?? null,
          (row[3] as string | null) ?? null,
          (row[4] as string | null) ?? null,
        ]);
      this.store.setJson(KV_ENTITIES, rows);
    } catch {
      /* 忽略 */
    }
  }

  private persistSession(client: TelegramClient): void {
    try {
      const saved = client.session.save();
      if (typeof saved === "string" && saved) this.store.setKv(KV_SESSION, saved);
    } catch {
      /* ignore */
    }
  }

  // ---------------------------------------------------------------- 账号

  private async sendCode(body: { apiId?: number; apiHash?: string; phone?: string }) {
    const apiId = Number(body.apiId ?? this.credentials().apiId ?? 0);
    const apiHash = String(body.apiHash ?? this.credentials().apiHash ?? "");
    const phone = String(body.phone ?? "").trim();
    if (!apiId || !apiHash) throw new Error("请填写应用 ID 和应用密钥（在 my.telegram.org 申请）");
    if (!phone) throw new Error("请填写手机号（含国家码，例如 +8613800000000）");

    this.store.setJson(KV_CREDS, { apiId, apiHash });

    const knownDc = Number(this.store.getKv("account:dc") ?? 0) || null;
    const { result, session } = await this.withLoginClient(
      { apiId, apiHash },
      async (client) => {
        const sent = (await client.sendCode({ apiId, apiHash }, phone)) as {
          phoneCodeHash: string;
          isCodeViaApp: boolean;
        };
        return { result: sent, session: String(client.session.save() ?? "") };
      },
      { retryOnMigrate: true, startDc: knownDc },
    );

    const pending: PendingLogin = {
      apiId,
      apiHash,
      phone,
      phoneCodeHash: result.phoneCodeHash,
      session,
      stage: "code",
      at: Date.now(),
    };
    this.store.setJson(KV_PENDING, pending);
    return {
      stage: "code" as const,
      hint: result.isCodeViaApp ? "验证码已发送到 Telegram App" : "验证码已通过短信发送",
      dc: session ? Number(this.store.getKv("account:dc") ?? 0) || undefined : undefined,
    };
  }

  private async signIn(body: { code?: string; password?: string }) {
    const pending = this.store.getJson<PendingLogin | null>(KV_PENDING, null);
    if (!pending) throw new Error("请先获取验证码");
    if (Date.now() - pending.at > 10 * 60_000) {
      this.store.deleteKv(KV_PENDING);
      throw new Error("验证码已过期，请重新获取");
    }

    const outcome = await this.withLoginClient(
      { apiId: pending.apiId, apiHash: pending.apiHash, session: pending.session },
      async (client): Promise<{ kind: "password" } | { kind: "ok"; me: { id: string; username: string | null; firstName: string } }> => {
        if (body.code) {
          try {
            const auth = await client.invoke(
              new Api.auth.SignIn({
                phoneNumber: pending.phone,
                phoneCodeHash: pending.phoneCodeHash,
                phoneCode: String(body.code).trim(),
              }),
            );
            if (auth.className === "auth.AuthorizationSignUpRequired") {
              throw new Error("该号码还没有 Telegram 账号，请先在官方客户端注册");
            }
          } catch (error) {
            const message = errorMessage(error);
            if (message === "SESSION_PASSWORD_NEEDED") {
              this.store.setJson(KV_PENDING, {
                ...pending,
                stage: "password",
                session: String(client.session.save() ?? pending.session),
              } satisfies PendingLogin);
              return { kind: "password" };
            }
            if (message === "PHONE_CODE_INVALID") throw new Error("验证码不正确");
            if (message === "PHONE_CODE_EXPIRED") throw new Error("验证码已过期，请重新获取");
            throw error;
          }
        } else if (body.password) {
          const passwordInfo = await client.invoke(new Api.account.GetPassword());
          const check = await PasswordModule.computeCheck(passwordInfo, String(body.password));
          await client.invoke(new Api.auth.CheckPassword({ password: check }));
        } else {
          throw new Error("请填写验证码或两步验证密码");
        }

        const me = (await client.getMe()) as Api.User;
        const info = {
          id: String(me.id),
          username: me.username ?? null,
          firstName: me.firstName || me.username || "Telegram 用户",
        };
        this.store.setKv(KV_SESSION, String(client.session.save() ?? ""));
        this.store.setJson(KV_ME, info);
        return { kind: "ok", me: info };
      },
      { retryOnMigrate: false },
    );

    if (outcome.kind === "password") return { stage: "password" as const };

    this.store.setKv(KV_PHONE, pending.phone);
    this.store.deleteKv(KV_PENDING);
    this.store.deleteKv(KV_LAST_ERROR);
    this.resetTriggerCursor();
    await this.scheduleNextAlarm();
    return {
      ok: true as const,
      me: { ...outcome.me, id: maskValue(outcome.me.id, 3) },
    };
  }

  /**
   * 管理员 ID 默认 = 当前登录的 Telegram 账号。
   * 只在「从没设置过」时填一次（用 kv 标记），用户日后手动清空不会被覆盖。
   */
  private applyDefaultAdminId(meId: string): void {
    const settings = this.store.getSettings();
    const should = shouldAutoFillAdminId({
      adminUserId: settings.adminUserId,
      meId,
      alreadyAutoFilled: Boolean(this.store.getKv("adminId:autoFilled")),
    });
    if (!should) return;
    this.store.saveSettings({ adminUserId: String(meId) });
    this.store.setKv("adminId:autoFilled", "1");
    this.store.addLog({
      taskId: null,
      taskName: null,
      at: Date.now(),
      ok: true,
      level: "info",
      message: `管理员 ID 已设为当前账号（${maskValue(meId, 3)}）`,
      source: "system",
      detail: "只有这个账号发出的消息指令会生效；可在设置里修改。",
    });
  }

  private async logout() {
    const session = this.session();
    if (session) {
      try {
        const creds = this.credentials();
        if (creds.apiId && creds.apiHash) {
          const client = createTgClient({ apiId: Number(creds.apiId), apiHash: creds.apiHash, session });
          await client.connect();
          await client.invoke(new Api.auth.LogOut()).catch(() => undefined);
          await client.disconnect().catch(() => undefined);
        }
      } catch {
        /* 忽略：本地登出优先 */
      }
    }
    await this.dropClient();
    // 管理员 ID 与当前账号相同时一并清空，便于切换账号后重新回填。
    const me = this.store.getJson<AccountInfo["me"]>(KV_ME, null);
    const settings = this.store.getSettings();
    if (me?.id && settings.adminUserId && settings.adminUserId === me.id) {
      this.store.saveSettings({ adminUserId: "" });
      this.store.deleteKv("adminId:autoFilled");
    }
    this.store.deleteKv(KV_SESSION);
    this.store.deleteKv(KV_ME);
    this.store.deleteKv(KV_PENDING);
    this.resetTriggerCursor();
    await this.scheduleNextAlarm();
    return { ok: true };
  }

  private async resolvePeer(query: string) {
    const raw = query.trim();
    if (!raw) throw new Error("目标为空");
    return this.serialize(() =>
      this.withClient(
        async (client) => {
          const entity = await resolveEntity(client, raw);
          return { peer: await this.toTarget(client, entity, raw) };
        },
        { replay: true },
      ),
    );
  }

  // ---------------------------------------------------------------- 触发消息

  /** 最近一次登记的目标（30 分钟内有效） */
  private rememberedTarget(): Target | null {
    const stored = this.store.getJson<{ target?: Target; at?: number } | null>(KV_TRIGGER_TARGET, null);
    if (!stored?.target || !stored.at) return null;
    if (Date.now() - stored.at > 30 * 60_000) return null;
    return stored.target;
  }

  private resetTriggerCursor(controlRefs?: string | string[]): void {
    const current = this.store.getSettings().controlChat || "self";
    const requested = controlRefs === undefined ? [current] : Array.isArray(controlRefs) ? controlRefs : [controlRefs];
    const refs = new Set<string>(requested.map((item) => item || "self").concat(current));
    for (const ref of refs) {
      this.store.deleteKv(`trigger:cursor:${ref}`);
      // 保留键存在（空集合）以区别于「升级前无键」：避免退回旧的首字符启发式误跳过有效笔记
      this.store.setJson(this.ownMsgKey(ref), []);
      this.store.deleteKv(this.ownPendingKey(ref));
    }
  }

  /** 控制会话标识（触发游标 / 自身消息登记共用同一个 key 后缀） */
  private controlRef(): string {
    return this.store.getSettings().controlChat || "self";
  }

  private ownMsgKey(controlRef: string): string {
    return `trigger:ownMsgs:${controlRef}`;
  }

  private ownPendingKey(controlRef: string): string {
    return `trigger:ownPending:${controlRef}`;
  }

  /** 读「自己发出的消息 id」区间登记；present=false 表示还没有登记（升级前的历史消息） */
  private readOwnRanges(controlRef: string): { present: boolean; ranges: OwnRange[] } {
    const raw = this.store.getKv(this.ownMsgKey(controlRef));
    if (raw === null) return { present: false, ranges: [] };
    const parsed = this.store.getJson<OwnRange[]>(this.ownMsgKey(controlRef), []);
    return { present: true, ranges: Array.isArray(parsed) ? parsed : [] };
  }

  private recordOwnMessages(controlRef: string, ids: number[]): void {
    if (!ids.length) return;
    const { ranges } = this.readOwnRanges(controlRef);
    const cursorKey = `trigger:cursor:${controlRef}`;
    const cursor = Number(this.store.getKv(cursorKey) ?? 0) || 0;
    const combined = addOwnIds(ranges, ids);
    const capped = capOwnRanges(combined, cursor, MAX_OWN_MESSAGES);
    const cursorAdvanced = capped.cursor > cursor;
    if (capped.truncated) {
      this.noteOwnOverflow(controlRef, countOwnIds(capped.ranges), "已达到上限并保留最新登记", cursorAdvanced);
    }
    if (cursorAdvanced) this.store.setKv(cursorKey, String(capped.cursor));
    this.store.setJson(this.ownMsgKey(controlRef), capped.ranges);
  }

  /** 游标推进后清理已轮询过的登记（游标之后的消息完整保留，不按容量硬淘汰） */
  private pruneOwnMessages(controlRef: string, cursor: number): void {
    if (this.store.getKv(this.ownMsgKey(controlRef)) === null) return;
    const { ranges } = this.readOwnRanges(controlRef);
    this.store.setJson(this.ownMsgKey(controlRef), pruneOwnRanges(ranges, cursor));
  }

  private recordPendingOwn(controlRef: string, text: string): void {
    const key = this.ownPendingKey(controlRef);
    const list = this.store.getJson<PendingOwnMessage[]>(key, []);
    this.store.setJson(key, addPendingOwn(Array.isArray(list) ? list : [], text, Date.now()));
  }

  private noteOwnOverflow(
    controlRef: string,
    count: number,
    detail: string,
    cursorAdvanced = false,
  ): void {
    const now = Date.now();
    const lastWarnAt = Number(this.store.getKv("trigger:ownOverflowAt") ?? 0);
    if (now - lastWarnAt <= 6 * 3600_000) return;
    this.store.setKv("trigger:ownOverflowAt", String(now));
    this.store.addLog({
      taskId: null,
      taskName: null,
      at: now,
      ok: false,
      level: "warn",
      message: `自身消息登记${detail}（当前 ${count} 条）`,
      detail: cursorAdvanced
        ? `控制会话 ${controlRef}；较早的自身消息区间已通过推进轮询游标跳过，区间内夹带的普通消息也可能被跳过。`
        : `控制会话 ${controlRef}；首次轮询基线尚未建立，或仅删除了较早登记而未推进游标。`,
      source: "system",
    });
  }

  /** 发送登记与任务目标匹配共用的控制会话身份判断 */
  private isControlChat(chat: "me" | EntityLike | Target): boolean {
    const me = this.store.getJson<AccountInfo["me"]>(KV_ME, null);
    if (chat === "me") return isControlChatTarget(this.controlRef(), "me", me);
    const value = chat as { id?: unknown; username?: string | null; kind?: "user" | "chat" | "channel"; className?: string };
    const inferredKind =
      value.kind ??
      (/Channel/i.test(value.className ?? "")
        ? "channel"
        : /Chat/i.test(value.className ?? "")
          ? "chat"
          : "user");
    return isControlChatTarget(
      this.controlRef(),
      { id: value.id, username: value.username, kind: inferredKind },
      me,
    );
  }

  /**
   * 往控制会话发消息并把消息 id 登记为「自己发的」（防止下一轮轮询把它当用户指令解析）。
   * `me` 与控制会话显式配置成当前账号 ID/用户名时也属于同一收藏夹。
   */
  private async sendControlMessage(client: TelegramClient, chat: "me" | EntityLike, text: string): Promise<void> {
    const controlRef = this.controlRef();
    // 显式传实体只用于控制会话本身；"me" 才需要判断控制会话是否配置成收藏夹/当前账号。
    const isControlTarget = chat !== "me" || this.isControlChat("me");
    try {
      const sent = (await client.sendMessage(chat as never, { message: text, parseMode: false })) as { id?: number };
      if (sent?.id && isControlTarget) this.recordOwnMessages(controlRef, [sent.id]);
    } catch (error) {
      // 发送抛错拿不到 id，但消息可能已经到达：留下待核对记录，下次拉取时按文本+时间窗补登记
      if (isControlTarget) this.recordPendingOwn(controlRef, text);
      throw error;
    }
  }

  /** 用新拉到的 out 消息核对待核对记录（发送抛错但消息其实已到达的场景） */
  private reconcilePendingOwnMessages(controlRef: string, messages: Api.Message[]): void {
    const key = this.ownPendingKey(controlRef);
    const pending = this.store.getJson<PendingOwnMessage[]>(key, []);
    if (!Array.isArray(pending) || !pending.length) return;
    const outMessages = messages
      .filter((item) => item.out)
      .map((item) => ({
        id: item.id,
        text: String(item.message ?? ""),
        at: typeof item.date === "number" ? item.date * 1000 : undefined,
      }));
    const { matchedIds, remaining } = reconcilePendingOwn(pending, outMessages, Date.now());
    if (matchedIds.length) this.recordOwnMessages(controlRef, matchedIds);
    this.store.setJson(key, remaining);
  }

  /** 任务目标是否就是当前控制会话（任务发给控制会话的消息也要登记为「自己发的」） */
  private matchesControlChat(target: Target): boolean {
    return this.isControlChat(target);
  }

  private async pollTriggers(client: TelegramClient, logs: string[]): Promise<void> {
    const settings = this.store.getSettings();
    const controlRef = settings.controlChat || "self";
    const entity = await resolveEntity(client, controlRef);
    const cursorKey = `trigger:cursor:${controlRef}`;
    const cursor = Number(this.store.getKv(cursorKey) ?? 0);

    // 旧版本可能留下超过当前上限的登记；保留限频告警，新写入路径会立即压缩恢复。
    const ownCount = countOwnIds(this.readOwnRanges(controlRef).ranges);
    if (ownCount > MAX_OWN_MESSAGES) {
      this.noteOwnOverflow(controlRef, ownCount, "超过上限");
    }

    // 一次只取最近 20 条会在「短时间内发很多指令」时静默丢消息：
    // 游标直接跳到最高 id，中间那些没被看到的就再也不会被处理了。
    // 这里按批往回翻，直到取够 5 批（500 条）或已经翻到游标之前。
    const batchSize = TRIGGER_FETCH_BATCH;
    const collected: Api.Message[] = [];
    let offsetId = 0;
    for (let batch = 0; batch < TRIGGER_FETCH_BATCHES; batch += 1) {
      const page = (await client.getMessages(entity as never, {
        limit: batchSize,
        ...(offsetId ? { offsetId } : {}),
      })) as Api.Message[];
      if (!page.length) break;
      collected.push(...page);
      const lowest = Math.min(...page.map((message) => message.id));
      if (!cursor || lowest <= cursor) break;
      offsetId = lowest;
    }
    const messages = dedupeById(collected);
    if (!messages.length) {
      // 没有消息也按 TTL 清理待核对记录，避免长期无消息时 pending kv 永不过期
      this.reconcilePendingOwnMessages(controlRef, []);
      return;
    }
    const highest = Math.max(cursor, ...messages.map((message) => message.id));

    if (!cursor) {
      // 首次只记录游标，避免把历史消息全解析一遍
      this.store.setKv(cursorKey, String(highest));
      this.pruneOwnMessages(controlRef, highest);
      this.reconcilePendingOwnMessages(controlRef, []);
      // 把这件事写进日志：否则"发了配置却没反应"会让人以为是坏了
      this.store.addLog({
        taskId: null,
        taskName: null,
        at: Date.now(),
        ok: true,
        level: "info",
        message: `触发器首次轮询：记录游标 #${highest}（之前的历史消息不处理，从现在开始监听）`,
        source: "system",
        detail: `控制会话：${controlRef}\n如果刚刚发过配置，请再发一次。`,
      });
      const greetKey = `trigger:greeted:${controlRef}`;
      if (!this.store.getKv(greetKey)) {
        this.store.setKv(greetKey, "1");
        await this.sendControlMessage(client, entity as never, welcomeText(settings.triggerPrefix ?? "")).catch(
          () => undefined,
        );
      }
      return;
    }

    const fresh = messages.filter((message) => message.id > cursor).sort((a, b) => a.id - b.id);
    // 上次发送抛错没拿到 id 的消息可能其实已到达：按文本+时间窗补登记为「自己发的」
    this.reconcilePendingOwnMessages(controlRef, fresh);
    if (fresh.length) {
      logs.push(`本轮轮询：${fresh.length} 条新消息（cursor=${cursor} → ${highest}）`);
      this.store.addLog({
        taskId: null,
        taskName: null,
        at: Date.now(),
        ok: true,
        level: "info",
        message: `触发器轮询：发现 ${fresh.length} 条新消息`,
        source: "system",
        detail: fresh.map((item) => `#${item.id} ${(item.message ?? "").slice(0, 80).replace(/\n/g, " / ") || "（无文本）"}`).join("\n"),
      });
    }
    for (const message of fresh) {
      try {
        await this.handleTriggerMessage(client, entity, message, settings, logs);
      } catch (error) {
        this.store.addLog({
          taskId: null,
          taskName: null,
          at: Date.now(),
          ok: false,
          level: "error",
          message: `处理触发消息失败：${errorMessage(error)}`,
          detail: (message.message ?? "").slice(0, 500),
          source: "trigger",
        });
      }
    }
    const nextCursor = Math.max(
      cursor,
      Number(this.store.getKv(cursorKey) ?? 0) || 0,
      highest,
    );
    this.store.setKv(cursorKey, String(nextCursor));
    this.pruneOwnMessages(controlRef, nextCursor);
  }

  private async handleTriggerMessage(
    client: TelegramClient,
    entity: Parameters<TelegramClient["sendMessage"]>[0],
    message: Api.Message,
    settings: Settings,
    logs: string[],
  ): Promise<void> {
    const raw = (message.message ?? "").trim();
    // 超长消息不解析（保护 CPU，也避免被拿来塞垃圾）
    const text = raw.slice(0, 2000);

    /** 识别链路，最后统一写进日志 detail —— 出了问题能一眼看到卡在哪 */
    const trace: string[] = [
      `消息 #${message.id}：${text.replace(/\n/g, " / ").slice(0, 120) || "（无文本）"}`,
      `out=${String(message.out)} senderId=${String(message.senderId ?? "—")} 控制会话=${settings.controlChat || "self"}`,
    ];
    const record = (ok: boolean, summary: string, extra?: { taskId?: number; taskName?: string }) => {
      const detailText = scrubSensitiveText(trace.join("\n")) ?? "";
      this.store.setJson("trigger:lastEvent", {
        at: Date.now(),
        ok,
        message: summary,
        detail: detailText,
      });
      this.store.addLog({
        source: "trigger",
        taskId: extra?.taskId ?? null,
        taskName: extra?.taskName ?? null,
        at: Date.now(),
        ok,
        level: ok ? "info" : "warn",
        message: summary,
        detail: detailText,
      });
    };

    if (!text) return;
    if (message.out) {
      // out=true 的消息要区分「系统自己发的」与「用户笔记」：
      // 系统消息按发送时登记的 id 精确跳过；ownMsgs 键还不存在（升级前历史）时退回首字符兜底
      const own = this.readOwnRanges(settings.controlChat || "self");
      const action = decideTriggerMessage({
        out: true,
        id: message.id,
        ownKeyPresent: own.present,
        ranges: own.ranges,
        isOwnReplyMarker: isOwnReply(text),
      });
      if (action !== "parse") return;
    }

    if (settings.adminUserId && String(message.senderId ?? "") && String(message.senderId) !== settings.adminUserId) {
      trace.push(`忽略：发送者不是配置的 adminUserId（${maskValue(settings.adminUserId, 3)}）`);
      record(false, "忽略触发消息：发送者不是管理员");
      return;
    }

    // 控制会话是群组、又没配 adminUserId 时，只认「自己发的」消息。
    // 否则群里任何人都能让我这个账号往任意聊天发消息（等于开放了发信能力）。
    const controlChatIsSelf = (settings.controlChat || "self") === "self";
    if (!controlChatIsSelf && !settings.adminUserId && !message.out) {
      trace.push("忽略：群聊控制会话未配 adminUserId，且消息不是本人发的");
      record(false, "忽略触发消息：群聊里请到设置填 adminUserId");
      return;
    }

    const reply = async (body: string) => {
      await this.sendControlMessage(client, entity as never, body);
    };

    // 机器人自己发来的消息不当作配置（控制会话设成机器人的聊天时，别把欢迎语当指令）
    if (!message.out) {
      const sender = message.senderId as { className?: string; userId?: unknown } | undefined;
      if (sender?.className === "PeerUser") {
        try {
          const entityOfSender = await client.getEntity(sender as never);
          if ((entityOfSender as unknown as { bot?: boolean }).bot) return;
        } catch {
          /* 拿不到就按普通消息处理 */
        }
      }
    }

    // 可选前缀：设置后只有以它开头的消息才当配置解析，收藏夹里的随手笔记不会被误处理
    const prefix = (settings.triggerPrefix ?? "").trim();
    let messageText = text;
    if (prefix) {
      const stripped = stripTriggerPrefix(text, prefix);
      if (stripped.matched) {
        messageText = stripped.rest;
        trace.push(`命中前缀「${prefix}」，去掉后：${messageText.slice(0, 80)}`);
      } else {
        // 没前缀：只允许"纯转发/分享"用来登记目标，其余静默忽略
        const hinted = await this.inferTarget(client, entity, message);
        if (hinted) {
          this.store.setJson(KV_TRIGGER_TARGET, { target: hinted, at: Date.now() });
          trace.push(`未带前缀，但有可识别来源 → 登记目标：${JSON.stringify(redactTarget(hinted))}`);
          record(true, `登记目标（无前缀）：${hinted.title || (hinted.username ? `@${hinted.username}` : hinted.id)}`);
        } else if (findTimeToken(tokenize(text))) {
          trace.push(`看起来像配置但缺少前缀「${prefix}」→ 忽略`);
          record(false, `忽略：消息缺少前缀「${prefix}」`);
          // 只在"看起来像配置"时提醒，且 10 分钟最多一次，避免刷屏
          const lastHint = Number(this.store.getKv("trigger:prefixHintAt") ?? 0);
          if (Date.now() - lastHint > 10 * 60_000) {
            this.store.setKv("trigger:prefixHintAt", String(Date.now()));
            await this.sendControlMessage(
              client,
              entity as never,
              `需要在开头加「${prefix}」，例如：\n${prefix} ${text.slice(0, 120)}`,
            ).catch(() => undefined);
          }
        }
        return;
      }
      if (!messageText) return;
    }

    // 这条消息自己指向谁（转发来源 / 联系人卡片 / 链接 / 回复的那条 / 最近的上一条）
    const hint = await this.inferTarget(client, entity, message);
    const hasTime = Boolean(findTimeToken(tokenize(messageText)));

    // 没有时间表达式 → 当成「目标登记」。
    // 常见操作是「先转发机器人到收藏夹，再单独发一条 9.30 签到」；
    // 纯转发不回复（否则机器人每转发一次都要被数落一顿），只在完全看不懂时才提示。
    if (!hasTime) {
      if (hint) {
        this.store.setJson(KV_TRIGGER_TARGET, { target: hint, at: Date.now() });
        logs.push(`登记目标：${hint.username ?? hint.title ?? hint.id}`);
        trace.push(`没有时间表达式 → 只登记目标：${JSON.stringify(redactTarget(hint))}`);
        record(true, `登记目标：${hint.title || (hint.username ? `@${hint.username}` : hint.id)}`);
        return;
      }
      trace.push("没有时间表达式，也没有可识别的目标 → 回帮助文本");
      record(false, "触发消息无法识别（缺时间/目标），已回帮助文本");
      await reply(helpText(settings.triggerPrefix ?? ""));
      return;
    }

    const ctx: TriggerContext = {
      defaultTarget: settings.defaultTarget || undefined,
      forwarded: hint ?? this.rememberedTarget(),
      sourceChat: await this.toTarget(client, entity, ""),
    };

    trace.push(
      `上下文：推断目标=${hint ? JSON.stringify(redactTarget(hint)) : "无"} 记住的目标=${this.rememberedTarget() ? "有" : "无"} 默认目标=${settings.defaultTarget || "无"}`,
    );

    const parsed = parseTrigger(messageText, ctx);
    if (!parsed.ok) {
      trace.push(`解析失败：${parsed.error}`);
      record(false, `触发解析失败：${parsed.error}`);
      await reply(`⚠️ ${parsed.error}`);
      return;
    }

    const result = parsed.result;
    logs.push(`${result.kind}: ${messageText.slice(0, 60)}`);

    switch (result.kind) {
      case "help": {
        trace.push("命令：帮助");
        record(true, "触发器命令：帮助");
        await reply(helpText(settings.triggerPrefix ?? ""));
        return;
      }
      case "list": {
        trace.push("命令：列表");
        record(true, "触发器命令：列表");
        await reply(this.renderTaskList());
        return;
      }
      case "create": {
        const incoming = result.task as TaskInput;
        trace.push(
          `推断到的目标：${
            hint
              ? `${hint.title ?? ""}${hint.title && hint.username ? " " : ""}${hint.username ? `@${hint.username}` : ""}（kind=${hint.kind} id=${hint.id}${
                  hint.accessHash ? " hash=有" : ""
                }）`.trim()
              : "无（使用记住的目标 / 默认目标）"
          }`,
        );
        const enriched = await this.enrichTarget(
          client,
          { ...incoming, nameAuto: result.autoName === true },
          trace,
        );
        // 自动生成的名字要用「补全后的目标」重新算，否则会留下旧标签（@username）
        if (result.autoName) {
          const regenerated = defaultName(enriched.target, enriched.steps ?? []);
          if (regenerated !== enriched.name) {
            trace.push(`任务名按最终目标生成：${regenerated}（原：${enriched.name}）`);
            enriched.name = regenerated;
          }
          enriched.nameAuto = true;
        } else {
          enriched.nameAuto = false;
        }
        trace.push(`目标最终：${JSON.stringify(redactTarget(enriched.target))}`);
        trace.push(`调度：${JSON.stringify(enriched.schedule)}`);
        trace.push(`动作：${(enriched.steps ?? []).map((step) => step.type).join(" → ")}`);

        const { task, created } = this.createTask(enriched);
        trace.push(created ? `建任务：#${task.id}` : `已存在相同任务 #${task.id}，未重复创建`);
        record(true, created ? `触发器创建任务 #${task.id}` : `跳过重复任务（已有 #${task.id}）`, {
          taskId: task.id,
          taskName: task.name,
        });
        await reply(
          created
            ? `✅ 已创建任务 #${task.id}\n「${task.name}」\n⏰ 下次执行 ${formatInTimezone(task.nextRunAt, settings.timezone)}（UTC${settings.timezone >= 0 ? "+" : ""}${settings.timezone}）\n${result.explanation ?? ""}`
            : `ℹ️ 已有相同任务 #${task.id}「${task.name}」，没有重复创建\n要重建的话，先发「删除 ${task.id}」`,
        );
        return;
      }
      case "run":
      case "enable":
      case "disable":
      case "delete": {
        const found = this.store.findTask(result.argument ?? "");
        if (!found) {
          await reply(`❌ 没找到任务「${result.argument ?? ""}」，发「列表」看看`);
          return;
        }
        if (result.kind === "delete") {
          trace.push(`命令：删除任务 #${found.id}`);
          record(true, `触发器命令：删除 #${found.id}`, { taskId: found.id, taskName: found.name });
          this.store.deleteTask(found.id);
          this.liveRuns.delete(found.id);
          await this.scheduleNextAlarm();
          await reply(`🗑️ 已删除任务 #${found.id}「${found.name}」`);
          return;
        }
        if (result.kind === "enable" || result.kind === "disable") {
          this.updateTask(found.id, { enabled: result.kind === "enable" });
          await this.scheduleNextAlarm();
          await reply(
            `${result.kind === "enable" ? "✅" : "⏸️"} 任务 #${found.id}「${found.name}」已${result.kind === "enable" ? "启用" : "停用"}`,
          );
          return;
        }
        const task = this.store.getTask(found.id)!;
        trace.push(`命令：立即执行任务 #${task.id}`);
        record(true, `触发器命令：立即执行 #${task.id}`, { taskId: task.id, taskName: task.name });
        const [log] = await this.runTasks([task], client, { manual: true });
        await reply(`${log.ok ? "✅" : "❌"} 任务 #${task.id} ${task.name}\n${log.message}${log.detail ? `\n${log.detail}` : ""}`.slice(0, 3500));
        return;
      }
      default:
        await reply(helpText(settings.triggerPrefix ?? ""));
    }
  }

  /**
   * 推断签到目标。用户表达"发给谁"的方式，按可信度从高到低：
   *
   *  1. 转发 / 分享机器人消息 → fwd_from.from_id
   *  2. **回复了机器人的某条消息** → 取被回复消息的发送者 / 转发来源
   *  3. 分享联系人卡片 → media.user_id
   *  4. 内联机器人 → via_bot_id
   *  5. 文本或网页预览里的 t.me 链接
   *
   * 注：触发消息本身的发送者永远是账号自己，所以只在"被回复的消息"里才看发送者。
   */
  private async inferTarget(
    client: TelegramClient,
    chat: Parameters<TelegramClient["sendMessage"]>[0],
    message: Api.Message,
  ): Promise<Target | null> {
    const direct = await this.resolveHint(client, messageTargetHint(message as unknown as MessageLike, { allowSender: false }));
    if (direct) return direct;

    const replyTo = (message as unknown as {
      replyTo?: { replyToMsgId?: number; replyToPeerId?: unknown };
    }).replyTo;

    // 跨会话回复（新版 layer 才有 reply_to_peer_id）
    if (replyTo?.replyToPeerId) {
      try {
        const entity = await client.getEntity(replyTo.replyToPeerId as never);
        return await this.toTarget(client, entity, "");
      } catch {
        /* 忽略，继续走同会话回复 */
      }
    }

    // 同会话回复：把被回复的那条消息捞出来再推断一次
    const repliedId = replyTo?.replyToMsgId;
    if (repliedId) {
      try {
        const [replied] = (await client.getMessages(chat as never, { ids: [repliedId] })) as Api.Message[];
        if (replied) {
          const fromReplied = await this.resolveHint(
            client,
            messageTargetHint(replied as unknown as MessageLike, { allowSender: true }),
          );
          if (fromReplied) return fromReplied;
        }
      } catch {
        /* 忽略 */
      }
    }

    return null;
  }

  /** 把纯函数里提取出的线索换成真实实体 */
  private async resolveHint(client: TelegramClient, hint: MessageTargetHint | null): Promise<Target | null> {
    if (!hint) return null;

    if (hint.kind === "peer") {
      const peer = hint.peer;
      const instance =
        peer.className === "PeerChannel"
          ? new Api.PeerChannel({ channelId: peer.channelId as never })
          : peer.className === "PeerChat"
            ? new Api.PeerChat({ chatId: peer.chatId as never })
            : new Api.PeerUser({ userId: peer.userId as never });
      try {
        const entity = await client.getEntity(instance as never);
        // 线索来自"发送者"时，只认机器人/频道/群，避免群里随便谁的发言都被当成目标
        if (hint.fromSender && peer.className === "PeerUser") {
          const isBot = Boolean((entity as unknown as { bot?: boolean }).bot);
          if (!isBot) return null;
        }
        return await this.toTarget(client, entity, "");
      } catch {
        return null;
      }
    }

    if (hint.kind === "username") {
      try {
        const entity = await client.getEntity(hint.value);
        return await this.toTarget(client, entity, hint.value);
      } catch {
        return { kind: "user", id: hint.value, username: hint.value };
      }
    }

    return null;
  }

  private async toTarget(client: TelegramClient, entity: unknown, fallback: string): Promise<Target> {
    const anyEntity = entity as {
      className?: string;
      id?: unknown;
      title?: string;
      firstName?: string;
      lastName?: string;
      username?: string;
      accessHash?: unknown;
    };
    const kind = anyEntity.className === "Channel" ? "channel" : anyEntity.className === "Chat" ? "chat" : "user";
    let id = String(anyEntity.id ?? fallback);
    try {
      id = (await client.getPeerId(entity as never)) ?? id;
    } catch {
      /* ignore */
    }
    // 显示名：群/频道用 title，用户用「名 + 姓」，都没有才退回 username / id
    const displayName =
      anyEntity.title ||
      [anyEntity.firstName, anyEntity.lastName].filter(Boolean).join(" ").trim() ||
      undefined;
    const title = displayName;
    const accessHash = anyEntity.accessHash;
    return {
      kind,
      id,
      title,
      username: anyEntity.username,
      peerKind: classifyPeer(entity),
      // 记下 access_hash：私有机器人/用户没有 username 时，只能靠它解析
      ...(accessHash !== undefined && accessHash !== null ? { accessHash: String(accessHash) } : {}),
    };
  }

  /** 只从 /resolve 已落地的实体缓存补元信息，不等待 Telegram 连接或串行队列。 */
  private hydratePrivateTarget(target: Target): Target {
    if (!target?.id || target.username || target.accessHash) return target;
    const rows = this.store.getJson<Array<[string, string, string | null, string | null, string | null]>>(
      KV_ENTITIES,
      [],
    );
    const ids = new Set([String(target.id)]);
    if (/^\d+$/.test(String(target.id))) {
      if (target.kind === "channel") ids.add(`-100${target.id}`);
      if (target.kind === "chat") ids.add(`-${target.id}`);
    }
    const cached = rows.find((row) => Array.isArray(row) && ids.has(String(row[0])));
    if (!cached) return target;
    const accessHash = String(cached[1] ?? "").trim();
    const username = cached[2] ? String(cached[2]).trim() || undefined : undefined;
    return {
      ...target,
      ...(username ? { username } : {}),
      ...(accessHash ? { accessHash } : {}),
    };
  }

  private hydratePrivateTargets(input: TaskInput): TaskInput {
    const hasPrimary = isObjectRecord(input.target);
    // 主目标只解析/合并一次，同一结果同时写回 target 与 targets[0]
    const target = hasPrimary
      ? this.hydratePrivateTarget(input.target as unknown as Target)
      : input.target;
    const targets = Array.isArray(input.targets)
      ? input.targets.map((item, index) => {
          if (index === 0 && hasPrimary) return item;
          return isObjectRecord(item) ? this.hydratePrivateTarget(item as unknown as Target) : item;
        })
      : input.targets;
    const hydrated = { ...input, target, ...(targets ? { targets } : {}) };
    return hasPrimary ? syncPrimaryTarget(hydrated, target as Target) : hydrated;
  }

  private renderTaskList(): string {
    const tasks = this.store.listTasks();
    if (!tasks.length) return "📋 还没有任务。在收藏夹发一条 `9.30 签到` 试试，或发「帮助」看写法。";
    const settings = this.store.getSettings();
    const lines = tasks.map((task) => {
      const status = task.enabled ? "✅" : "❌";
      const target = task.target.username ? `@${task.target.username}` : task.target.title || task.target.id;
      const next = formatInTimezone(task.nextRunAt, settings.timezone);
      const last = task.lastResult === "ok" ? "上次成功" : task.lastResult === "fail" ? "上次失败" : "还没执行过";
      const kind = PEER_KIND_TEXT[task.target.peerKind ?? ""] ?? "";
      return `${status} #${task.id} ${task.name}\n   ${kind ? `${kind} ` : ""}${target} · 下次 ${next} · ${last}`;
    });
    return ["📋 任务列表", ...lines, "", "管理：立即 3 · 开启 3 · 关闭 3 · 删除 3"].join("\n");
  }

  // ---------------------------------------------------------------- 任务

  /**
   * 补全目标任务信息。
   *
   * DSL 里从链接（`https://t.me/xxx_bot 9.30 签到`）解析出来的目标只有 username，
   * 没有显示名 —— 直接建任务就会得到 `@xxx_bot 签到` 这种名字。
   * 这里用当前连接把实体解析出来，补上 title / access_hash。
   */
  private async enrichTarget(client: TelegramClient, input: TaskInput, trace?: string[]): Promise<TaskInput> {
    const label = input.target.username ? `@${input.target.username}` : input.target.id;
    if (input.target.title && input.target.accessHash && input.target.peerKind) {
      trace?.push(`目标已带显示名：${input.target.title}（${label}，${input.target.peerKind}）`);
      return syncPrimaryTarget(input, input.target);
    }
    try {
      trace?.push(`解析目标 ${label} …`);
      const entity = await resolveEntity(client, input.target);
      const target = await this.toTarget(client, entity, input.target.id);
      trace?.push(
        `解析成功：kind=${target.kind} id=${target.id} title=${target.title ?? "（无）"} ` +
          `username=${target.username ? `@${target.username}` : "（无）"} access_hash=${target.accessHash ? "有" : "无"}`,
      );
      const merged = mergeResolvedTarget(input.target, target);
      const autoRename = shouldAutoRename({
        name: input.name,
        nameAuto: input.nameAuto,
        target: input.target,
        steps: input.steps ?? [],
      });
      const name = autoRename ? renameForTarget(input.name, input.target, merged) : input.name;
      if (name !== input.name) trace?.push(`任务名同步：${input.name} → ${name}（原名由系统生成）`);
      return syncPrimaryTarget({ ...input, name }, merged);
    } catch (error) {
      // 不再静默丢弃：把原因写进日志
      trace?.push(`解析失败：${errorMessage(error)}`);
      return input;
    }
  }

  /** 建任务；如果已存在完全相同的任务则不重复创建（返回 existing） */
  private createTask(input: TaskInput): { task: Task; created: boolean } {
    const settings = this.store.getSettings();
    const now = Date.now();
    const normalized = normalizeTaskInput(input);
    // 空目标无法执行，创建时直接拒绝。
    if (!normalized.target.id && !normalized.target.username) {
      throw new Error("任务目标不能为空（填 @username / 数字 id，或先用「解析」确认）");
    }

    const duplicate = this.store.findDuplicateTask(normalized);
    if (duplicate) {
      this.store.addLog({
        taskId: duplicate.id,
        taskName: duplicate.name,
        at: now,
        ok: true,
        level: "warn",
        message: `跳过重复任务：#${duplicate.id} 已存在相同的目标/调度/动作`,
        source: "system",
        detail: "同一条触发配置发多次、或反复点保存，都会产生重复任务；这里直接复用已有的。",
      });
      return { task: duplicate, created: false };
    }

    const nextRunAt = normalized.enabled ? computeNextRun(normalized.schedule, now, settings.timezone) : null;
    this.store.recordEvent(`task_created:${normalized.source ?? "ui"}`);
    return { task: this.store.createTask(normalized, now, nextRunAt), created: true };
  }

  private updateTask(id: number, patch: Partial<TaskInput>): Task | null {
    const settings = this.store.getSettings();
    const current = this.store.getTask(id);
    if (!current) return null;
    const merged = { ...current, ...patch } as Task;
    const normalized = normalizeTaskInput(merged);
    if (!normalized.target.id && !normalized.target.username) {
      throw new Error("任务目标不能为空（填 @username / 数字 id，或先用「解析」确认）");
    }
    // 按句柄/话题从现有目标补齐 accessHash 等元信息。
    const known = [current.target, ...(current.targets ?? [])];
    const target = preserveTargetMeta(normalized.target, known);
    const targets = normalized.targets?.map((item) => preserveTargetMeta(item, known));
    const scheduleChanged =
      JSON.stringify(current.schedule) !== JSON.stringify(normalized.schedule) || current.enabled !== normalized.enabled;
    const nextRunAt = normalized.enabled
      ? scheduleChanged || !current.nextRunAt
        ? computeNextRun(normalized.schedule, Date.now(), settings.timezone)
        : current.nextRunAt
      : null;
    return this.store.updateTask(id, { ...normalized, target, targets, nextRunAt }, Date.now());
  }

  // ---------------------------------------------------------------- 实时进度

  private liveKey(taskId: number): string {
    return `live:${taskId}`;
  }

  /** 实时状态只用于展示，写入失败不能影响任务执行 */
  private persistLive(taskId: number, run: LiveRun): void {
    try {
      this.store.setJson(this.liveKey(taskId), run);
    } catch {
      /* ignore */
    }
  }

  /** 实时执行日志同样可能带历史目标文本：对外输出前统一擦除 */
  private redactLiveRun(run: LiveRun): LiveRun {
    return {
      ...run,
      message: run.message === null ? null : scrubSensitiveText(run.message),
      events: run.events.map((event) => ({
        ...event,
        message: scrubSensitiveText(event.message) ?? "",
      })),
    };
  }

  /** 当前任务的实时进度；结束超过保留期或实例被回收的执行会被清理 */
  private liveOf(taskId: number): LiveRun | null {
    const inMemory = this.liveRuns.get(taskId);
    let run = inMemory ?? this.store.getJson<LiveRun | null>(this.liveKey(taskId), null);
    if (!run) return null;
    // 内存里没有但存储里还是 running：上一个实例已经回收，这次执行不会再有后续事件
    if (run.running && !inMemory) {
      const at = Date.now();
      const stale: LiveEvent = { at, level: "error", message: "执行中断（实例被回收）" };
      run = {
        ...run,
        running: false,
        finishedAt: at,
        ok: false,
        message: stale.message,
        events: [...run.events, stale].slice(-LIVE_MAX_EVENTS),
      };
      this.liveRuns.set(taskId, run);
      this.persistLive(taskId, run);
    }
    if (!run.running && run.finishedAt && Date.now() - run.finishedAt > LIVE_KEEP_MS) {
      this.liveRuns.delete(taskId);
      this.store.deleteKv(this.liveKey(taskId));
      return null;
    }
    return run;
  }

  private startLive(task: Task): void {
    const now = Date.now();
    const run: LiveRun = {
      taskId: task.id,
      taskName: task.name,
      startedAt: now,
      finishedAt: null,
      running: true,
      ok: null,
      message: null,
      events: [{ at: now, level: "info", message: "开始执行" }],
    };
    this.liveRuns.set(task.id, run);
    this.persistLive(task.id, run);
  }

  private appendLive(taskId: number, level: LiveEvent["level"], message: string): void {
    if (!this.store.getTask(taskId)) {
      this.dropLive(taskId);
      return;
    }
    const run = this.liveRuns.get(taskId) ?? this.store.getJson<LiveRun | null>(this.liveKey(taskId), null);
    if (!run || !run.running) return;
    run.events.push({ at: Date.now(), level, message });
    if (run.events.length > LIVE_MAX_EVENTS) run.events.splice(0, run.events.length - LIVE_MAX_EVENTS);
    this.liveRuns.set(taskId, run);
    this.persistLive(taskId, run);
  }

  private dropLive(taskId: number): void {
    this.liveRuns.delete(taskId);
    this.store.deleteKv(this.liveKey(taskId));
  }

  private finishLive(taskId: number, ok: boolean, message: string): void {
    const run = this.liveRuns.get(taskId) ?? this.store.getJson<LiveRun | null>(this.liveKey(taskId), null);
    if (!run) return;
    const now = Date.now();
    run.running = false;
    run.finishedAt = now;
    run.ok = ok;
    run.message = message;
    run.events.push({ at: now, level: ok ? "info" : "error", message: ok ? "执行完成" : "执行失败" });
    if (run.events.length > LIVE_MAX_EVENTS) run.events.splice(0, run.events.length - LIVE_MAX_EVENTS);
    this.liveRuns.set(taskId, run);
    this.persistLive(taskId, run);
  }

  /**
   * @param options.manual 手动触发（界面按钮 / Telegram 命令）。
   *   手动跑一次不应该打乱定时：只有「已经到期」或「本来就没排期」的任务才重算 nextRunAt，
   *   也不会把 once 任务提前消费掉。
   */
  private async runTasks(
    tasks: Task[],
    client?: TelegramClient,
    options: { manual?: boolean; retry?: boolean } = {},
  ): Promise<LogEntry[]> {
    const runner = async (tg: TelegramClient): Promise<LogEntry[]> => {
      const results: LogEntry[] = [];
      for (const task of tasks) {
        results.push(await this.runSingleTask(tg, task, options));
      }
      return results;
    };
    if (client) return runner(client);
    try {
      return await this.withClient(runner);
    } catch (error) {
      // 连接 / 凭证级失败：也落日志，让界面看得到，而不是只回一个 500
      const message = errorMessage(error);
      const stillExists = tasks.filter((task) => this.store.getTask(task.id) !== null);
      // 这时还没进到 runSingleTask，通知得在这里发，否则「手动执行失败」永远不通知
      if (stillExists.length) await this.notifyConnectionProblem(null, message);
      return tasks.map((task) => {
        const source: LogSource = options.manual ? "manual" : "auto";
        if (!this.store.getTask(task.id)) {
          this.dropLive(task.id);
          return {
            id: 0,
            taskId: task.id,
            taskName: task.name,
            at: Date.now(),
            ok: true,
            level: "info",
            message: "任务已删除，跳过执行",
            detail: null,
            source,
          };
        }
        // 连接级失败没有进入 runSingleTask，这里补一条实时状态，前端能看到失败原因
        this.startLive(task);
        this.appendLive(task.id, "error", message);
        this.finishLive(task.id, false, message);
        return this.store.addLog({
          taskId: task.id,
          taskName: task.name,
          at: Date.now(),
          ok: false,
          level: "error",
          message,
          detail: null,
          source,
        });
      });
    }
  }

  /**
   * 单次 run-all 最多跑几个任务（前端会分批调用）。
   *
   * 续跑游标是「已执行到的任务 id」（按 id 升序的稳定 keyset）：任务被删不会让后面跳项，
   * 新增任务 id 更大排在最后，不会重跑已执行过的任务。
   */
  private async runAllTasksBatch(
    afterId: number,
    limit: number,
    group = "",
  ): Promise<{
    ok: boolean;
    logs: LogEntry[];
    processed: number;
    remaining: number;
    nextCursor: number;
    /** 兼容旧字段：现在等于 nextCursor（任务 id 游标，不再是数组下标） */
    nextOffset: number;
  }> {
    const inGroup = (task: Task) => {
      if (!group) return true;
      const name = (task.group ?? "").trim();
      return group === "__ungrouped" ? !name : name === group;
    };
    const tasks = this.store
      .listTasks()
      .filter((task) => task.enabled && inGroup(task) && task.id > afterId)
      .sort((a, b) => a.id - b.id);
    const startedAt = Date.now();
    // 单批按时间封顶，剩余任务交给下一轮；每轮至少执行一个任务。
    const batch: Task[] = [];
    for (const task of tasks.slice(0, limit)) {
      if (batch.length > 0 && Date.now() - startedAt > RUN_ALL_BATCH_BUDGET_MS) break;
      batch.push(task);
    }
    const logs = batch.length ? await this.runTasks(batch, undefined, { manual: true }) : [];
    const nextCursor = batch.length ? batch[batch.length - 1].id : afterId;
    return {
      ok: logs.every((log) => log.ok),
      logs,
      processed: logs.length,
      remaining: Math.max(0, tasks.length - batch.length),
      nextCursor,
      nextOffset: nextCursor,
    };
  }

  /**
   * 解析任务目标（每次运行只解析一次）。
   *
   * - 解析本身有兜底：@username → access_hash → getDialogs 预热后重试（见 executor.resolveEntity）
   * - 解析成功后顺手把 username / accessHash 回填进任务，下次就不必再靠 getDialogs
   */
  /**
   * 执行时解析目标。
   *
   * **只补"解析必需"的信息，不改任务名**：改名只发生在建任务那一刻（见 enrichTarget），
   * 否则用户手动起的名字会被"执行时的补全"覆盖掉（v0.18.0 之前的坑）。
   *
   * 什么情况下才写回：
   *   - 目标既没有 username 也没有 access_hash → 下次解析还得靠 getDialogs 预热，补一次省事
   *   - 缺 peerKind（界面上要标类型）→ 补上
   * 其余情况（已经有 username / access_hash）不再动数据库，执行只是读。
   */
  private async ensureTarget(
    client: TelegramClient,
    task: Task,
    index = 0,
  ): Promise<{ entity: Awaited<ReturnType<typeof resolveEntity>>; task: Task; target: Target }> {
    const targets = task.targets && task.targets.length > 1 ? task.targets : null;
    const current: Target = (targets ? targets[index] : undefined) ?? task.target;
    const entity = await resolveEntity(client, current);
    const resolvedKind = classifyPeer(entity);

    // 已经有 username / access_hash、类型也标过了 → 纯粹读，不写库
    if ((current.username || current.accessHash) && current.peerKind) {
      return { entity, task, target: current };
    }

    const peerId = await client.getPeerId(entity as never).catch(() => null);
    const anyEntity = entity as unknown as {
      username?: string;
      accessHash?: unknown;
      title?: string;
      firstName?: string;
      lastName?: string;
    };
    const displayName =
      anyEntity.title || [anyEntity.firstName, anyEntity.lastName].filter(Boolean).join(" ").trim() || undefined;
    const patch: Target = {
      ...current,
      peerKind: resolvedKind,
      id: peerId ? String(peerId) : current.id,
      username: current.username ?? anyEntity.username,
      title: current.title ?? displayName,
      ...(current.accessHash
        ? { accessHash: current.accessHash }
        : anyEntity.accessHash !== undefined && anyEntity.accessHash !== null
          ? { accessHash: String(anyEntity.accessHash) }
          : {}),
    };

    if (JSON.stringify(patch) === JSON.stringify(current)) {
      return { entity, task, target: current };
    }

    // 只写目标信息，绝不改名（要不要改名只由建任务时的 nameAuto 决定）
    const updated = this.store.updateTask(task.id, applyTargetPatch(task, index, patch), Date.now());
    if (!updated) {
      // 任务在解析目标期间被删除：不再写孤儿日志
      return { entity, task, target: patch };
    }
    this.store.addLog({
      taskId: task.id,
      taskName: task.name,
      at: Date.now(),
      ok: true,
      level: "info",
      message: `补齐目标信息：${patch.title || (patch.username ? `@${patch.username}` : patch.id)}`,
      detail: "只是记下用户名 / access_hash / 类型，方便下次直接解析；任务名不会被改动。",
      source: "system",
    });
    return { entity, task: updated, target: patch };
  }

  private async runSingleTask(
    client: TelegramClient,
    task: Task,
    options: { manual?: boolean; retry?: boolean } = {},
  ): Promise<LogEntry> {
    const settings = this.store.getSettings();
    const sentKey = `task:${task.id}:sent`;
    const triggerSource: LogSource = options.manual ? "manual" : "auto";
    const skippedDeletedLog = (message = "任务已删除，跳过执行"): LogEntry => ({
      id: 0,
      taskId: task.id,
      taskName: task.name,
      at: Date.now(),
      ok: true,
      level: "info",
      message,
      detail: null,
      source: triggerSource,
    });
    // 任务可能在等待执行期间被删除：跳过执行，不写日志（避免留下孤儿记录、run-all 不计失败）
    if (!this.store.getTask(task.id)) {
      this.dropLive(task.id);
      return skippedDeletedLog();
    }
    this.startLive(task);
    const hooks: ExecHooks = { log: (level, message) => this.appendLive(task.id, level, message) };
    const startedAt = Date.now();
    /** 跑之前的连续失败次数：判断这次是不是「恢复」 */
    const streakBefore = this.store.failStreakOf(task.id);
    /** 失败时第一个失败目标的机器人回复原文（失败通知里附上） */
    let failedReply: string | null = null;
    let log: LogEntry;
    try {
      const settings = this.store.getSettings();
      const targets = task.targets && task.targets.length > 1 ? task.targets : [task.target];
      const outcomes: Array<{ target: Target; outcome: Awaited<ReturnType<typeof executeTask>> }> = [];

      for (const [index, target] of targets.entries()) {
        const prepared = await this.ensureTarget(client, task, index);
        const effective = prepared.target;
        // sent 记录按「目标身份 + 生效话题」隔离；仅生效话题为空时迁移旧版无后缀 key，带话题的新 key 不消费旧桶
        const effectiveThreadId = effective.threadId ?? task.threadId;
        const targetKey = targetIdentityKey(effective, task.threadId) || targetIdentityKey(target, task.threadId);
        const legacyKey = (effective.username || effective.id || target.username || target.id || "").toLowerCase();
        const legacyUsed = shouldMigrateLegacySentKey({
          hasNewKey: this.store.getKv(`${sentKey}:${targetKey}`) !== null,
          effectiveThreadId,
          targetKey,
          legacyKey,
        });
        const previousForTarget = this.store.getJson<number[]>(
          `${sentKey}:${legacyUsed ? legacyKey : targetKey}`,
          [],
        );
        this.appendLive(
          task.id,
          "info",
          `目标 ${effective.username ? `@${effective.username}` : effective.title || effective.id}`,
        );
        const outcome = await executeTask(
          client,
          {
            ...prepared.task,
            target: effective,
            cleanupPrevious: shouldCleanupPrevious(settings.cleanupPrevious, prepared.task.cleanupPrevious),
          },
          {
            previousSent: previousForTarget,
            hooks,
            entity: prepared.entity,
            pollIntervalMs: (settings.stepPollSeconds ?? 3) * 1000,
            stepWaitMs: (settings.stepWaitSeconds ?? 30) * 1000,
            // 执行中被删除：每个会产生副作用的步骤前复查，已删则停止后续动作
            isCancelled: () => this.store.getTask(task.id) === null,
          },
        );
        // 每个目标完成就登记，后续目标失败也不能漏掉已经发到控制会话的消息。
        if (outcome.sent.length && this.matchesControlChat(effective)) {
          this.recordOwnMessages(this.controlRef(), outcome.sent);
        }
        if (outcome.cancelled || !this.store.getTask(task.id)) {
          this.dropLive(task.id);
          return skippedDeletedLog("任务已删除，停止执行");
        }
        this.store.setJson(`${sentKey}:${targetKey}`, outcome.sent);
        if (legacyUsed) this.store.deleteKv(`${sentKey}:${legacyKey}`);
        if (task.deleteAfterSeconds > 0 && outcome.sent.length) {
          this.store.addDeletion(
            outcome.chatId ?? effective.id,
            outcome.sent,
            Date.now() + task.deleteAfterSeconds * 1000,
          );
        }
        outcomes.push({ target: effective, outcome });

        // 多目标时每个目标单独记一条日志，便于看出是哪个群失败
        if (targets.length > 1) {
          const label = effective.username ? `@${effective.username}` : effective.title || effective.id;
          this.store.addLog({
            taskId: task.id,
            taskName: `${task.name} → ${label}`,
            at: Date.now(),
            ok: outcome.ok,
            level: outcome.ok ? "info" : "warn",
            message: outcome.message,
            detail: outcome.detail || null,
            source: triggerSource,
            durationMs: Date.now() - startedAt,
          });
        }
      }

      const passed = outcomes.filter((item) => item.outcome.ok).length;
      const firstOk = outcomes.find((item) => item.outcome.ok);
      // 多目标全部成功才算任务成功。
      const ok = passed === targets.length;
      if (!ok) {
        failedReply = outcomes.find((item) => !item.outcome.ok)?.outcome.replyFullText ?? null;
      }
      const outcome = {
        ok,
        message: ok
          ? targets.length > 1
            ? `${passed}/${targets.length} 个目标成功` + (firstOk ? `（例：${firstOk.outcome.message}）` : "")
            : outcomes[0].outcome.message
          : targets.length > 1
            ? `${passed}/${targets.length} 个目标成功（有目标失败）` + (firstOk ? `（例：${firstOk.outcome.message}）` : "")
            : outcomes[0].outcome.message,
        detail: outcomes
          .map((item) => `▶ ${item.target.username || item.target.id}\n${item.outcome.detail}`)
          .join("\n\n"),
        sent: outcomes.flatMap((item) => item.outcome.sent),
        chatId: outcomes[0].outcome.chatId,
        // 单目标时直接用那次的结果；多目标时拼成列表
        replyText:
          targets.length > 1
            ? outcomes
                .filter((item) => item.outcome.replyText)
                .map((item) => `${item.target.username || item.target.id}：${item.outcome.replyText}`)
                .join("；") || null
            : outcomes[0].outcome.replyText,
        peerKind: outcomes[0].outcome.peerKind,
      };

      this.store.setJson(sentKey, outcome.sent);
      // 回复已经作为「收到机器人回复 #id：…」记在 detail 里了，这里不要再追加一遍
      this.store.recordRun(
        task.id,
        outcome.ok ? "ok" : "fail",
        outcome.message,
        outcome.detail || null,
        Date.now(),
        options.manual ? "manual" : "auto",
      );
      log = this.store.addLog({
        taskId: task.id,
        taskName: task.name,
        at: Date.now(),
        ok: outcome.ok,
        level: outcome.ok ? "info" : "warn",
        message: outcome.message,
        detail: outcome.detail || null,
        source: triggerSource,
        durationMs: Date.now() - startedAt,
      });
    } catch (error) {
      if (!this.store.getTask(task.id)) {
        this.dropLive(task.id);
        return skippedDeletedLog("任务已删除，停止执行");
      }
      const message = errorMessage(error);
      this.store.recordRun(task.id, "fail", message, null, Date.now(), options.manual ? "manual" : "auto");
      log = this.store.addLog({
        taskId: task.id,
        taskName: task.name,
        at: Date.now(),
        ok: false,
        level: "error",
        message,
        detail: null,
        source: triggerSource,
        durationMs: Date.now() - startedAt,
      });
    }

    if (log) this.finishLive(task.id, log.ok, log.message);

    if (log) this.store.recordEvent(`run_finished:${log.ok ? "ok" : "fail"}`);

    // 连续失败到阈值 → 自动暂停（避免天天失败还一直跑）
    const streak = this.store.failStreakOf(task.id);
    if (log && !log.ok && shouldAutoPause(streak)) {
      this.store.updateTask(task.id, { enabled: false, nextRunAt: null }, Date.now());
      this.store.addLog({
        taskId: task.id,
        taskName: task.name,
        at: Date.now(),
        ok: false,
        level: "error",
        message: `已自动暂停：连续失败 ${streak} 次`,
        detail: "排查后到任务详情里重新启用；可在设置里关掉失败提醒。",
        source: "system",
      });
      await this.notifyEvent(client, "auto_paused", {
        title: `⏸ 任务「${task.name}」已自动暂停`,
        text: `连续失败 ${streak} 次，已停用该任务。\n原因：${(log.message || "执行失败").slice(0, 200)}`,
        task,
      });
    } else if (log && !log.ok) {
      const reason = log.message || "执行失败";
      const type = this.classifyRunFailure(reason);
      // 连接/会话类错误不按「任务失败」发，避免每个任务各发一条
      if (type === "connection_error" || type === "session_expired") {
        await this.notifyConnectionProblem(client, reason);
      } else {
        // 链式重试的失败绕过 1 小时节流：第一轮失败已占用节流窗口，
        // 不强发的话用户收不到「重试也没救回来」的信号
        await this.notifyEvent(
          client,
          "run_failed",
          {
            title: options.retry
              ? `⚠️ 任务「${task.name}」自动重试后仍失败`
              : `⚠️ 任务「${task.name}」执行失败`,
            text: failureNoticeText(reason, failedReply),
            task,
          },
          options.retry ? { force: true } : {},
        );
      }
    } else if (log && log.ok) {
      if (streakBefore >= 1) {
        await this.notifyEvent(client, "run_recovered", {
          title: `✅ 任务「${task.name}」恢复正常`,
          text: `之前连续失败 ${streakBefore} 次，这次执行成功。`,
          task,
        });
      }
      await this.notifyEvent(client, "run_success", {
        title: `✅ 任务「${task.name}」执行成功`,
        text: log.message || "执行完成",
        task,
      });
    }

    // 计算下一次执行：手动跑一次不打乱定时
    const wasDue = task.nextRunAt !== null && task.nextRunAt <= Date.now();
    const shouldReschedule = !options.manual || wasDue;
    const fresh = this.store.getTask(task.id);
    if (fresh && shouldReschedule) {
      if (fresh.schedule.kind === "once") {
        this.store.updateTask(fresh.id, { enabled: false, nextRunAt: null }, Date.now());
      } else if (fresh.enabled) {
        this.store.setTaskNextRun(
          fresh.id,
          computeNextRun(fresh.schedule, Date.now(), settings.timezone, { afterExecution: true }),
        );
      }
    }
    return log;
  }

  /**
   * 失败提醒：默认给自己发一条 Telegram 私聊（同一任务 1 小时最多一次），
   * 另外可选 POST 到自定义 Webhook。
   */
  /**
   * 事件通知的统一入口。
   *
   * - 事件类型由设置里的 notifyEvents 多选决定
   * - 两个通道：Telegram 私聊（notifyOnFailure）与 Webhook（配了地址才发）
   * - 带 throttled 的事件按「事件 + 任务」1 小时节流，避免刷屏
   */
  private async notifyEvent(
    client: TelegramClient | null,
    type: NotifyEventId,
    payload: { title: string; text: string; task?: Task | null },
    options: { force?: boolean } = {},
  ): Promise<void> {
    const settings = this.store.getSettings();
    const selected = settings.notifyEvents ?? [];
    if (!selected.includes(type)) return;

    const throttleKey = `notify:${type}:${payload.task?.id ?? "global"}:at`;
    // force 跳过窗口检查：同任务的下次失败从这条通知重新起算
    if (isThrottledEvent(type) && !options.force) {
      const last = Number(this.store.getKv(throttleKey) ?? 0);
      if (Date.now() - last < throttleWindowMs(type)) return;
    }

    const text = `${payload.title}\n${payload.text}\n时间：${formatInTimezone(Date.now(), settings.timezone)}`;

    let delivered = false;
    if (settings.notifyOnFailure !== false && client) {
      try {
        await this.sendControlMessage(client, "me", text);
        delivered = true;
      } catch {
        /* 自己给自己发也可能失败（被限流等），不影响主流程 */
      }
    }

    const webhook = await this.sendWebhook(settings, {
      taskId: payload.task?.id ?? null,
      taskName: payload.task?.name ?? null,
      title: payload.title,
      text: payload.text,
      ok: !isFailureEvent(type),
    });
    if (webhook.ok) delivered = true;

    // 节流戳只在至少一个通道送达后提交：都没发出去时不占窗口，下一次事件还能重试
    if (delivered) this.store.setKv(throttleKey, String(Date.now()));
  }

  /** 连不上 / 会话过期：这两类要区分开，处理方式不一样 */
  private classifyRunFailure(reason: string): NotifyEventId {
    return /AUTH_KEY|SESSION_(REVOKED|EXPIRED)|USER_DEACTIVATED|AUTH_KEY_UNREGISTERED/i.test(reason)
      ? "session_expired"
      : "connection_error";
  }

  /** 整批跑不动时的提醒（独立于按任务的节流，见 notifyEvent 的 throttled） */
  private async notifyConnectionProblem(client: TelegramClient | null, reason: string): Promise<void> {
    const type = this.classifyRunFailure(reason);
    await this.notifyEvent(client, type, {
      title: type === "session_expired" ? "⚠️ Telegram 登录已失效" : "⚠️ 签到台连不上 Telegram",
      text:
        (type === "session_expired"
          ? "会话被注销或过期，所有任务都不会执行。请到「账号」页重新登录。"
          : "所有到期任务都没能执行，通常是网络/机房问题，稍后会自动重试。") + `\n原因：${reason.slice(0, 200)}`,
    });
  }

  /**
   * 推送一条 Webhook 消息。
   *
   * 渠道由设置里手动选择（钉钉 / 企业微信 / 飞书 / 通用 JSON）；
   * 这些平台**出错也返回 HTTP 200**，所以必须解析 body 里的 errcode/code，
   * 失败要落日志，否则「消息没到」会被当成推送成功。
   */
  private async sendWebhook(
    settings: Settings,
    message: {
      taskId?: number | null;
      taskName?: string | null;
      title: string;
      text: string;
      /** 是不是「出问题」的通知（通用 Webhook 的 ok 字段） */
      ok?: boolean;
      card?: import("./notify/digest").DigestCard;
    },
  ): Promise<{ ok: boolean; kind: WebhookKind; error?: string }> {
    const webhook = (settings.notifyWebhook ?? "").trim();
    const kindHint = settings.notifyWebhookKind ?? "generic";
    if (!webhook) {
      return { ok: false, kind: kindHint, error: "还没有填 Webhook 地址" };
    }
    if (!/^https?:\/\//i.test(webhook)) {
      // 最常见的两种：只填了 token（旧版本没有 token 框）、漏了 https://
      return {
        ok: false,
        kind: kindHint,
        error: `地址不完整：「${webhook.slice(0, 20)}${webhook.length > 20 ? "…" : ""}」——钉钉/企微/飞书请填机器人 Token，自定义渠道请填 http(s):// 开头的完整地址`,
      };
    }

    // 老配置没有渠道字段时按域名兜底猜一次
    const kind = kindHint ?? detectWebhookKind(webhook);
    const now = Date.now();
    try {
      const payload = await buildWebhookPayload(
        webhook,
        settings.notifyWebhookSecret ?? "",
        {
          ...message,
          text: `${message.text}\n时间：${formatInTimezone(now, settings.timezone)}`,
          at: now,
        },
        { kind, now },
      );
      const response = await fetch(payload.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: payload.body,
        signal: AbortSignal.timeout(8000),
      });
      const body = await response.text().catch(() => "");
      const result = parseWebhookResult(payload.kind, response.status, body);
      if (!result.ok) {
        this.store.addLog({
          taskId: message.taskId ?? null,
          taskName: message.taskName ?? null,
          at: now,
          ok: false,
          level: "warn",
          message: `Webhook 推送失败（${payload.kind}）：${result.error}`,
          detail: "检查地址、加签密钥是否正确；钉钉的加签密钥只存服务端，留空保存表示不修改。",
          source: "system",
        });
      }
      return { ok: result.ok, kind: payload.kind, error: result.error };
    } catch (error) {
      this.store.addLog({
        taskId: message.taskId ?? null,
        taskName: message.taskName ?? null,
        at: now,
        ok: false,
        level: "warn",
        message: `Webhook 推送失败（${kind}）：${errorMessage(error)}`,
        detail: null,
        source: "system",
      });
      return { ok: false, kind, error: errorMessage(error) };
    }
  }

  private async processDeletions(
    client: TelegramClient,
    deletions: Array<{ id: number; chat: string; msgIds: number[]; attempts?: number }>,
  ): Promise<void> {
    for (const deletion of deletions) {
      try {
        const entity = await resolveEntity(client, deletion.chat);
        await client.deleteMessages(entity as never, deletion.msgIds, { revoke: true });
        this.store.deleteDeletion(deletion.id);
      } catch (error) {
        this.noteDeletionFailure(deletion, errorMessage(error));
      }
    }
  }

  /** 删除失败（包括拿不到 Telegram client）：保留记录、累计次数并顺延 1 小时。 */
  private noteDeletionFailure(
    deletion: { id: number; chat: string; msgIds: number[] },
    reason: string,
  ): void {
    const attempts = this.store.postponeDeletion(deletion.id, Date.now() + DELETE_RETRY_MS);
    if (attempts <= 0) return;
    const detail = `聊天 ${deletion.chat} · 消息 ${deletion.msgIds.join(", ")}`;
    if (attempts >= MAX_DELETE_ATTEMPTS) {
      this.store.deleteDeletion(deletion.id);
      this.store.addLog({
        taskId: null,
        taskName: null,
        at: Date.now(),
        ok: false,
        level: "error",
        message: `延迟删除放弃（已失败 ${attempts} 次）：${reason}`,
        detail,
        source: "system",
      });
      return;
    }
    this.store.addLog({
      taskId: null,
      taskName: null,
      at: Date.now(),
      ok: false,
      level: "warn",
      message: `延迟删除失败（第 ${attempts} 次，1 小时后重试）：${reason}`,
      detail,
      source: "system",
    });
  }

  // ---------------------------------------------------------------- 状态

  /** 下一次触发器轮询时间（没登录 / 关了触发消息就是 null） */
  private nextPollAt(): number | null {
    const settings = this.store.getSettings();
    if (!settings.triggerEnabled || !this.store.getKv(KV_SESSION)) return null;
    const lastPoll = Number(this.store.getKv("trigger:lastPoll") ?? 0);
    return lastPoll ? lastPoll + this.pollIntervalMs() : Date.now();
  }

  /**
   * 近 7 天执行趋势。前端每 30 秒拉一次 state，没必要每次都扫一遍事件表 —— 缓存 60 秒。
   */
  private usageTrend(tzHours: number): Array<{ date: string; ok: number; fail: number }> {
    const cached = this.store.getJson<{ at: number; tz: number; data: Array<{ date: string; ok: number; fail: number }> } | null>(
      "cache:usageTrend",
      null,
    );
    const now = Date.now();
    if (cached && cached.tz === tzHours && now - cached.at < 60_000) return cached.data;

    const data = bucketDaily(
      this.store
        .listEventSamples("run_finished:", now - 8 * 86400 * 1000)
        .map((row) => ({ ok: row.name === "run_finished:ok", at: row.at })),
      { now, tzHours, days: 7 },
    );
    this.store.setJson("cache:usageTrend", { at: now, tz: tzHours, data });
    return data;
  }

  private buildState(): AgentState {
    let settings = this.store.getSettings();
    const tasks = this.store.listTasks();
    const me = this.store.getJson<AccountInfo["me"]>(KV_ME, null);
    const creds = this.credentials();
    const pending = this.store.getJson<PendingLogin | null>(KV_PENDING, null);

    // 老部署补一次：管理员 ID 默认 = 当前登录账号
    if (me?.id) {
      this.applyDefaultAdminId(me.id);
      settings = this.store.getSettings();
    }

    const lastRunAt = tasks.reduce<number | null>((acc, task) => {
      if (!task.lastRunAt) return acc;
      return acc === null ? task.lastRunAt : Math.max(acc, task.lastRunAt);
    }, null);

    return {
      account: {
        configured: !!creds.apiId && !!creds.apiHash,
        apiId: creds.apiId ? Number(creds.apiId) : null,
        phone: pending?.phone ?? this.store.getKv(KV_PHONE),
        signedIn: !!this.session() && !!me,
        me,
        connected: this.connected,
        lastConnectedAt: Number(this.store.getKv("connection:lastOkAt") ?? 0) || null,
        pendingLogin: pending ? { phone: pending.phone, stage: pending.stage } : null,
        dc: Number(this.store.getKv("account:dc") ?? 0) || null,
        lastError: this.store.getKv(KV_LAST_ERROR),
      },
      // 这里先原样给出，fetch 出口统一走 redactState()（settings 会被脱敏）
      settings,
      tasks,
      logs: this.store.listLogs({ limit: 50 }),
      stats: {
        totalTasks: tasks.length,
        enabledTasks: tasks.filter((task) => task.enabled).length,
        nextRunAt: this.store.earliestNextRun(),
        lastRunAt,
      },
      now: Date.now(),
      events: {
        firstLoginAt: this.store.firstEventAt("first_login"),
        tasksCreated: {
          ui: this.store.countEvent("task_created:ui"),
          trigger: this.store.countEvent("task_created:trigger"),
        },
        runs: {
          ok: this.store.countEvent("run_finished:ok"),
          fail: this.store.countEvent("run_finished:fail"),
        },
        failureHandled: this.store.countEvent("failure_handled"),
        trend: this.usageTrend(settings.timezone ?? 8),
      },
      notifyCatalog: NOTIFY_EVENTS.map((item) => ({
        id: item.id,
        label: item.label,
        hint: item.hint,
        throttled: Boolean(item.throttled),
      })),
      runtime: {
        // DO 自己的构建信息：Worker 与 DO 可能短暂不同步（部署后旧 isolate 还在跑），
        // 排查「接口 404 但 /api/version 是新的」时看这里
        build: BUILD,
        storage: this.storageUsage(),
        colo: this.store.getKv("runtime:colo"),
        locationHint: this.env.DO_LOCATION_HINT ?? null,
        nextPollAt: this.nextPollAt(),
        lastPollAt: Number(this.store.getKv("trigger:lastPoll") ?? 0) || null,
        lastTriggerEvent: this.store.getJson<{ at: number; ok: boolean; message: string } | null>(
          "trigger:lastEvent",
          null,
        ),
        pollSeconds: settings.pollSeconds,
      },
    };
  }
}

function sanitizeSettings(patch: Partial<Settings>): Partial<Settings> {
  const clean: Partial<Settings> = {};
  if (patch.timezone !== undefined) {
    const tz = Number(patch.timezone);
    if (Number.isFinite(tz) && tz >= -12 && tz <= 14) clean.timezone = tz;
  }
  if (patch.pollSeconds !== undefined) {
    const poll = Number(patch.pollSeconds);
    if (Number.isFinite(poll)) clean.pollSeconds = Math.max(15, Math.min(3600, Math.round(poll)));
  }
  if (patch.triggerEnabled !== undefined) clean.triggerEnabled = !!patch.triggerEnabled;
  if (patch.controlChat !== undefined) clean.controlChat = String(patch.controlChat).trim() || "self";
  if (patch.adminUserId !== undefined) clean.adminUserId = String(patch.adminUserId).trim();
  if (patch.defaultTarget !== undefined) clean.defaultTarget = String(patch.defaultTarget).trim();
  if (patch.stepPollSeconds !== undefined) {
    const value = Number(patch.stepPollSeconds);
    if (Number.isFinite(value)) clean.stepPollSeconds = Math.max(1, Math.min(30, value));
  }
  if (patch.turnstileSiteKey !== undefined) {
    clean.turnstileSiteKey = String(patch.turnstileSiteKey).trim().slice(0, 200);
  }
  if (patch.turnstileSecretKey !== undefined) {
    const secret = String(patch.turnstileSecretKey).trim().slice(0, 200);
    // 空字符串表示"保持不变"，要清除请用 clearTurnstileSecret
    if (secret) clean.turnstileSecretKey = secret;
  }
  if (patch.stepWaitSeconds !== undefined) {
    const value = Number(patch.stepWaitSeconds);
    if (Number.isFinite(value)) clean.stepWaitSeconds = Math.max(5, Math.min(300, value));
  }
  if (patch.cleanupPrevious !== undefined) clean.cleanupPrevious = !!patch.cleanupPrevious;
  if (patch.notifyOnFailure !== undefined) clean.notifyOnFailure = !!patch.notifyOnFailure;
  if (patch.notifyEvents !== undefined) clean.notifyEvents = normalizeNotifyEvents(patch.notifyEvents);
  if (patch.digestHour !== undefined) {
    const hour = Number(patch.digestHour);
    if (Number.isFinite(hour)) clean.digestHour = Math.max(0, Math.min(23, Math.round(hour)));
  }
  if (patch.weeklyHour !== undefined) {
    const hour = Number(patch.weeklyHour);
    if (Number.isFinite(hour)) clean.weeklyHour = Math.max(0, Math.min(23, Math.round(hour)));
  }
  if (patch.digestWeekday !== undefined) {
    const day = Number(patch.digestWeekday);
    if (Number.isFinite(day)) clean.digestWeekday = Math.max(0, Math.min(6, Math.round(day)));
  }
  if (patch.successRateThreshold !== undefined) {
    const value = Number(patch.successRateThreshold);
    if (Number.isFinite(value)) clean.successRateThreshold = Math.max(0, Math.min(99, Math.round(value)));
  }
  if (patch.storageWarnPercent !== undefined) {
    const percent = Number(patch.storageWarnPercent);
    if (Number.isFinite(percent)) clean.storageWarnPercent = Math.max(0, Math.min(99, Math.round(percent)));
  }
  if (patch.notifyWebhook !== undefined) {
    clean.notifyWebhook = String(patch.notifyWebhook).trim().slice(0, 300);
  }
  if (patch.notifyWebhookKind !== undefined) {
    const kinds = ["generic", "dingtalk", "wecom", "feishu"];
    if (kinds.includes(String(patch.notifyWebhookKind))) {
      clean.notifyWebhookKind = patch.notifyWebhookKind;
    }
  }
  if (patch.notifyWebhookSecret !== undefined) {
    const secret = String(patch.notifyWebhookSecret).trim().slice(0, 200);
    // 空字符串表示"保持不变"，要清除请用 clearNotifyWebhookSecret
    if (secret) clean.notifyWebhookSecret = secret;
  }
  if (patch.triggerPrefix !== undefined) {
    clean.triggerPrefix = String(patch.triggerPrefix).trim().slice(0, 20);
  }
  if (patch.templates !== undefined) {
    const list = Array.isArray(patch.templates) ? patch.templates.slice(0, 20) : [];
    clean.templates = list
      .map((item, index) => ({
        id: String(item?.id || `t${Date.now()}${index}`).slice(0, 40),
        name: String(item?.name || "未命名模板").trim().slice(0, 20),
        command: String(item?.command || "").trim().slice(0, 500),
      }))
      .filter((item) => item.command);
  }
  return clean;
}


/** 对外输出设置时，把敏感字段换成布尔标记 */

function welcomeText(prefix: string): string {
  const p = prefix ? `${prefix} ` : "";
  const rule = prefix ? `每条消息都要以「${prefix}」开头。` : "";
  return `👋 签到台已就绪

${rule}把要签到的机器人转发到收藏夹，再发一条指令就能建任务，例如：
${p}9.30 签到
${p}9.30 签到 btn:立即签到 #kw:签到成功
${p}8.30-9.30 rand:早上好|午安

看任务：${p}列表　　看写法：${p}帮助`;
}

function helpText(prefix: string): string {
  const head = prefix ? `每条指令都要以「${prefix}」开头，例如：${prefix} 9.30 签到\n\n` : "";
  return head + HELP_BODY;
}

const HELP_BODY = `写法：[时间] + [要做的事]

时间（放在哪都行）
 · 9.30 / 09:30 / 0930 / 9点半
 · 窗口：8.30-10.30（这段时间里随机挑一次）
 · 间隔：每30分 / 每2小时
 · 只跑一次：在时间后面加 once

要做的事（按顺序执行）
 · 直接写文字 → 发这段文字；带空格时用引号括起来
 · btn:按钮文字 → 点这个按钮（也可以 btn:0,1 按行列点，行列从 0 开始）
 · num:1 → 直接发数字（数字菜单类的机器人）
 · wait:5 → 等 5 秒
 · rand:早安|晚上好|午安 → 随机挑一条发

附加设置（写在最后，多个用空格隔开）
 · #kw:签到成功|已签到 → 机器人回复里出现任一个词就算成功
 · #jitter:120 → 执行前随机等 0-120 秒
 · #delay:5 → 每步之间停几秒（默认 3 秒，0 表示不停）
 · #timeout:40 → 等机器人回应的上限（秒）
 · #delete:30 → 发完 30 秒后删掉自己发的消息
 · #thread:12 → 发到话题 12
 · #keep → 保留上一次发的消息（默认会先删掉）
 · #once → 只执行一次
 · #name:名称 → 自定义任务名

发给谁
 · @机器人 / @群组 / t.me 链接 / 到:-100xxx
 · 到:@a|@b → 一次发给多个目标（最多 8 个）
 · @here → 发到当前这个群
 · 不写也行：先把机器人的消息转发到收藏夹，30 分钟内有效

管理任务
 · 列表 · 立即 <编号> · 开启 <编号> · 关闭 <编号> · 删除 <编号> · 帮助

例子
 9.30 签到
 9.30 签到 btn:立即签到 #kw:签到成功
 8.30-9.30 参与 rand:早上好|午安
 每2小时 打卡`;

