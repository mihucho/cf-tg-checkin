/**
 * 重试调度编排（真实 TgAgent DO + 内存 SQLite + Fake Telegram 客户端）。
 *
 * 覆盖：退避调度（不调 recordRun / 不推进 next_run_at / 日志标第几次）、
 * 护栏放行（daily 已跑过仍重试）、成功清零、终态失败、once 中间保持启用、
 * 退避 0 同轮重跑、跨日/每日上限、多目标已有成功不重试、手动执行不读写重试链、branch retry-task。
 */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "./harness.ts";
import { TgAgent } from "../backend/agent.ts";
import { Store } from "../backend/db.ts";
import { normalizeTaskInput } from "../backend/task.ts";
import { localDayKey } from "../backend/flow.ts";
import type { TaskInput } from "../backend/types.ts";

class MemorySqlStorage {
  readonly db = new DatabaseSync(":memory:");

  exec(query: string, ...bindings: unknown[]) {
    const trimmed = query.trim();
    if (/^(SELECT|WITH|PRAGMA)\b/i.test(trimmed) || /\bRETURNING\b/i.test(trimmed)) {
      const stmt = this.db.prepare(query);
      const rows = stmt.all(...(bindings as never[]));
      return { toArray: () => rows };
    }
    const stmt = this.db.prepare(query);
    if (bindings.length) stmt.run(...(bindings as never[]));
    else stmt.run();
    return { toArray: () => [] };
  }

  get databaseSize() {
    return 0;
  }
}

interface HistoryMessage {
  id: number;
  out: boolean;
  message: string;
}

type SendOutcome =
  | { error?: Error; replies?: string[] }
  | undefined;

function keyOf(entity: unknown): string {
  const value = entity as { username?: string; id?: string | number } | string | null;
  if (typeof value === "string") return value.replace(/^@/, "");
  if (value && typeof value === "object") {
    if (value.username) return String(value.username);
    return String(value.id ?? "default");
  }
  return "default";
}

function fakeTelegram(options: {
  onSend?: (target: string, text: string, callIndex: number) => SendOutcome | Promise<SendOutcome>;
} = {}) {
  const histories = new Map<string, HistoryMessage[]>();
  const sends: Array<{ target: string; text: string }> = [];
  let nextId = 150;
  const callCounts = new Map<string, number>();
  const historyOf = (target: string): HistoryMessage[] => {
    let list = histories.get(target);
    if (!list) {
      list = [{ id: 100, out: false, message: "旧消息" }];
      histories.set(target, list);
    }
    return list;
  };
  const client = {
    sends,
    histories,
    async connect() {},
    async disconnect() {},
    session: { save: () => "sess", _entities: new Map() },
    get connected() {
      return true;
    },
    async getEntity(ref: unknown) {
      const username = keyOf(ref);
      return { id: username, username, className: "User", bot: true };
    },
    async getPeerId(entity: unknown) {
      return keyOf(entity);
    },
    async getDialogs() {
      return [];
    },
    async getMessages(entity: unknown, params: { ids?: number[] } = {}) {
      const list = historyOf(keyOf(entity));
      if (Array.isArray(params.ids)) return list.filter((item) => params.ids!.includes(item.id));
      return list.slice().sort((a, b) => a.id - b.id);
    },
    async sendMessage(entity: unknown, params: { message: string }) {
      const target = keyOf(entity);
      const count = (callCounts.get(target) ?? 0) + 1;
      callCounts.set(target, count);
      sends.push({ target, text: params.message });
      const result = (await options.onSend?.(target, params.message, count)) ?? {};
      if (result?.error) throw result.error;
      const id = nextId++;
      historyOf(target).push({ id, out: true, message: params.message });
      for (const reply of result?.replies ?? []) {
        historyOf(target).push({ id: nextId++, out: false, message: reply });
      }
      return { id };
    },
    async deleteMessages() {},
    async getInputEntity() {
      return {};
    },
    async invoke() {
      return {};
    },
  };
  return client;
}

function setup(options: Parameters<typeof fakeTelegram>[0] = {}) {
  const storage = new MemorySqlStorage();
  let alarm: number | null = null;
  const ctx = {
    storage: {
      sql: storage,
      getAlarm: async () => alarm,
      setAlarm: async (at: number) => {
        alarm = at;
      },
      deleteAlarm: async () => {
        alarm = null;
      },
    },
  };
  const agent = new TgAgent(ctx as never, {} as never);
  const store = new Store(storage as never);
  store.setKv("account:creds", JSON.stringify({ apiId: 12345, apiHash: "hash" }));
  store.setKv("account:session", "sess");
  store.saveSettings({
    triggerEnabled: false,
    notifyEvents: [],
    notifyOnFailure: false,
    stepPollSeconds: 0.5,
    stepWaitSeconds: 0.5,
    timezone: 8,
    cleanupPrevious: false,
    pollSeconds: 3600,
  });
  const client = fakeTelegram(options);
  (agent as unknown as { cachedClient: unknown; cachedClientKey: string }).cachedClient = client;
  (agent as unknown as { cachedClient: unknown; cachedClientKey: string }).cachedClientKey = "12345:sess";
  const dispose = () => {
    const holder = agent as unknown as { idleTimer: ReturnType<typeof setTimeout> | null; cachedClient: unknown };
    if (holder.idleTimer) clearTimeout(holder.idleTimer);
    holder.idleTimer = null;
    holder.cachedClient = null;
  };
  return { agent, store, client, getAlarm: () => alarm, dispose };
}

async function post(agent: TgAgent, path: string): Promise<Record<string, unknown>> {
  const response = await agent.fetch(new Request(`http://do${path}`, { method: "POST" }));
  return (await response.json()) as Record<string, unknown>;
}

function baseInput(over: Partial<TaskInput> = {}): TaskInput {
  return normalizeTaskInput({
    name: "重试编排",
    enabled: true,
    target: { kind: "user", id: "bot1", username: "bot1", peerKind: "bot" },
    threadId: null,
    schedule: { kind: "daily", time: "09:30" },
    steps: [{ type: "text", text: "签到" }],
    successKeywords: [],
    timeoutSeconds: 5,
    stepDelaySeconds: 0,
    deleteAfterSeconds: 0,
    cleanupPrevious: false,
    source: "ui",
    ...over,
  } as TaskInput);
}

