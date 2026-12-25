/** 入站 Webhook 队列消费：用 Fake 存储与 Fake 发送端口覆盖成功 / 退避 / 业务失败 / tick 预算分片 */
import assert from "node:assert/strict";
import { test } from "./harness.ts";
import {
  consumeHookQueue,
  serializeHookQueuePayload,
  type HookChannelRecord,
  type HookQueueDeps,
  type HookQueueRecord,
  type HookQueueStoreLike,
} from "../backend/gateway.ts";
import {
  BudgetExhaustedError,
  RpcTimeoutError,
  isBudgetExhaustedError,
  isRpcTimeoutError,
} from "../backend/telegram/deadline.ts";
import { resolveEntity } from "../backend/telegram/executor.ts";
import type { LogInput } from "../backend/log.ts";
import { buildLogEntry } from "../backend/log.ts";
import type { LogEntry } from "../backend/types.ts";

const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);

function makeChannel(patch: Partial<HookChannelRecord> = {}): HookChannelRecord {
  return {
    id: "ch_test",
    name: "测试通道",
    target: { kind: "channel", id: "-1001234567890", title: "示例群" },
    threadId: null,
    template: "",
    enabled: true,
    ratePerMinute: 10,
    ratePerDay: 200,
    tokenHash: "a".repeat(64),
    hmacSecret: null,
    createdAt: NOW,
    lastUsedAt: null,
    ...patch,
  };
}

function makeItem(id: number, patch: Partial<HookQueueRecord> = {}): HookQueueRecord {
  return {
    id,
    channelId: "ch_test",
    idempotencyKey: null,
    payload: serializeHookQueuePayload("消息"),
    contentHash: "hash",
    status: "pending",
    attempts: 0,
    nextAttemptAt: NOW,
    createdAt: NOW,
    sentAt: null,
    error: null,
    ...patch,
  };
}

class FakeStore implements HookQueueStoreLike {
  channels = new Map<string, HookChannelRecord>();
  items = new Map<number, HookQueueRecord>();
  logs: Array<Omit<LogEntry, "id">> = [];

  getHookChannel(id: string): HookChannelRecord | null {
    return this.channels.get(id) ?? null;
  }

  markHookSent(id: number, at: number): void {
    const item = this.items.get(id);
    if (item) this.items.set(id, { ...item, status: "sent", sentAt: at, error: null });
  }

  markHookRetry(id: number, attempts: number, nextAttemptAt: number, error: string): void {
    const item = this.items.get(id);
    if (item) this.items.set(id, { ...item, attempts, nextAttemptAt, error });
  }

  markHookFailed(id: number, attempts: number, error: string): void {
    const item = this.items.get(id);
    if (item) this.items.set(id, { ...item, status: "failed", attempts, error });
  }

  addLog(entry: LogInput): LogEntry {
    const normalized = buildLogEntry(entry, NOW);
    this.logs.push(normalized);
    return { id: this.logs.length, ...normalized };
  }
}

function makeDeps(
  store: FakeStore,
  send: HookQueueDeps["send"],
  options: { now?: () => number; onSent?: HookQueueDeps["onSent"]; connectionError?: boolean } = {},
): HookQueueDeps {
  return {
    store,
    now: options.now ?? (() => NOW),
    isConnectionError: (error) => {
      if (options.connectionError !== undefined) return options.connectionError;
      return /disconnect|socket|timeout|timed out|network|closed/i.test(String((error as Error)?.message ?? error));
    },
    errorMessage: (error) => String((error as Error)?.message ?? error),
    send,
    onSent: options.onSent,
  };
}

