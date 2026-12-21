/** 入站 Webhook 存储与 Agent 编排：失败记录去重、已受理计数、无会话 tick、删除/轮换并发语义 */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "./harness.ts";
import { TgAgent } from "../backend/agent.ts";
import { Store } from "../backend/db.ts";
import { serializeHookQueuePayload } from "../backend/gateway.ts";
import type { HookChannelRecord } from "../backend/gateway.ts";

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

function makeHookChannel(id = "ch_test"): HookChannelRecord {
  return {
    id,
    name: "测试通道",
    target: { kind: "user", id: "example_bot", username: "example_bot" },
    threadId: null,
    template: "",
    enabled: true,
    ratePerMinute: 10,
    ratePerDay: 200,
    tokenHash: "a".repeat(64),
    hmacSecret: null,
    createdAt: 1_800_000_000_000,
    lastUsedAt: null,
  };
}

function setupAgent() {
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
  store.saveSettings({
    triggerEnabled: false,
    notifyEvents: [],
    notifyOnFailure: false,
    timezone: 8,
    pollSeconds: 3600,
  });
  return { agent, store };
}

test("Store：同内容 60 秒去重忽略 failed 记录，保留 pending / sent", () => {
  const store = new Store(new MemorySqlStorage() as never);
  const channel = store.createHookChannel(makeHookChannel());
  const now = 1_800_000_000_000;
  const payload = serializeHookQueuePayload("同样内容");
  const failedId = store.insertHookQueue({
    channelId: channel.id,
    idempotencyKey: null,
    payload,
    contentHash: "hash-same",
    now,
  });
  store.markHookFailed(failedId, 1, "修正前失败");
  assert.equal(store.findRecentHookQueueByContentHash(channel.id, "hash-same", now - 60_000), null);

  const pendingId = store.insertHookQueue({
    channelId: channel.id,
    idempotencyKey: null,
    payload,
    contentHash: "hash-same",
    now: now + 1_000,
  });
  const recentPending = store.findRecentHookQueueByContentHash(channel.id, "hash-same", now - 60_000);
  assert.equal(recentPending?.id, pendingId);
  assert.equal(recentPending?.status, "pending");

  store.markHookSent(pendingId, now + 2_000);
  const recentSent = store.findRecentHookQueueByContentHash(channel.id, "hash-same", now - 60_000);
  assert.equal(recentSent?.id, pendingId);
  assert.equal(recentSent?.status, "sent");

  const failedAgainId = store.insertHookQueue({
    channelId: channel.id,
    idempotencyKey: null,
    payload,
    contentHash: "hash-same",
    now: now + 3_000,
  });
  store.markHookFailed(failedAgainId, 1, "再次失败");
  const afterSent = store.findRecentHookQueueByContentHash(channel.id, "hash-same", now - 60_000);
  assert.equal(afterSent?.id, pendingId, "仍有 sent 记录时去重命中 sent");
});

test("Store：今日已受理计数按 created_at 统计 pending / sent / failed（与每日限额口径一致）", () => {
  const store = new Store(new MemorySqlStorage() as never);
  const channel = store.createHookChannel(makeHookChannel());
  const dayStart = 1_800_000_000_000;
  const payload = serializeHookQueuePayload("消息");
  const ids = [
    store.insertHookQueue({ channelId: channel.id, idempotencyKey: null, payload, contentHash: "a", now: dayStart - 1 }),
    store.insertHookQueue({ channelId: channel.id, idempotencyKey: null, payload, contentHash: "b", now: dayStart }),
    store.insertHookQueue({ channelId: channel.id, idempotencyKey: null, payload, contentHash: "c", now: dayStart + 1 }),
    store.insertHookQueue({ channelId: channel.id, idempotencyKey: null, payload, contentHash: "d", now: dayStart + 2 }),
  ];
  store.markHookSent(ids[1], dayStart + 10);
  store.markHookFailed(ids[3], 1, "失败");
  assert.equal(store.countHookAcceptedSince(channel.id, dayStart), 3);
});

test("Agent tick：无会话 / 未配置凭证时队列项保持 pending 并按可用性错误退避", async () => {
  const { agent, store } = setupAgent();
  const channel = store.createHookChannel(makeHookChannel());
  store.setKv("account:creds", JSON.stringify({ apiId: 12345, apiHash: "hash" }));
  const now = Date.now();
  const noSessionId = store.insertHookQueue({
    channelId: channel.id,
    idempotencyKey: null,
    payload: serializeHookQueuePayload("无会话"),
    contentHash: "hash-a",
    now,
  });
  const tickRes = await agent.fetch(new Request("http://do/tick", { method: "POST" }));
  assert.equal(tickRes.status, 200);
  const noSession = store.getHookQueue(noSessionId)!;
  assert.equal(noSession.status, "pending");
  assert.equal(noSession.attempts, 1);
  assert.ok(noSession.nextAttemptAt >= now + 60_000 && noSession.nextAttemptAt <= Date.now() + 60_000);
  assert.match(noSession.error ?? "", /还没登录/);

  store.deleteKv("account:creds");
  const noCredsId = store.insertHookQueue({
    channelId: channel.id,
    idempotencyKey: null,
    payload: serializeHookQueuePayload("无凭证"),
    contentHash: "hash-b",
    now: Date.now(),
  });
  const tickRes2 = await agent.fetch(new Request("http://do/tick", { method: "POST" }));
  assert.equal(tickRes2.status, 200);
  const noCreds = store.getHookQueue(noCredsId)!;
  assert.equal(noCreds.status, "pending");
  assert.equal(noCreds.attempts, 1);
  assert.ok(noCreds.nextAttemptAt >= Date.now() + 55_000);
  assert.match(noCreds.error ?? "", /apiId|apiHash|apiId \/ apiHash/);
});

test("Agent：并发删除通道只成功一次并只写一条日志，删除后轮换返回 404", async () => {
  const { agent, store } = setupAgent();
  const channel = store.createHookChannel(makeHookChannel("ch_delete"));
  const del = () => agent.fetch(new Request(`http://do/hooks/${channel.id}`, { method: "DELETE" }));
  const results = await Promise.all([del(), del()]);
  const statuses = results.map((res) => res.status).sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 404]);
  const deleteLogs = store.listLogs({ limit: 50 }).filter((log) => log.message === "已删除 Webhook 通道「测试通道」");
  assert.equal(deleteLogs.length, 1);

  const rotate = await agent.fetch(new Request(`http://do/hooks/${channel.id}/rotate`, { method: "POST" }));
  assert.equal(rotate.status, 404);
  const rotateLogs = store.listLogs({ limit: 50 }).filter((log) => log.message.includes("已轮换 Webhook 通道"));
  assert.equal(rotateLogs.length, 0);
});