test("重试编排：失败按退避安排重试（不调 recordRun / 不推进 next_run_at / 日志标第几次），成功清零", async () => {
  let phase: "fail" | "ok" = "fail";
  const env = setup({
    onSend: () => (phase === "fail" ? {} : { replies: ["签到成功"] }),
  });
  try {
    const now = Date.now();
    const originalNextRunAt = now - 1000;
    const task = env.store.createTask(
      baseInput({
        steps: [{ type: "text", text: "签到" }],
        successKeywords: ["签到成功"],
        retryPolicy: { maxAttempts: 3, backoffMinutes: [5, 15, 45], retryOn: ["no-reply", "timeout", "busy"] },
      }),
      now,
      originalNextRunAt,
    );

    await post(env.agent, "/tick");
    const afterFirst = env.store.getTask(task.id)!;
    assert.equal(env.client.sends.length, 1);
    assert.ok(afterFirst.retryAt !== null && afterFirst.retryAt !== undefined, "应写入 retry_at");
    const delay = afterFirst.retryAt - now;
    assert.ok(delay >= 5 * 60_000 - 5_000 && delay <= 5 * 60_000 + 10_000, `退避应约 5 分钟，实际 ${delay}`);
    assert.equal(afterFirst.retryAttempt, 1);
    assert.equal(afterFirst.retryDay, localDayKey(Date.now(), 8));
    assert.equal(afterFirst.retryCountDay, 1);
    assert.equal(afterFirst.nextRunAt, originalNextRunAt, "中间重试不能推进 next_run_at");
    assert.equal(afterFirst.lastRunAt, null, "中间重试不调 recordRun");
    assert.equal(afterFirst.lastResult, null);
    assert.equal(afterFirst.failStreak, 0);
    assert.equal(afterFirst.enabled, true);

    const firstLogs = env.store.listLogs({ taskId: task.id, limit: 20 });
    assert.ok(
      firstLogs.some(
        (item) =>
          !item.ok &&
          item.message.includes("第 1 次尝试失败") &&
          item.message.includes("已安排第 1 次重试") &&
          item.message.includes("无回复"),
      ),
      JSON.stringify(firstLogs.map((item) => item.message)),
    );

    // 第二次：模拟到期重试，同时把 lastRunAt 设为今天且 nextRunAt 仍在到期时间（daily 正常会被 today 护栏跳过）
    phase = "ok";
    const today = localDayKey(Date.now(), 8);
    env.store.setRetryState(
      task.id,
      { retryAt: Date.now() - 1000, retryAttempt: 1, retryDay: today, retryCountDay: 1 },
      Date.now(),
    );
    env.store.updateTask(
      task.id,
      { lastRunAt: Date.now() - 10_000, lastRunSource: "auto", lastResult: "fail", lastMessage: "上次失败" },
      Date.now(),
    );
    await post(env.agent, "/tick");
    const afterSecond = env.store.getTask(task.id)!;
    assert.equal(env.client.sends.length, 2, "到期重试应被护栏放行并执行");
    assert.equal(afterSecond.lastResult, "ok");
    assert.equal(afterSecond.failStreak, 0);
    assert.equal(afterSecond.retryAt, null);
    assert.equal(afterSecond.retryAttempt, 0);
    assert.equal(afterSecond.retryDay, null);
    assert.equal(afterSecond.retryCountDay, 0);
    assert.ok(afterSecond.lastRunAt !== null && afterSecond.lastRunAt > now, "终态成功才 recordRun");
    assert.ok(afterSecond.nextRunAt !== null && afterSecond.nextRunAt > Date.now(), "终态才推进 next_run_at");
  } finally {
    env.dispose();
  }
});

test("重试编排：次数耗尽转终态失败，once 中间重试保持启用、终态才停用", async () => {
  const env = setup({ onSend: () => ({}) });
  try {
    const now = Date.now();
    const originalNext = now - 1000;
    const task = env.store.createTask(
      baseInput({
        schedule: { kind: "once", time: "09:30" },
        successKeywords: ["签到成功"],
        retryPolicy: { maxAttempts: 2, backoffMinutes: [5], retryOn: ["no-reply"] },
      }),
      now,
      originalNext,
    );

    await post(env.agent, "/tick");
    const middle = env.store.getTask(task.id)!;
    assert.equal(middle.enabled, true, "中间重试期间 once 任务保持启用");
    assert.equal(middle.nextRunAt, originalNext);
    assert.equal(middle.retryAttempt, 1);
    assert.equal(middle.failStreak, 0);
    assert.equal(env.client.sends.length, 1);

    env.store.setRetryState(
      task.id,
      { retryAt: Date.now() - 1000, retryAttempt: 1, retryDay: localDayKey(Date.now(), 8), retryCountDay: 1 },
      Date.now(),
    );
    await post(env.agent, "/tick");
    const terminal = env.store.getTask(task.id)!;
    assert.equal(env.client.sends.length, 2);
    assert.equal(terminal.enabled, false, "终态失败才停用 once 任务");
    assert.equal(terminal.nextRunAt, null);
    assert.equal(terminal.retryAt, null);
    assert.equal(terminal.retryAttempt, 0);
    assert.equal(terminal.retryDay, localDayKey(Date.now(), 8), "终态失败保留当日计数");
    assert.equal(terminal.retryCountDay, 1);
    assert.equal(terminal.lastResult, "fail");
    assert.equal(terminal.failStreak, 1);
  } finally {
    env.dispose();
  }
});