test("队列消费：发送成功回填 sent、写 webhook 日志并回调 messageId", async () => {
  const store = new FakeStore();
  store.channels.set("ch_test", makeChannel());
  store.items.set(1, makeItem(1));
  const sentTo: Array<{ id: string; text: string }> = [];
  const deadlines: number[] = [];
  const callbacks: Array<number | null> = [];
  const result = await consumeHookQueue(
    [store.items.get(1)!],
    NOW + 20_000,
    makeDeps(
      store,
      async (channel, text, deadline) => {
        sentTo.push({ id: channel.id, text });
        deadlines.push(deadline);
        return { messageId: 42 };
      },
      { onSent: (_channel, messageId) => callbacks.push(messageId) },
    ),
  );
  assert.deepEqual(result, { sent: 1, retried: 0, failed: 0, deferred: 0 });
  assert.deepEqual(sentTo, [{ id: "ch_test", text: "消息" }]);
  assert.deepEqual(deadlines, [NOW + 20_000]);
  assert.deepEqual(callbacks, [42]);
  const row = store.items.get(1)!;
  assert.equal(row.status, "sent");
  assert.equal(row.sentAt, NOW);
  assert.equal(store.logs.length, 1);
  assert.equal(store.logs[0].source, "webhook");
  assert.equal(store.logs[0].ok, true);
  assert.match(store.logs[0].detail ?? "", /消息 #42/);
});

test("队列消费：业务错误不重试，直接标 failed", async () => {
  const store = new FakeStore();
  store.channels.set("ch_test", makeChannel());
  store.items.set(1, makeItem(1));
  const result = await consumeHookQueue(
    [store.items.get(1)!],
    NOW + 20_000,
    makeDeps(store, async () => {
      throw new Error("PEER_ID_INVALID");
    }),
  );
  assert.deepEqual(result, { sent: 0, retried: 0, failed: 1, deferred: 0 });
  const row = store.items.get(1)!;
  assert.equal(row.status, "failed");
  assert.equal(row.attempts, 1);
  assert.match(row.error ?? "", /PEER_ID_INVALID/);
  assert.equal(store.logs[0].ok, false);
  assert.match(store.logs[0].detail ?? "", /业务错误不重试/);
});

test("队列消费：连接错误按 1 / 5 / 15 分钟退避，第 4 次失败标 failed", async () => {
  const store = new FakeStore();
  store.channels.set("ch_test", makeChannel());
  store.items.set(1, makeItem(1));
  const logs: string[] = [];
  let currentNow = NOW;
  let attempts = 0;
  const deps = makeDeps(
    store,
    async () => {
      attempts += 1;
      throw new Error("Disconnected from dc 5");
    },
    { now: () => currentNow },
  );
  const delays = [60_000, 300_000, 900_000];
  for (let round = 0; round < delays.length; round += 1) {
    const item = store.items.get(1)!;
    const result = await consumeHookQueue([item], currentNow + 20_000, deps, logs);
    assert.equal(result.sent, 0);
    assert.equal(result.retried, 1);
    assert.equal(result.failed, 0);
    assert.equal(result.deferred, 0);
    assert.ok(result.connectionError instanceof Error);
    const row = store.items.get(1)!;
    assert.equal(row.status, "pending");
    assert.equal(row.attempts, round + 1);
    assert.equal(row.nextAttemptAt, currentNow + delays[round]);
    currentNow = row.nextAttemptAt;
  }
  const finalResult = await consumeHookQueue([store.items.get(1)!], currentNow + 20_000, deps, logs);
  assert.equal(finalResult.sent, 0);
  assert.equal(finalResult.retried, 0);
  assert.equal(finalResult.failed, 1);
  assert.equal(finalResult.deferred, 0);
  assert.ok(finalResult.connectionError instanceof Error);
  const finalRow = store.items.get(1)!;
  assert.equal(finalRow.status, "failed");
  assert.equal(finalRow.attempts, 4);
  assert.equal(attempts, 4);
  assert.match(store.logs[0].detail ?? "", /已重试 3 次/);
  assert.ok(logs.some((line) => /1 分钟后重试/.test(line)));
  assert.ok(logs.some((line) => /终止本批/.test(line)));
});

test("队列消费：tick 预算到点停止，未发项保持 pending 不动", async () => {
  const store = new FakeStore();
  store.channels.set("ch_test", makeChannel());
  store.items.set(1, makeItem(1));
  store.items.set(2, makeItem(2, { nextAttemptAt: NOW + 500 }));
  const logs: string[] = [];
  let clock = NOW;
  const deadline = NOW + 1_000;
  const result = await consumeHookQueue(
    [store.items.get(1)!, store.items.get(2)!],
    deadline,
    makeDeps(
      store,
      async () => {
        clock += 2_000;
        return { messageId: 1 };
      },
      { now: () => clock },
    ),
    logs,
  );
  assert.deepEqual(result, { sent: 1, retried: 0, failed: 0, deferred: 1 });
  assert.equal(store.items.get(1)!.status, "sent");
  const deferred = store.items.get(2)!;
  assert.equal(deferred.status, "pending");
  assert.equal(deferred.attempts, 0);
  assert.equal(deferred.nextAttemptAt, NOW + 500);
  assert.match(logs.join("\n"), /达到 tick 时间预算/);
});

test("队列消费：发送跨过截止时间后不再启动下一条", async () => {
  const store = new FakeStore();
  store.channels.set("ch_test", makeChannel());
  store.items.set(1, makeItem(1));
  store.items.set(2, makeItem(2));
  let clock = NOW;
  const deadline = NOW + 1_000;
  const result = await consumeHookQueue(
    [store.items.get(1)!, store.items.get(2)!],
    deadline,
    makeDeps(
      store,
      async (_channel, _text, sendDeadline) => {
        assert.equal(sendDeadline, deadline);
        // 模拟一次 RPC 跨过截止时间
        clock += 5_000;
        return { messageId: 7 };
      },
      { now: () => clock },
    ),
  );
  assert.deepEqual(result, { sent: 1, retried: 0, failed: 0, deferred: 1 });
  assert.equal(store.items.get(1)!.status, "sent");
  assert.equal(store.items.get(2)!.status, "pending");
  assert.equal(store.items.get(2)!.attempts, 0);
});

test("队列消费：调用前预算不足时当前项保持 pending，不计入失败/退避", async () => {
  const store = new FakeStore();
  store.channels.set("ch_test", makeChannel());
  store.items.set(1, makeItem(1));
  store.items.set(2, makeItem(2));
  const logs: string[] = [];
  const result = await consumeHookQueue(
    [store.items.get(1)!, store.items.get(2)!],
    NOW + 1_000,
    makeDeps(
      store,
      async () => {
        throw new BudgetExhaustedError(100);
      },
      { now: () => NOW },
    ),
    logs,
  );
  assert.deepEqual(result, { sent: 0, retried: 0, failed: 0, deferred: 2 });
  const first = store.items.get(1)!;
  assert.equal(first.status, "pending");
  assert.equal(first.attempts, 0);
  assert.equal(first.nextAttemptAt, NOW);
  assert.equal(store.items.get(2)!.status, "pending");
  assert.equal(store.logs.length, 0);
  assert.match(logs.join("\n"), /达到 tick 时间预算/);
});

test("队列消费：已启动 RPC 超时按连接错误登记退避，下次重试时间 +1 分钟", async () => {
  const store = new FakeStore();
  store.channels.set("ch_test", makeChannel());
  store.items.set(1, makeItem(1));
  store.items.set(2, makeItem(2));
  let clock = NOW;
  const deadline = NOW + 20_000;
  const logs: string[] = [];
  const result = await consumeHookQueue(
    [store.items.get(1)!, store.items.get(2)!],
    deadline,
    makeDeps(
      store,
      async () => {
        // 模拟慢 RPC：持续到截止时间后才超时失败
        clock = deadline;
        throw new RpcTimeoutError(500);
      },
      { now: () => clock },
    ),
    logs,
  );
  assert.equal(result.sent, 0);
  assert.equal(result.retried, 1);
  assert.equal(result.failed, 0);
  assert.equal(result.deferred, 1);
  assert.ok(result.connectionError instanceof RpcTimeoutError);
  const first = store.items.get(1)!;
  assert.equal(first.status, "pending");
  assert.equal(first.attempts, 1);
  assert.equal(first.nextAttemptAt, deadline + 60_000);
  assert.match(first.error ?? "", /timed out/);
  const second = store.items.get(2)!;
  assert.equal(second.status, "pending");
  assert.equal(second.attempts, 0);
  assert.match(logs.join("\n"), /终止本批/);
});

test("队列消费：复用连接 send 阶段断开，仅登记第一项后终止本批（20 条待发）", async () => {
  const store = new FakeStore();
  store.channels.set("ch_test", makeChannel());
  for (let id = 1; id <= 20; id += 1) {
    store.items.set(id, makeItem(id));
  }
  let sendCalls = 0;
  const logs: string[] = [];
  const result = await consumeHookQueue(
    Array.from({ length: 20 }, (_, index) => store.items.get(index + 1)!),
    NOW + 20_000,
    makeDeps(store, async () => {
      sendCalls += 1;
      throw new Error("Disconnected from dc 2");
    }),
    logs,
  );
  assert.equal(sendCalls, 1);
  assert.equal(result.sent, 0);
  assert.equal(result.retried, 1);
  assert.equal(result.failed, 0);
  assert.equal(result.deferred, 19);
  assert.ok(result.connectionError instanceof Error);
  assert.equal(result.connectionError?.message, "Disconnected from dc 2");
  const first = store.items.get(1)!;
  assert.equal(first.status, "pending");
  assert.equal(first.attempts, 1);
  assert.equal(first.nextAttemptAt, NOW + 60_000);
  for (let id = 2; id <= 20; id += 1) {
    const row = store.items.get(id)!;
    assert.equal(row.status, "pending");
    assert.equal(row.attempts, 0);
    assert.equal(row.nextAttemptAt, NOW);
  }
  assert.match(logs.join("\n"), /连接中断，终止本批/);
});

test("队列消费：通道停用 / 内容为空直接标 failed，不调用发送端口", async () => {
  const store = new FakeStore();
  store.channels.set("ch_test", makeChannel({ enabled: false }));
  store.items.set(1, makeItem(1));
  let called = 0;
  const result = await consumeHookQueue(
    [store.items.get(1)!],
    NOW + 20_000,
    makeDeps(store, async () => {
      called += 1;
      return { messageId: 1 };
    }),
  );
  assert.equal(called, 0);
  assert.deepEqual(result, { sent: 0, retried: 0, failed: 1, deferred: 0 });
  assert.equal(store.items.get(1)!.status, "failed");
  assert.match(store.items.get(1)!.error ?? "", /通道已停用/);

  const store2 = new FakeStore();
  store2.channels.set("ch_test", makeChannel());
  store2.items.set(2, makeItem(2, { payload: serializeHookQueuePayload("   ") }));
  const empty = await consumeHookQueue(
    [store2.items.get(2)!],
    NOW + 20_000,
    makeDeps(store2, async () => ({ messageId: 1 })),
  );
  assert.deepEqual(empty, { sent: 0, retried: 0, failed: 1, deferred: 0 });
  assert.match(store2.items.get(2)!.error ?? "", /消息内容为空/);
});

test("resolveEntity：预算不足与 RPC 超时原样抛出（含 getEntity / getDialogs）", async () => {
  const target = { kind: "channel" as const, id: "-100123", username: "example_group" };
  const budget = new BudgetExhaustedError(100);
  await assert.rejects(
    () =>
      resolveEntity(
        {
          async getEntity() {
            throw budget;
          },
        } as never,
        target,
      ),
    (error: unknown) => error === budget && isBudgetExhaustedError(error),
  );
  const timeout = new RpcTimeoutError(300);
  await assert.rejects(
    () =>
      resolveEntity(
        {
          async getEntity() {
            throw timeout;
          },
        } as never,
        target,
      ),
    (error: unknown) => error === timeout && isRpcTimeoutError(error),
  );
  const dialogsBudget = new BudgetExhaustedError(50);
  await assert.rejects(
    () =>
      resolveEntity(
        {
          async getEntity() {
            throw new Error("Could not find the input entity for PeerChannel");
          },
          async getDialogs() {
            throw dialogsBudget;
          },
        } as never,
        target,
      ),
    (error: unknown) => error === dialogsBudget && isBudgetExhaustedError(error),
  );
});

test("队列消费：resolveEntity 阶段预算不足保持 pending、RPC 超时登记退避", async () => {
  const budgetStore = new FakeStore();
  budgetStore.channels.set("ch_test", makeChannel());
  budgetStore.items.set(1, makeItem(1));
  budgetStore.items.set(2, makeItem(2));
  const budgetLogs: string[] = [];
  const budgetResult = await consumeHookQueue(
    [budgetStore.items.get(1)!, budgetStore.items.get(2)!],
    NOW + 20_000,
    makeDeps(budgetStore, async (channel) => {
      await resolveEntity(
        {
          async getEntity() {
            throw new BudgetExhaustedError(100);
          },
        } as never,
        channel.target,
      );
      return { messageId: 1 };
    }),
    budgetLogs,
  );
  assert.deepEqual(budgetResult, { sent: 0, retried: 0, failed: 0, deferred: 2 });
  assert.equal(budgetStore.items.get(1)!.status, "pending");
  assert.equal(budgetStore.items.get(1)!.attempts, 0);
  assert.equal(budgetStore.items.get(1)!.nextAttemptAt, NOW);
  assert.equal(budgetStore.items.get(2)!.status, "pending");
  assert.match(budgetLogs.join("\n"), /达到 tick 时间预算/);

  const timeoutStore = new FakeStore();
  timeoutStore.channels.set("ch_test", makeChannel());
  timeoutStore.items.set(1, makeItem(1));
  timeoutStore.items.set(2, makeItem(2));
  const timeoutResult = await consumeHookQueue(
    [timeoutStore.items.get(1)!, timeoutStore.items.get(2)!],
    NOW + 20_000,
    makeDeps(timeoutStore, async (channel) => {
      await resolveEntity(
        {
          async getEntity() {
            throw new RpcTimeoutError(300);
          },
        } as never,
        channel.target,
      );
      return { messageId: 1 };
    }),
  );
  assert.equal(timeoutResult.sent, 0);
  assert.equal(timeoutResult.retried, 1);
  assert.equal(timeoutResult.failed, 0);
  assert.equal(timeoutResult.deferred, 1);
  assert.ok(timeoutResult.connectionError instanceof RpcTimeoutError);
  assert.equal(timeoutStore.items.get(1)!.status, "pending");
  assert.equal(timeoutStore.items.get(1)!.attempts, 1);
  assert.equal(timeoutStore.items.get(1)!.nextAttemptAt, NOW + 60_000);
  assert.equal(timeoutStore.items.get(2)!.status, "pending");
  assert.equal(timeoutStore.items.get(2)!.attempts, 0);
});

test("队列消费：未登录 / 凭证失效按可用性错误退避，不标业务失败", async () => {
  for (const message of ["还没登录 Telegram", "AUTH_KEY_UNREGISTERED"]) {
    const store = new FakeStore();
    store.channels.set("ch_test", makeChannel());
    store.items.set(1, makeItem(1));
    store.items.set(2, makeItem(2));
    const logs: string[] = [];
    const result = await consumeHookQueue(
      [store.items.get(1)!, store.items.get(2)!],
      NOW + 20_000,
      makeDeps(store, async () => {
        throw new Error(message);
      }),
      logs,
    );
    assert.equal(result.sent, 0, message);
    assert.equal(result.retried, 1, message);
    assert.equal(result.failed, 0, message);
    assert.equal(result.deferred, 1, message);
    const firstRow = store.items.get(1)!;
    assert.equal(firstRow.status, "pending", message);
    assert.equal(firstRow.attempts, 1, message);
    assert.equal(firstRow.nextAttemptAt, NOW + 60_000, message);
    assert.equal(store.items.get(2)!.status, "pending", message);
    assert.equal(store.items.get(2)!.attempts, 0, message);
    assert.match(logs.join("\n"), /会话不可用，终止本批/, message);
  }
});
