/** 重试独立列与到期查询（真实 Store + 内存 SQLite） */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "./harness.ts";
import { Store } from "../backend/db.ts";
import { normalizeTaskInput } from "../backend/task.ts";
import { LEGACY_AUTO_RETRY_POLICY } from "../backend/flow.ts";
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

function makeInput(over: Partial<TaskInput> = {}): TaskInput {
  return normalizeTaskInput({
    name: "重试测试",
    enabled: true,
    target: { kind: "user", id: "bot", username: "bot", peerKind: "bot" },
    threadId: null,
    schedule: { kind: "daily", time: "09:30" },
    steps: [{ type: "text", text: "签到" }],
    successKeywords: [],
    timeoutSeconds: 30,
    stepDelaySeconds: 3,
    deleteAfterSeconds: 0,
    cleanupPrevious: false,
    source: "ui",
    ...over,
  } as TaskInput);
}

function makeStore(): { storage: MemorySqlStorage; store: Store } {
  const storage = new MemorySqlStorage();
  return { storage, store: new Store(storage as never) };
}

test("Store：tasks 表具备重试列，schema 初始化幂等", () => {
  const first = makeStore();
  new Store(first.storage as never);
  const columns = first.storage.db.prepare("PRAGMA table_info(tasks)").all() as Array<{ name: string }>;
  const names = new Set(columns.map((item) => item.name));
  for (const name of ["retry_policy", "retry_at", "retry_attempt", "retry_day", "retry_count_day"]) {
    assert.equal(names.has(name), true, `缺少列 ${name}`);
  }
});

test("Store：重试策略落库，旧 autoRetry=true 读取时映射为等价策略", () => {
  const { store } = makeStore();
  const now = 1_000_000;
  const policy = {
    maxAttempts: 4,
    backoffMinutes: [5, 15],
    retryOn: ["timeout", "busy"] as const,
    allowSideEffectRetry: false,
  };
  const created = store.createTask(
    makeInput({ retryPolicy: { ...policy, retryOn: [...policy.retryOn] } }),
    now,
    now + 1000,
  );
  assert.deepEqual(created.retryPolicy, policy);
  assert.equal("retryPolicySource" in created, false);
  assert.equal(created.retryAt, null);
  assert.equal(created.retryAttempt, 0);
  assert.equal(created.retryDay, null);
  assert.equal(created.retryCountDay, 0);

  const legacyInput = makeInput({ autoRetry: true });
  delete (legacyInput as { retryPolicy?: unknown }).retryPolicy;
  const legacy = store.createTask(legacyInput, now, now + 1000);
  assert.equal(legacy.autoRetry, true);
  assert.deepEqual(legacy.retryPolicy, LEGACY_AUTO_RETRY_POLICY);
  assert.equal(legacy.retryPolicy?.allowSideEffectRetry, true);
});

test("Store：dueTasks 排除待重试任务，dueRetries 独立查询与 earliestRetryAt", () => {
  const { store } = makeStore();
  const now = 10_000_000;
  const normal = store.createTask(makeInput({ name: "普通到期" }), now, now - 100);
  const retrying = store.createTask(makeInput({ name: "待重试" }), now, now - 100);
  const futureRetry = store.createTask(makeInput({ name: "未到重试" }), now, now + 100_000);

  store.setRetryState(
    retrying.id,
    { retryAt: now - 50, retryAttempt: 1, retryDay: "2026-10-24", retryCountDay: 1 },
    now,
  );
  store.setRetryState(
    futureRetry.id,
    { retryAt: now + 60_000, retryAttempt: 1, retryDay: "2026-10-24", retryCountDay: 1 },
    now,
  );

  assert.deepEqual(
    store.dueTasks(now).map((task) => task.id),
    [normal.id],
  );
  assert.deepEqual(
    store.dueRetries(now).map((task) => task.id),
    [retrying.id],
  );
  assert.equal(store.earliestRetryAt(), now - 50);

  const loaded = store.getTask(retrying.id)!;
  assert.equal(loaded.retryAt, now - 50);
  assert.equal(loaded.retryAttempt, 1);
  assert.equal(loaded.retryDay, "2026-10-24");
  assert.equal(loaded.retryCountDay, 1);

  // 任务停用后不参与 dueRetries 与 earliestRetryAt
  store.updateTask(retrying.id, { enabled: false }, now);
  assert.deepEqual(store.dueRetries(now), []);
  assert.equal(store.earliestRetryAt(), now + 60_000);
  // 待重试任务的旧 next_run_at 不参与 earliestNextRun（否则 alarm 会按过期时间每 5 秒唤醒）
  assert.equal(store.earliestNextRun(), now - 100, "只有普通到期任务参与 earliestNextRun");
  store.setRetryState(
    normal.id,
    { retryAt: now + 120_000, retryAttempt: 1, retryDay: "2026-10-24", retryCountDay: 1 },
    now,
  );
  assert.equal(store.earliestNextRun(), null, "待重试任务全部排除，不报告过期 next_run_at");
  const scheduled = store.createTask(makeInput({ name: "后续普通调度" }), now, now + 200_000);
  assert.equal(store.earliestNextRun(), now + 200_000, "取下一个非重试任务");
  store.updateTask(scheduled.id, { enabled: false }, now);
  assert.equal(store.earliestNextRun(), null, "停用后没有可报告的下一次普通调度");
});