test("重试编排：退避 0 在本轮 tick 内显式再跑一次（旧 autoRetry 行为不变）", async () => {
  const env = setup({
    onSend: (_target, _text, callIndex) =>
      callIndex === 1 ? { error: new Error("BOT_RESPONSE_TIMEOUT") } : { replies: ["完成"] },
  });
  try {
    const now = Date.now();
    const task = env.store.createTask(baseInput({ autoRetry: true }), now, now - 1000);
    assert.equal(task.retryPolicy?.maxAttempts, 2);
    assert.deepEqual(task.retryPolicy?.backoffMinutes, [0]);
    assert.deepEqual(task.retryPolicy?.retryOn, ["any"]);

    await post(env.agent, "/tick");
    const after = env.store.getTask(task.id)!;
    assert.equal(env.client.sends.length, 2, "同一轮 tick 应显式再跑一次");
    assert.equal(after.lastResult, "ok");
    assert.equal(after.retryAt, null);
    assert.equal(after.retryAttempt, 0);
    assert.equal(after.failStreak, 0);
    const logs = env.store.listLogs({ taskId: task.id, limit: 20 });
    assert.ok(logs.some((item) => item.message.includes("已安排第 1 次重试")));
  } finally {
    env.dispose();
  }
});

test("重试编排：退避 0 每任务每轮最多立即重跑一次，剩余留给 alarm", async () => {
  const env = setup({ onSend: () => ({ replies: ["太频繁，请稍后再试"] }) });
  try {
    const now = Date.now();
    const task = env.store.createTask(
      baseInput({
        steps: [
          { type: "text", text: "签到" },
          { type: "branch", when: { contains: "太频繁" }, then: { action: "retry-task" } },
        ],
        retryPolicy: { maxAttempts: 5, backoffMinutes: [0], retryOn: ["timeout"] },
      }),
      now,
      now - 1000,
    );
    await post(env.agent, "/tick");
    const after = env.store.getTask(task.id)!;
    assert.equal(env.client.sends.length, 2, "初始执行 + 一次同轮重试");
    assert.equal(after.retryAttempt, 2);
    assert.ok(after.retryAt !== null && after.retryAt <= Date.now(), "第二轮重试仍待跑，由 alarm 唤醒");
    assert.equal(after.failStreak, 0);
    assert.equal(after.lastRunAt, null);
    assert.equal(after.lastResult, null);
  } finally {
    env.dispose();
  }
});

test("重试编排：每日上限按本地日统计，跨日归零", async () => {
  const env = setup({
    onSend: () => ({ replies: ["太频繁，请稍后再试"] }),
  });
  try {
    const now = Date.now();
    const today = localDayKey(now, 8);
    const yesterday = localDayKey(now - 86_400_000, 8);
    const steps: TaskInput["steps"] = [
      { type: "text", text: "签到" },
      { type: "branch", when: { contains: "太频繁" }, then: { action: "retry-task" } },
    ];
    const policy = { maxAttempts: 3, backoffMinutes: [5], retryOn: ["timeout" as const] };

    const capped = env.store.createTask(baseInput({ steps, retryPolicy: policy }), now, now - 1000);
    env.store.setRetryState(
      capped.id,
      { retryAt: now + 1000, retryAttempt: 0, retryDay: today, retryCountDay: 5 },
      now,
    );
    // 去掉 retry_at 再作为普通到期任务跑：此时 retry_count_day 已达 5
    env.store.clearRetryPending(capped.id, now);
    await post(env.agent, "/tick");
    const cappedAfter = env.store.getTask(capped.id)!;
    assert.equal(cappedAfter.retryAt, null, "每日上限耗尽不再安排重试");
    assert.equal(cappedAfter.lastResult, "fail");
    assert.equal(cappedAfter.failStreak, 1);
    assert.equal(cappedAfter.retryCountDay, 5);

    const crossDay = env.store.createTask(
      baseInput({ target: { kind: "user", id: "bot2", username: "bot2", peerKind: "bot" }, steps, retryPolicy: policy }),
      now,
      now - 1000,
    );
    env.store.setRetryState(
      crossDay.id,
      { retryAt: now + 1000, retryAttempt: 0, retryDay: yesterday, retryCountDay: 5 },
      now,
    );
    env.store.clearRetryPending(crossDay.id, now);
    await post(env.agent, "/tick");
    const crossAfter = env.store.getTask(crossDay.id)!;
    assert.ok(crossAfter.retryAt !== null, "跨日后应重新允许重试");
    assert.equal(crossAfter.retryDay, today);
    assert.equal(crossAfter.retryCountDay, 1);
    assert.equal(crossAfter.retryAttempt, 1);
    assert.equal(crossAfter.failStreak, 0);
  } finally {
    env.dispose();
  }
});

test("重试编排：多目标已有目标成功时不再整任务重试，逐个记录结果", async () => {
  const env = setup({
    onSend: (target) =>
      target === "bot1" ? { replies: ["完成"] } : { error: new Error("BOT_RESPONSE_TIMEOUT") },
  });
  try {
    const now = Date.now();
    const task = env.store.createTask(
      baseInput({
        target: { kind: "user", id: "bot1", username: "bot1", peerKind: "bot" },
        targets: [
          { kind: "user", id: "bot1", username: "bot1", peerKind: "bot" },
          { kind: "user", id: "bot2", username: "bot2", peerKind: "bot" },
        ],
        retryPolicy: { maxAttempts: 3, backoffMinutes: [0], retryOn: ["any"] },
      }),
      now,
      now - 1000,
    );
    await post(env.agent, "/tick");
    const after = env.store.getTask(task.id)!;
    assert.equal(after.retryAt, null, "已有目标成功不整任务重试");
    assert.equal(after.retryAttempt, 0);
    assert.equal(after.lastResult, "fail");
    assert.equal(after.failStreak, 1);
    const logs = env.store.listLogs({ taskId: task.id, limit: 20 });
    assert.ok(logs.some((item) => (item.taskName ?? "").includes("@bot1") && item.ok), "成功目标单独记录");
    assert.ok(logs.some((item) => (item.taskName ?? "").includes("@bot2") && !item.ok), "失败目标单独记录");
  } finally {
    env.dispose();
  }
});

test("重试编排：手动执行不新建重试链，成功时清掉残留 retry_at", async () => {
  const env = setup({ onSend: () => ({ replies: ["签到成功"] }) });
  try {
    const now = Date.now();
    const task = env.store.createTask(
      baseInput({
        successKeywords: ["签到成功"],
        retryPolicy: { maxAttempts: 3, backoffMinutes: [5], retryOn: ["timeout"] },
      }),
      now,
      now + 3600_000,
    );
    env.store.setRetryState(
      task.id,
      {
        retryAt: now + 60_000,
        retryAttempt: 1,
        retryDay: localDayKey(now, 8),
        retryCountDay: 2,
      },
      now,
    );
    await post(env.agent, `/tasks/${task.id}/run`);
    const after = env.store.getTask(task.id)!;
    assert.equal(after.lastResult, "ok");
    assert.equal(after.retryAt, null, "手动成功清掉残留 retry_at");
    assert.equal(after.retryAttempt, 0);
    assert.equal(after.retryDay, null);
    assert.equal(after.retryCountDay, 0);
    assert.equal(after.nextRunAt, now + 3600_000, "手动执行不打乱原调度");
  } finally {
    env.dispose();
  }
});

test("重试编排：手动执行失败不新建重试链", async () => {
  const env = setup({ onSend: () => ({}) });
  try {
    const now = Date.now();
    const task = env.store.createTask(
      baseInput({
        successKeywords: ["签到成功"],
        retryPolicy: { maxAttempts: 3, backoffMinutes: [5], retryOn: ["no-reply"] },
      }),
      now,
      now + 3600_000,
    );
    await post(env.agent, `/tasks/${task.id}/run`);
    const after = env.store.getTask(task.id)!;
    assert.equal(after.lastResult, "fail");
    assert.equal(after.failStreak, 1);
    assert.equal(after.retryAt, null);
    assert.equal(after.retryAttempt, 0);
    assert.equal(after.retryCountDay ?? 0, 0);
  } finally {
    env.dispose();
  }
});

test("重试编排：旧 autoRetry 发送后后续步骤失败仍重试；显式 retryPolicy:any 拦截副作用", async () => {
  const env = setup({ onSend: () => ({ replies: ["拒绝"] }) });
  try {
    const now = Date.now();
    const steps: TaskInput["steps"] = [
      { type: "text", text: "签到" },
      { type: "branch", when: { contains: "拒绝" }, then: { action: "stop-fail" } },
    ];
    const legacyTask = env.store.createTask(baseInput({ autoRetry: true, steps }), now, now - 1000);
    await post(env.agent, "/tick");
    const legacyAfter = env.store.getTask(legacyTask.id)!;
    assert.equal(env.client.sends.length, 2, "旧开关：文本已发送后后续步骤失败仍立即重试一次");
    assert.ok(
      env.store
        .listLogs({ taskId: legacyTask.id, limit: 20 })
        .some((item) => item.message.includes("已安排第 1 次重试")),
    );
    assert.equal(legacyAfter.lastResult, "fail");
    assert.equal(legacyAfter.retryAt, null);

    const beforeSends = env.client.sends.length;
    const explicitTask = env.store.createTask(
      baseInput({
        target: { kind: "user", id: "bot2", username: "bot2", peerKind: "bot" },
        steps,
        retryPolicy: { maxAttempts: 2, backoffMinutes: [0], retryOn: ["any"] },
      }),
      now,
      now - 1000,
    );
    await post(env.agent, "/tick");
    const explicitAfter = env.store.getTask(explicitTask.id)!;
    assert.equal(env.client.sends.length - beforeSends, 1, "显式策略：已产生副作用的失败不重试");
    assert.equal(explicitAfter.retryAt, null);
    assert.equal(explicitAfter.lastResult, "fail");
    assert.equal(explicitAfter.failStreak, 1);
  } finally {
    env.dispose();
  }
});

test("重试编排：连接/会话不可用时延后未尝试的 retry_at，不消耗 retry_attempt 且不再 5 秒风暴", async () => {
  const env = setup();
  try {
    const now = Date.now();
    const task = env.store.createTask(
      baseInput({ retryPolicy: { maxAttempts: 3, backoffMinutes: [5], retryOn: ["timeout"] } }),
      now,
      null,
    );
    env.store.setRetryState(
      task.id,
      {
        retryAt: now - 1000,
        retryAttempt: 1,
        retryDay: localDayKey(now, 8),
        retryCountDay: 1,
      },
      now,
    );
    env.store.deleteKv("account:session");

    await post(env.agent, "/tick");
    const after = env.store.getTask(task.id)!;
    assert.ok(after.retryAt !== null && after.retryAt > Date.now(), "未尝试的重试应延后到未来");
    assert.equal(after.retryAttempt, 1, "不消耗 retry_attempt");
    assert.equal(after.retryDay, localDayKey(now, 8));
    assert.equal(after.retryCountDay, 1);
    assert.ok((env.store.earliestRetryAt() ?? 0) > Date.now(), "earliestRetryAt 应晚于当前时间");
    assert.equal(env.client.sends.length, 0);

    const errorLogs = () =>
      env.store.listLogs({ limit: 100 }).filter((item) => item.message.includes("调度出错")).length;
    const firstCount = errorLogs();
    await post(env.agent, "/tick");
    assert.equal(errorLogs(), firstCount, "retry_at 未过期，下一轮 tick 不应再次进入连接错误分支");
  } finally {
    env.dispose();
  }
});

test("PATCH：autoRetry:false 只清旧开关映射的策略，不误删显式 retryPolicy", async () => {
  const env = setup();
  try {
    const now = Date.now();
    const explicitTask = env.store.createTask(
      baseInput({
        target: { kind: "user", id: "bot1", username: "bot1", peerKind: "bot" },
        retryPolicy: { maxAttempts: 3, backoffMinutes: [5, 15], retryOn: ["timeout"] },
      }),
      now,
      now + 10_000_000,
    );
    const explicitPatch = await env.agent.fetch(
      new Request(`http://do/tasks/${explicitTask.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ autoRetry: false }),
      }),
    );
    const explicitBody = (await explicitPatch.json()) as {
      task?: { retryPolicy?: { maxAttempts?: number; allowSideEffectRetry?: boolean }; retryPolicySource?: unknown };
    };
    assert.equal(explicitBody.task?.retryPolicy?.maxAttempts, 3, "显式策略应保留");
    assert.equal(explicitBody.task?.retryPolicy?.allowSideEffectRetry, false);
    assert.equal(explicitBody.task?.retryPolicySource, undefined, "不再存在来源字段");

    const legacyTask = env.store.createTask(
      baseInput({ target: { kind: "user", id: "bot2", username: "bot2", peerKind: "bot" }, autoRetry: true }),
      now,
      now + 10_000_000,
    );
    const legacyPatch = await env.agent.fetch(
      new Request(`http://do/tasks/${legacyTask.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ autoRetry: false }),
      }),
    );
    const legacyBody = (await legacyPatch.json()) as { task?: { autoRetry?: boolean; retryPolicy?: unknown } };
    assert.equal(legacyBody.task?.autoRetry, false);
    assert.equal(legacyBody.task?.retryPolicy, undefined, "旧开关映射出的策略应被清除");
  } finally {
    env.dispose();
  }
});