test("Store：clearRetryPending 保留每日计数，clearRetryAll 全清", () => {
  const { store } = makeStore();
  const now = 5_000_000;
  const task = store.createTask(makeInput(), now, now + 1000);
  store.setRetryState(
    task.id,
    { retryAt: now + 1000, retryAttempt: 2, retryDay: "2026-10-24", retryCountDay: 3 },
    now,
  );
  store.clearRetryPending(task.id, now + 10);
  const pendingCleared = store.getTask(task.id)!;
  assert.equal(pendingCleared.retryAt, null);
  assert.equal(pendingCleared.retryAttempt, 0);
  assert.equal(pendingCleared.retryDay, "2026-10-24");
  assert.equal(pendingCleared.retryCountDay, 3);

  store.clearRetryAll(task.id, now + 20);
  const allCleared = store.getTask(task.id)!;
  assert.equal(allCleared.retryAt, null);
  assert.equal(allCleared.retryAttempt, 0);
  assert.equal(allCleared.retryDay, null);
  assert.equal(allCleared.retryCountDay, 0);
});

test("Store：createTask → findDuplicateTask 生产链路按可执行重试策略去重", () => {
  const { store } = makeStore();
  const now = 9_000_000;
  const base = makeInput();
  const created = store.createTask(base, now, now + 1000);
  assert.equal(store.findDuplicateTask(base)?.id, created.id);

  const legacy = makeInput({ autoRetry: true });
  assert.equal(store.findDuplicateTask(legacy), null, "重试策略不同不判重复");
  const createdLegacy = store.createTask(legacy, now, now + 1000);
  assert.equal(store.findDuplicateTask(legacy)?.id, createdLegacy.id);

  const explicitSame = makeInput({
    retryPolicy: { maxAttempts: 2, backoffMinutes: [0], retryOn: ["any"] },
  });
  assert.equal(
    store.findDuplicateTask(explicitSame),
    null,
    "同数值但 allowSideEffectRetry=false 与旧开关行为不同，不判重复",
  );

  const explicitSameBehavior = makeInput({
    retryPolicy: { maxAttempts: 2, backoffMinutes: [0], retryOn: ["any"], allowSideEffectRetry: true },
  });
  assert.equal(
    store.findDuplicateTask(explicitSameBehavior)?.id,
    createdLegacy.id,
    "行为一致的显式策略与旧开关映射按重复命中",
  );
});

test("Store：findDuplicateTask 不比较 extractRules；重复命中后可通过 updateTask 更新规则", () => {
  const { store } = makeStore();
  const now = 9_000_000;
  const oldRules = [{ name: "积分", kind: "number" as const, pattern: "积分：(\\d+)", unit: "分" }];
  const created = store.createTask(makeInput({ extractRules: oldRules }), now, now + 1000);
  const newRules = [{ name: "余额", kind: "number" as const, pattern: "余额：(\\d+)" }];
  assert.equal(
    store.findDuplicateTask(makeInput({ extractRules: newRules }))?.id,
    created.id,
    "提取规则不同仍视为同一任务",
  );
  const updated = store.updateTask(created.id, { extractRules: newRules }, now + 1)!;
  assert.equal(updated.extractRules?.[0].name, "余额");
  assert.equal(updated.extractRules?.[0].pattern, "余额：(\\d+)");
  assert.equal(store.getTask(created.id)?.extractRules?.[0].name, "余额");
});

test("Store：只改其它字段不丢重试状态；停用/重新启用清空重试链；显式 undefined 清 retryPolicy", () => {
  const { store } = makeStore();
  const now = 8_000_000;
  const task = store.createTask(
    makeInput({ retryPolicy: { maxAttempts: 3, backoffMinutes: [5], retryOn: ["timeout"] } }),
    now,
    now + 1000,
  );
  store.setRetryState(
    task.id,
    { retryAt: now + 5000, retryAttempt: 1, retryDay: "2026-10-24", retryCountDay: 1 },
    now,
  );
  const patched = store.updateTask(task.id, { name: "仅改名字" }, now + 1)!;
  assert.equal(patched.retryAt, now + 5000);
  assert.equal(patched.retryAttempt, 1);
  assert.equal(patched.retryDay, "2026-10-24");
  assert.equal(patched.retryCountDay, 1);
  assert.equal(patched.retryPolicy?.maxAttempts, 3);

  const disabled = store.updateTask(task.id, { enabled: false }, now + 2)!;
  assert.equal(disabled.retryAt, null, "停用应清掉待重试时间");
  assert.equal(disabled.retryAttempt, 0);
  assert.equal(disabled.retryDay, "2026-10-24", "保留当日已发起次数");
  assert.equal(disabled.retryCountDay, 1);
  assert.equal(disabled.retryPolicy?.maxAttempts, 3, "停用不应清掉重试策略配置");

  // 模拟停用期间残留旧 retry_at：重新启用也必须清掉，不能复活
  store.setRetryState(
    task.id,
    { retryAt: now + 9000, retryAttempt: 2, retryDay: "2026-10-24", retryCountDay: 4 },
    now + 3,
  );
  const reenabled = store.updateTask(task.id, { enabled: true }, now + 4)!;
  assert.equal(reenabled.retryAt, null);
  assert.equal(reenabled.retryAttempt, 0);
  assert.equal(reenabled.retryDay, "2026-10-24");
  assert.equal(reenabled.retryCountDay, 4);

  const cleared = store.updateTask(task.id, { retryPolicy: undefined, autoRetry: false }, now + 5)!;
  assert.equal(cleared.retryPolicy, undefined);
});