test("重试编排：安排未来重试后 alarm 指向 retryAt 而非 now+5s，状态 nextRunAt 不显示过期调度", async () => {
  const env = setup({ onSend: () => ({}) });
  try {
    const now = Date.now();
    const task = env.store.createTask(
      baseInput({
        steps: [{ type: "text", text: "签到" }],
        successKeywords: ["签到成功"],
        retryPolicy: { maxAttempts: 3, backoffMinutes: [5], retryOn: ["no-reply"] },
      }),
      now,
      now - 1000,
    );

    await post(env.agent, "/tick");
    const after = env.store.getTask(task.id)!;
    assert.ok(after.retryAt !== null && after.retryAt > Date.now() + 60_000, "应安排约 5 分钟后的重试");
    assert.equal(after.nextRunAt, now - 1000, "中间重试保留原 next_run_at");
    assert.equal(env.getAlarm(), after.retryAt, "alarm 目标应为 retryAt，不能被过期 next_run_at 钳到 now+5s");
    assert.equal(env.store.earliestNextRun(), null, "待重试任务不参与普通调度");

    const stateRes = await env.agent.fetch(new Request("http://do/state"));
    const state = (await stateRes.json()) as { stats?: { nextRunAt?: number | null } };
    assert.equal(state.stats?.nextRunAt, after.retryAt, "状态 nextRunAt 应反映下一次执行（重试时间）");
  } finally {
    env.dispose();
  }
});

test("PATCH：停用再启用 / 修改可执行配置清空旧 retry_at，不自动执行旧重试", async () => {
  const env = setup({ onSend: () => ({ replies: ["完成"] }) });
  try {
    const now = Date.now();
    const task = env.store.createTask(
      baseInput({
        steps: [{ type: "text", text: "签到" }],
        successKeywords: ["签到成功"],
        retryPolicy: { maxAttempts: 3, backoffMinutes: [5], retryOn: ["timeout"] },
      }),
      now,
      now + 10_000_000,
    );
    const patchTask = async (body: Record<string, unknown>) => {
      const response = await env.agent.fetch(
        new Request(`http://do/tasks/${task.id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
      return (await response.json()) as {
        task?: { enabled?: boolean; retryAt?: number | null; retryAttempt?: number; retryDay?: string | null; retryCountDay?: number };
      };
    };

    env.store.setRetryState(
      task.id,
      { retryAt: now - 1000, retryAttempt: 1, retryDay: localDayKey(now, 8), retryCountDay: 1 },
      now,
    );
    const disabled = await patchTask({ enabled: false });
    assert.equal(disabled.task?.enabled, false);
    assert.equal(disabled.task?.retryAt, null, "PATCH 停用应清空 retry_at");
    assert.equal(disabled.task?.retryAttempt, 0);
    assert.equal(disabled.task?.retryDay, localDayKey(now, 8), "保留当日已发起次数");
    assert.equal(disabled.task?.retryCountDay, 1);

    const reenabled = await patchTask({ enabled: true });
    assert.equal(reenabled.task?.enabled, true);
    assert.equal(reenabled.task?.retryAt, null);
    assert.equal(reenabled.task?.retryAttempt, 0);
    assert.equal(reenabled.task?.retryDay, localDayKey(now, 8));
    assert.equal(reenabled.task?.retryCountDay, 1);

    await post(env.agent, "/tick");
    assert.equal(env.client.sends.length, 0, "停用后重新启用不应执行过期的 retry_at");

    // 修改可执行配置（步骤）同样让旧重试链失效
    env.store.setRetryState(
      task.id,
      { retryAt: Date.now() + 60_000, retryAttempt: 1, retryDay: localDayKey(Date.now(), 8), retryCountDay: 2 },
      Date.now(),
    );
    const reconfigured = await patchTask({ steps: [{ type: "text", text: "新签到" }] });
    assert.equal(reconfigured.task?.retryAt, null, "修改步骤应清空旧 retry_at");
    assert.equal(reconfigured.task?.retryAttempt, 0);
    assert.equal(reconfigured.task?.retryDay, localDayKey(Date.now(), 8));
    assert.equal(reconfigured.task?.retryCountDay, 2);
  } finally {
    env.dispose();
  }
});

test("PATCH：retryPolicy:null 清除显式策略与旧 autoRetry 状态", async () => {
  const env = setup();
  try {
    const now = Date.now();
    const explicitTask = env.store.createTask(
      baseInput({
        target: { kind: "user", id: "bot1", username: "bot1", peerKind: "bot" },
        retryPolicy: { maxAttempts: 3, backoffMinutes: [5], retryOn: ["timeout"] },
      }),
      now,
      now + 10_000_000,
    );
    const explicitRes = await env.agent.fetch(
      new Request(`http://do/tasks/${explicitTask.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ retryPolicy: null }),
      }),
    );
    const explicitBody = (await explicitRes.json()) as { task?: { retryPolicy?: unknown; autoRetry?: boolean } };
    assert.equal(explicitBody.task?.retryPolicy, undefined, "显式策略应被 null 清除");
    assert.equal(env.store.getTask(explicitTask.id)?.retryPolicy, undefined);

    const legacyTask = env.store.createTask(
      baseInput({ target: { kind: "user", id: "bot2", username: "bot2", peerKind: "bot" }, autoRetry: true }),
      now,
      now + 10_000_000,
    );
    const legacyRes = await env.agent.fetch(
      new Request(`http://do/tasks/${legacyTask.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ retryPolicy: null }),
      }),
    );
    const legacyBody = (await legacyRes.json()) as { task?: { retryPolicy?: unknown; autoRetry?: boolean } };
    assert.equal(legacyBody.task?.retryPolicy, undefined, "旧开关映射出的策略也应被 null 清除");
    assert.equal(legacyBody.task?.autoRetry, false, "显式清除策略同时关掉旧开关，避免读取时映射回来");
    assert.equal(env.store.getTask(legacyTask.id)?.retryPolicy, undefined);
  } finally {
    env.dispose();
  }
});

test("重试编排：多目标被截止时间截断时生成 timeout 合成结果并记录跳过数量", async () => {
  const env = setup({
    onSend: async (target) => {
      if (target === "bot1") {
        await new Promise((resolve) => setTimeout(resolve, 750));
        return { replies: ["完成"] };
      }
      return { replies: ["完成"] };
    },
  });
  try {
    const now = Date.now();
    const task = env.store.createTask(
      baseInput({
        target: { kind: "user", id: "bot1", username: "bot1", peerKind: "bot" },
        targets: [
          { kind: "user", id: "bot1", username: "bot1", peerKind: "bot" },
          { kind: "user", id: "bot2", username: "bot2", peerKind: "bot" },
        ],
        steps: [{ type: "text", text: "签到" }],
        successKeywords: ["完成"],
      }),
      now,
      null,
    );
    const runner = env.agent as unknown as {
      runSingleTask: (
        client: unknown,
        task: unknown,
        options: unknown,
      ) => Promise<{ ok: boolean; message: string; detail: string | null }>;
    };
    const log = await runner.runSingleTask(env.client, task, { deadline: Date.now() + 1200 });
    assert.equal(log.ok, false);
    assert.match(log.message, /1\/2 个目标成功/);
    assert.match(log.message, /1 个目标因时间预算未执行/);
    assert.match(String(log.detail), /bot2/);
    assert.match(String(log.detail), /时间预算/);
    assert.equal(env.client.sends.filter((item) => item.target === "bot2").length, 0, "未执行目标不应发起发送");
    const after = env.store.getTask(task.id)!;
    assert.equal(after.lastResult, "fail");
    assert.equal(after.failStreak, 1);
    const logs = env.store.listLogs({ taskId: task.id, limit: 20 });
    assert.ok(logs.some((item) => (item.taskName ?? "").includes("@bot2") && /时间预算/.test(item.message)));
  } finally {
    env.dispose();
  }
});

test("createTask → findDuplicateTask 生产链路：重试策略参与指纹，旧开关映射与显式等价策略命中重复", async () => {
  const env = setup();
  try {
    const postTask = async (body: Record<string, unknown>) => {
      const response = await env.agent.fetch(
        new Request("http://do/tasks", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
      return { status: response.status, body: (await response.json()) as Record<string, any> };
    };
    const plain = {
      name: "链路去重",
      enabled: true,
      target: { kind: "user", id: "bot1", username: "bot1", peerKind: "bot" },
      schedule: { kind: "daily", time: "09:30" },
      steps: [{ type: "text", text: "签到" }],
      successKeywords: [],
      timeoutSeconds: 30,
      stepDelaySeconds: 3,
      deleteAfterSeconds: 0,
      cleanupPrevious: true,
      source: "ui",
    };
    const first = await postTask(plain);
    assert.equal(first.status, 200);
    const second = await postTask({ ...plain, autoRetry: true });
    assert.equal(second.status, 200, "重试策略不同不判重复");
    assert.notEqual(second.body.task?.id, first.body.task?.id);
    assert.equal(second.body.task?.retryPolicy?.allowSideEffectRetry, true);
    const third = await postTask({
      ...plain,
      retryPolicy: { maxAttempts: 2, backoffMinutes: [0], retryOn: ["any"] },
    });
    assert.equal(third.status, 200, "同数值但默认拦截副作用，与旧开关行为不同，不判重复");
    const fourth = await postTask({
      ...plain,
      retryPolicy: {
        maxAttempts: 2,
        backoffMinutes: [0],
        retryOn: ["any"],
        allowSideEffectRetry: true,
      },
    });
    assert.equal(fourth.status, 409, "同数值且行为一致（allowSideEffectRetry=true）按重复命中");
    assert.equal(fourth.body.task?.id, second.body.task?.id);
  } finally {
    env.dispose();
  }
});

test("导入：重复任务带 extractRules 更新已有规则，不带/非法规则跳过，普通重复新建仍被拒", async () => {
  const env = setup();
  try {
    const now = Date.now();
    const target = { kind: "user" as const, id: "import_bot", username: "import_bot", peerKind: "bot" as const };
    const oldRules = [{ name: "积分", kind: "number" as const, pattern: "积分：(\\d+)", unit: "分" }];
    const existing = env.store.createTask(
      baseInput({ target, steps: [{ type: "text", text: "签到" }], extractRules: oldRules }),
      now,
      now + 10_000_000,
    );
    const base = baseInput({ target, steps: [{ type: "text", text: "签到" }] });
    const importTasks = async (tasks: unknown[]) => {
      const response = await env.agent.fetch(
        new Request("http://do/tasks/import", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ tasks }),
        }),
      );
      return {
        status: response.status,
        body: (await response.json()) as {
          created?: number;
          updated?: number;
          updatedIds?: number[];
          skipped?: Array<{ name?: string; reason?: string }>;
        },
      };
    };

    // 旧导出文件不带 extractRules：保持跳过，不清空原规则
    let res = await importTasks([base]);
    assert.equal(res.status, 200);
    assert.equal(res.body.created, 0);
    assert.equal(res.body.updated, 0);
    assert.equal(res.body.skipped?.length, 1);
    assert.equal(env.store.getTask(existing.id)?.extractRules?.[0].name, "积分");

    // 重复任务显式带 extractRules：更新到已有任务
    const nextRules = [
      {
        name: "余额",
        kind: "number",
        pattern: "余额：(\\d+)",
        unit: "元",
        alert: { onChange: true, thresholdAbove: null, thresholdBelow: 10, deltaAtLeast: null },
      },
    ];
    res = await importTasks([{ ...base, extractRules: nextRules }]);
    assert.equal(res.status, 200);
    assert.equal(res.body.created, 0);
    assert.equal(res.body.updated, 1);
    assert.deepEqual(res.body.updatedIds, [existing.id]);
    assert.equal(res.body.skipped?.length, 0);
    const updated = env.store.getTask(existing.id)!;
    assert.equal(updated.extractRules?.[0].name, "余额");
    assert.equal(updated.extractRules?.[0].pattern, "余额：(\\d+)");
    assert.equal(updated.extractRules?.[0].unit, "元");
    assert.equal(updated.extractRules?.[0].alert?.thresholdBelow, 10);

    // 普通新建接口遇到重复任务仍被拦截，且不会改动规则
    const createRes = await env.agent.fetch(
      new Request("http://do/tasks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...base, extractRules: [{ name: "其他", kind: "number", pattern: "(\\d+)" }] }),
      }),
    );
    assert.equal(createRes.status, 409);
    assert.equal(env.store.getTask(existing.id)?.extractRules?.[0].name, "余额");

    // 非法规格重复条目：跳过且不改已有规则
    res = await importTasks([{ ...base, extractRules: [{ name: "坏", kind: "number", pattern: "(a+)+" }] }]);
    assert.equal(res.body.updated, 0);
    assert.equal(res.body.skipped?.length, 1);
    assert.equal(env.store.getTask(existing.id)?.extractRules?.[0].name, "余额");

    // 新任务带提取规则仍可正常创建
    const newTarget = { kind: "user" as const, id: "import_new_bot", username: "import_new_bot", peerKind: "bot" as const };
    res = await importTasks([
      {
        ...base,
        name: "导入新任务",
        target: newTarget,
        extractRules: [{ name: "等级", kind: "text", pattern: "等级：(\\S+)" }],
      },
    ]);
    assert.equal(res.body.created, 1);
    assert.equal(res.body.updated, 0);
    assert.equal(res.body.skipped?.length, 0);
  } finally {
    env.dispose();
  }
});

test("重试编排：branch retry-task 复用重试机制（跳过 retryOn 与副作用拦截，计入每日上限）", async () => {
  const env = setup({ onSend: () => ({ replies: ["太频繁，请稍后再试"] }) });
  try {
    const now = Date.now();
    const task = env.store.createTask(
      baseInput({
        steps: [
          { type: "text", text: "签到" },
          { type: "branch", when: { contains: "太频繁" }, then: { action: "retry-task" } },
        ],
        retryPolicy: { maxAttempts: 2, backoffMinutes: [10], retryOn: ["timeout"] },
      }),
      now,
      now - 1000,
    );
    await post(env.agent, "/tick");
    const after = env.store.getTask(task.id)!;
    assert.ok(after.retryAt !== null, "branch retry-task 应安排重试");
    const delay = after.retryAt - now;
    assert.ok(delay >= 10 * 60_000 - 5_000 && delay <= 10 * 60_000 + 10_000, `应退避 10 分钟，实际 ${delay}`);
    assert.equal(after.retryAttempt, 1);
    assert.equal(after.retryCountDay, 1);
    assert.equal(after.failStreak, 0);
    assert.equal(after.lastRunAt, null);
    assert.equal(after.lastResult, null);
    const logs = env.store.listLogs({ taskId: task.id, limit: 20 });
    assert.ok(logs.some((item) => item.message.includes("失败分类：繁忙") && item.message.includes("已安排第 1 次重试")));
  } finally {
    env.dispose();
  }
});


test("重试编排：自动重试只在最终结果提取指标，不重复累计", async () => {
  const runScenario = async (secondReply: string) => {
    let call = 0;
    const env = setup({
      onSend: () => {
        call += 1;
        return { replies: [call === 1 ? "当前积分：10" : secondReply] };
      },
    });
    try {
      const now = Date.now();
      const task = env.store.createTask(
        baseInput({
          steps: [{ type: "text", text: "签到" }],
          successKeywords: ["签到成功"],
          retryPolicy: { maxAttempts: 2, backoffMinutes: [0], retryOn: ["any"], allowSideEffectRetry: true },
          extractRules: [
            {
              id: "r_score",
              name: "积分",
              kind: "number",
              pattern: "当前积分[：:]\\s*([\\d,]+)",
              unit: "分",
            },
          ],
        }),
        now,
        now - 1000,
      );
      await post(env.agent, "/tick");
      assert.equal(env.client.sends.length, 2, "退避 0 应同轮重试一次");
      const liveRes = await env.agent.fetch(new Request(`http://do/tasks/${task.id}/live`));
      const live = (await liveRes.json()) as {
        events?: Array<{ level?: string; message?: string }>;
      };
      return { store: env.store, task, sends: env.client.sends.length, live };
    } finally {
      env.dispose();
    }
  };

  const successEnv = await (async () => {
    const scenario = await runScenario("签到成功\n当前积分：20");
    return scenario;
  })();
  const successMetrics = successEnv.store.listMetrics({ taskId: successEnv.task.id });
  assert.equal(successEnv.store.getTask(successEnv.task.id)?.lastResult, "ok");
  assert.equal(successMetrics.length, 1, "中间失败不落指标，最终成功只落一条");
  assert.equal(successMetrics[0].valueNum, 20);
  const successLogs = successEnv.store.listLogs({ taskId: successEnv.task.id });
  const executeLog = successLogs.find((log) => log.detail?.includes("▶ 数据提取"));
  assert.ok(executeLog, "数据提取过程与结果写入任务执行日志");
  assert.match(executeLog.detail ?? "", /「积分」= 20 分/);
  assert.equal(
    successLogs.some((log) => log.source === "system" && /指标|提取/.test(log.message)),
    false,
    "不再单独写提取/告警系统日志",
  );
  const lastTask = successEnv.store.getTask(successEnv.task.id)!;
  assert.match(lastTask.lastDetail ?? "", /▶ 数据提取/, "任务卡片的本次步骤日志包含数据提取");
  assert.match(lastTask.lastDetail ?? "", /「积分」= 20 分/);
  const liveEvents = successEnv.live.events ?? [];
  assert.ok(
    liveEvents.some((event) => event.message === "▶ 数据提取"),
    "执行弹窗的实时日志包含数据提取",
  );
  assert.ok(
    liveEvents.some((event) => event.message?.includes("「积分」= 20 分") && event.level === "info"),
  );

  const failEnv = await runScenario("当前积分：20");
  const failMetrics = failEnv.store.listMetrics({ taskId: failEnv.task.id });
  assert.equal(failEnv.store.getTask(failEnv.task.id)?.lastResult, "fail");
  assert.equal(failMetrics.length, 1, "最终失败仍只按最终结果提取一次");
  assert.equal(failMetrics[0].valueNum, 20);
});


test("连接异常预警：重连探测成功不发预警并记恢复日志；仍失败用最终原因预警；会话过期立即预警", async () => {
  const env = setup();
  try {
    const calls: Array<{ type: string; payload: { text: string } }> = [];
    const agentAny = env.agent as unknown as {
      notifyEvent: (client: unknown, type: string, payload: { text: string }) => Promise<boolean>;
      runWithFreshClient: () => Promise<void>;
      notifyConnectionProblem: (
        client: unknown,
        reason: string,
        deadline?: number,
        scope?: { affectedCount?: number },
      ) => Promise<void>;
    };
    agentAny.notifyEvent = async (_client, type, payload) => {
      calls.push({ type, payload });
      return true;
    };

    // 重连探测成功：只写恢复日志，不发送连接异常预警
    agentAny.runWithFreshClient = async () => undefined;
    await agentAny.notifyConnectionProblem(null, "ETIMEDOUT initial", Date.now() + 10_000);
    assert.equal(calls.length, 0);
    assert.ok(
      env.store.listLogs({ limit: 20 }).some((log) => log.message.includes("连接已恢复")),
      "重连成功应记录恢复日志",
    );

    // 重连探测仍失败：发送预警，原因写最终失败原因
    agentAny.runWithFreshClient = async () => {
      throw new Error("ETIMEDOUT final");
    };
    await agentAny.notifyConnectionProblem(null, "ETIMEDOUT initial", Date.now() + 10_000);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].type, "connection_error");
    assert.match(calls[0].payload.text, /ETIMEDOUT final/);
    assert.doesNotMatch(calls[0].payload.text, /ETIMEDOUT initial/);

    // 会话/鉴权错误不重连探测，立即预警
    let probed = 0;
    agentAny.runWithFreshClient = async () => {
      probed += 1;
    };
    await agentAny.notifyConnectionProblem(null, "AUTH_KEY_UNREGISTERED", Date.now() + 10_000);
    assert.equal(probed, 0, "会话过期不应重试探测");
    assert.equal(calls.length, 2);
    assert.equal(calls[1].type, "session_expired");
  } finally {
    env.dispose();
  }
});

test("停用任务通知：成功率告警跳过停用/删除任务，notifyEvent 兜底跳过普通通知但保留 auto_paused", async () => {
  const env = setup();
  try {
    const now = Date.now();
    const disabled = env.store.createTask(
      baseInput({ name: "停用任务", enabled: false, target: { kind: "user", id: "bot_off", username: "bot_off", peerKind: "bot" } }),
      now,
      null,
    );
    const enabled = env.store.createTask(
      baseInput({ name: "启用任务", enabled: true, target: { kind: "user", id: "bot_on", username: "bot_on", peerKind: "bot" } }),
      now,
      null,
    );
    for (const task of [disabled, enabled]) {
      for (let i = 0; i < 3; i += 1) {
        env.store.addLog({
          taskId: task.id,
          taskName: task.name,
          at: now - 1000 + i,
          ok: false,
          level: "warn",
          message: "执行失败",
          detail: null,
          source: "auto",
        });
      }
    }
    env.store.saveSettings({
      notifyEvents: ["success_rate_low", "run_failed", "auto_paused"],
      notifyOnFailure: false,
      notifyWebhook: "https://example.com/hook",
      successRateThreshold: 80,
    });
    const calls: Array<{ type: string; taskId: number | null }> = [];
    const agentAny = env.agent as unknown as {
      notifyEvent: (client: unknown, type: string, payload: { title: string; text: string; task?: { id: number } | null }) => Promise<boolean>;
      sendWebhook: (settings: unknown, message: { title: string; text: string; taskId?: number | null }) => Promise<{ ok: boolean; kind: string }>;
      maybeCheckSuccessRate: (now: number, deadline: number) => Promise<void>;
    };
    agentAny.notifyEvent = async (_client, type, payload) => {
      calls.push({ type, taskId: payload.task?.id ?? null });
      return true;
    };
    await agentAny.maybeCheckSuccessRate(now, now + 60_000);
    assert.deepEqual(calls, [{ type: "success_rate_low", taskId: enabled.id }], "停用任务不应触发成功率告警");

    // notifyEvent 兜底：停用任务普通通知跳过，auto_paused 保留
    const webhooks: Array<{ title: string; taskId?: number | null }> = [];
    agentAny.sendWebhook = async (_settings, message) => {
      webhooks.push({ title: message.title, taskId: message.taskId });
      return { ok: true, kind: "generic" };
    };
    const stored = env.store.getTask(disabled.id)!;
    // 删除 stub，改走真实的 notifyEvent 兜底逻辑
    delete (agentAny as { notifyEvent?: unknown }).notifyEvent;
    const realAgent = env.agent as unknown as {
      notifyEvent: (client: unknown, type: string, payload: { title: string; text: string; task?: unknown }) => Promise<boolean>;
    };
    const skipped = await realAgent.notifyEvent(null, "run_failed", { title: "失败", text: "x", task: stored });
    assert.equal(skipped, false);
    assert.equal(webhooks.length, 0, "停用任务普通通知不应发送");
    const paused = await realAgent.notifyEvent(null, "auto_paused", { title: "暂停", text: "y", task: stored });
    assert.equal(paused, true);
    assert.equal(webhooks.length, 1, "auto_paused 必须保留");
  } finally {
    env.dispose();
  }
});
