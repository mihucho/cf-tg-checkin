/** Phase 3 字段闭环：normalizeTaskInput / taskToExport / taskFingerprint */
import assert from "node:assert/strict";
import { test } from "./harness.ts";
import { normalizeTaskInput, taskFingerprint, taskToExport } from "../backend/task.ts";
import { taskToCommand } from "../backend/schedule/command.ts";
import { parseTrigger } from "../backend/schedule/dsl.ts";
import type { Step, Task, TaskInput } from "../backend/types.ts";
import { stepSummary } from "../frontend/src/app/format.ts";
import { buildRetryPolicyPayload } from "../frontend/src/features/tasks/retry.ts";
import { taskDuplicateKey } from "../frontend/src/features/tasks/fingerprint.ts";

function input(patch: Partial<TaskInput> = {}): TaskInput {
  return {
    name: "任务",
    enabled: true,
    target: { kind: "user", id: "123", username: "bot", peerKind: "bot" },
    threadId: null,
    schedule: { kind: "daily", time: "09:30" },
    steps: [{ type: "text", text: "签到" }],
    successKeywords: [],
    timeoutSeconds: 30,
    stepDelaySeconds: 3,
    deleteAfterSeconds: 0,
    cleanupPrevious: false,
    source: "ui",
    ...patch,
  } as TaskInput;
}

function branch(patch: Partial<Step> = {}): Step {
  return {
    type: "branch",
    when: { contains: "已签到" },
    then: { action: "stop-ok" },
    ...patch,
  };
}

test("normalizeTaskInput：条件步骤裁剪与校验", () => {
  const normalized = normalizeTaskInput(
    input({
      steps: [
        branch({ when: { contains: "  已签到  " }, then: { action: "stop-ok" } }),
        branch({ when: { notContains: "请先关注" }, then: { action: "click", text: " 关注频道 " } }),
        branch({ when: { regex: "^签到成功\\s*\\d+$" }, then: { action: "send", text: "继续" } }),
        branch({ when: { buttonExists: "每日签到" }, then: { action: "skip-next" } }),
        branch({ when: { regex: "x" }, then: { action: "click", row: 1, column: 2 } }),
      ],
    }),
  );
  assert.equal(normalized.steps.length, 5);
  assert.deepEqual(normalized.steps[0].when, { contains: "已签到" });
  assert.deepEqual(normalized.steps[1].then, { action: "click", text: "关注频道" });
  assert.deepEqual(normalized.steps[3].then, { action: "skip-next" });
  assert.deepEqual(normalized.steps[4].then, { action: "click", row: 1, column: 2 });
});

test("normalizeTaskInput：条件步骤超 5 个 / 条件非法 / 动作非法 / 病态正则 / 缺文本都拒绝", () => {
  assert.throws(
    () => normalizeTaskInput(input({ steps: Array.from({ length: 6 }, () => branch()) })),
    /最多 5 个/,
  );
  assert.throws(
    () => normalizeTaskInput(input({ steps: [branch({ when: { contains: "a", regex: "b" } })] })),
    /有且只有一个条件/,
  );
  assert.throws(
    () => normalizeTaskInput(input({ steps: [branch({ when: {} })] })),
    /有且只有一个条件/,
  );
  assert.throws(
    () => normalizeTaskInput(input({ steps: [branch({ then: { action: "boom" as never } })] })),
    /动作必须是/,
  );
  assert.throws(
    () => normalizeTaskInput(input({ steps: [branch({ when: { regex: "(a+)+" } })] })),
    /正则不合法/,
  );
  assert.throws(
    () => normalizeTaskInput(input({ steps: [branch({ when: { regex: "a".repeat(201) } })] })),
    /正则不合法/,
  );
  assert.throws(
    () => normalizeTaskInput(input({ steps: [branch({ then: { action: "click" } })] })),
    /click 动作需要/,
  );
  assert.throws(
    () => normalizeTaskInput(input({ steps: [branch({ then: { action: "send", text: " " } })] })),
    /send 动作需要/,
  );
});

test("normalizeTaskInput：retryPolicy 规范化，旧 autoRetry 仅由服务端迁移生成 allowSideEffectRetry=true，伪造来源无效", () => {
  const legacy = normalizeTaskInput(input({ autoRetry: true }));
  assert.equal(legacy.autoRetry, true);
  assert.deepEqual(legacy.retryPolicy, {
    maxAttempts: 2,
    backoffMinutes: [0],
    retryOn: ["any"],
    allowSideEffectRetry: true,
  });
  assert.equal("retryPolicySource" in legacy, false, "不再存在可伪造的来源字段");

  const explicit = normalizeTaskInput(
    input({
      autoRetry: true,
      retryPolicy: {
        maxAttempts: 99,
        backoffMinutes: [-5, 0, 5, 99999],
        retryOn: ["timeout", "timeout", "bad", "busy"],
      },
    }),
  );
  assert.deepEqual(explicit.retryPolicy, {
    maxAttempts: 10,
    backoffMinutes: [0, 5, 1440],
    retryOn: ["timeout", "busy"],
    allowSideEffectRetry: false,
  });
  const explicitLegacyShape = normalizeTaskInput(
    input({ retryPolicy: { maxAttempts: 2, backoffMinutes: [0], retryOn: ["any"] } }),
  );
  assert.equal(explicitLegacyShape.retryPolicy?.allowSideEffectRetry, false, "显式策略默认不拦副作用");
  const forged = normalizeTaskInput(
    input({
      autoRetry: true,
      retryPolicy: { maxAttempts: 2, backoffMinutes: [0], retryOn: ["any"] },
      retryPolicySource: "legacy",
    }),
  );
  assert.equal(forged.retryPolicy?.allowSideEffectRetry, false, "伪造 retryPolicySource 不影响行为");
  assert.equal("retryPolicySource" in forged, false);
  const forgedTrue = normalizeTaskInput(
    input({
      retryPolicy: { maxAttempts: 2, backoffMinutes: [0], retryOn: ["any"], allowSideEffectRetry: true },
      retryPolicySource: "explicit",
    }),
  );
  assert.equal(forgedTrue.retryPolicy?.allowSideEffectRetry, true, "行为只取决于显式可执行字段");
  const none = normalizeTaskInput(input());
  assert.equal(none.retryPolicy, undefined);
  assert.equal(none.autoRetry, false);
  const cleared = normalizeTaskInput(input({ autoRetry: true, retryPolicy: null }));
  assert.equal(cleared.retryPolicy, undefined, "显式 null 清除策略，不再映射旧开关");
  assert.equal(cleared.autoRetry, false);
});

test("taskToExport：保留条件步骤与重试策略（含 allowSideEffectRetry），旧 autoRetry 导出仍兼容", () => {
  const steps: Step[] = [{ type: "text", text: "签到" }, branch()];
  const task = {
    ...normalizeTaskInput(
      input({
        steps,
        retryPolicy: {
          maxAttempts: 3,
          backoffMinutes: [5, 15, 45],
          retryOn: ["timeout", "no-reply"],
          allowSideEffectRetry: true,
        },
      }),
    ),
    id: 1,
    nextRunAt: 123,
    lastRunAt: 456,
    lastResult: "ok",
    lastMessage: "x",
    createdAt: 1,
    updatedAt: 2,
    retryAt: 999,
    retryAttempt: 2,
    retryDay: "2026-10-24",
    retryCountDay: 3,
  } as Task;
  const exported = taskToExport(task);
  assert.deepEqual(exported.steps, steps);
  assert.deepEqual(exported.retryPolicy, {
    maxAttempts: 3,
    backoffMinutes: [5, 15, 45],
    retryOn: ["timeout", "no-reply"],
    allowSideEffectRetry: true,
  });
  assert.equal("retryAt" in exported, false, "运行态字段不进导出");
  assert.equal("retryAttempt" in exported, false);
  assert.equal("nextRunAt" in exported, false);

  const legacy = taskToExport(
    normalizeTaskInput(input({ autoRetry: true, steps: [{ type: "text", text: "签到" }] })) as Task,
  );
  assert.equal(legacy.autoRetry, true);
  assert.deepEqual(legacy.retryPolicy, {
    maxAttempts: 2,
    backoffMinutes: [0],
    retryOn: ["any"],
    allowSideEffectRetry: true,
  });
});

test("taskFingerprint：重试策略（含 allowSideEffectRetry）属于可执行字段，相同行为才判重复", () => {
  const base = {
    target: { kind: "user" as const, id: "1", username: "bot" },
    schedule: { kind: "daily" as const, time: "09:30" },
    steps: [{ type: "text" as const, text: "签到" }],
    threadId: null,
  };
  const withPolicy = {
    ...base,
    retryPolicy: { maxAttempts: 3, backoffMinutes: [5, 15, 45], retryOn: ["timeout" as const] },
  };
  assert.notEqual(taskFingerprint(base), taskFingerprint(withPolicy));
  assert.equal(
    taskFingerprint(withPolicy),
    taskFingerprint({ ...withPolicy, retryPolicy: { maxAttempts: 3, backoffMinutes: [5, 15, 45], retryOn: ["timeout"] } }),
  );
  assert.notEqual(taskFingerprint(base), taskFingerprint({ ...base, autoRetry: true }));
  assert.equal(
    taskFingerprint({ ...base, autoRetry: true }),
    taskFingerprint({
      ...base,
      retryPolicy: { maxAttempts: 2, backoffMinutes: [0], retryOn: ["any"], allowSideEffectRetry: true },
    }),
    "旧开关映射与显式等价行为指纹一致",
  );
  assert.notEqual(
    taskFingerprint({ ...base, autoRetry: true }),
    taskFingerprint({ ...base, retryPolicy: { maxAttempts: 2, backoffMinutes: [0], retryOn: ["any"] } }),
    "同数值但 allowSideEffectRetry 不同（行为不同）指纹不同",
  );
  assert.notEqual(
    taskFingerprint(base),
    taskFingerprint({
      ...base,
      steps: [{ type: "branch", when: { contains: "已签到" }, then: { action: "stop-ok" } }],
    }),
  );
});

test("前端重复任务指纹：与后端一致，extractRules / retryPolicy 不同不算重复、相同算重复", () => {
  const base = {
    name: "重复检测",
    target: { kind: "user" as const, id: "1", username: "bot" },
    schedule: { kind: "daily" as const, time: "09:30" },
    steps: [{ type: "text" as const, text: "签到" }],
    threadId: null,
    extractRules: [{ id: "r1", name: "积分", kind: "number", pattern: "积分(\\d+)", unit: "分" }],
    retryPolicy: { maxAttempts: 3, backoffMinutes: [5, 15], retryOn: ["timeout"], allowSideEffectRetry: false },
  };
  const key = taskDuplicateKey(base);
  assert.equal(key, `${taskFingerprint(base)}|${base.name}`, "前端 key 必须与后端 fingerprint + name 一致");

  // extractRules：可执行字段不同算不同任务；id / unit 等附属配置不同不影响
  assert.notEqual(
    key,
    taskDuplicateKey({ ...base, extractRules: [{ ...base.extractRules[0], pattern: "积分(\\d+)\\s" }] }),
  );
  assert.notEqual(
    key,
    taskDuplicateKey({ ...base, extractRules: [{ ...base.extractRules[0], name: "点数" }] }),
  );
  assert.notEqual(
    key,
    taskDuplicateKey({ ...base, extractRules: [{ ...base.extractRules[0], kind: "text" }] }),
  );
  assert.equal(
    key,
    taskDuplicateKey({ ...base, extractRules: [{ ...base.extractRules[0], id: "r2", unit: "点" }] }),
  );
  assert.notEqual(key, taskDuplicateKey({ ...base, extractRules: [] }));

  // retryPolicy：实际行为不同算不同任务；归一化后等价算相同任务
  assert.notEqual(
    key,
    taskDuplicateKey({ ...base, retryPolicy: { ...base.retryPolicy, allowSideEffectRetry: true } }),
  );
  assert.notEqual(key, taskDuplicateKey({ ...base, retryPolicy: { ...base.retryPolicy, maxAttempts: 4 } }));
  assert.equal(
    key,
    taskDuplicateKey({
      ...base,
      retryPolicy: {
        maxAttempts: 3,
        backoffMinutes: [5, 15, -1],
        retryOn: ["timeout", "timeout", "bad"],
        allowSideEffectRetry: false,
      },
    }),
  );
  // 旧 autoRetry 映射等价策略：与显式同行为相同；allowSideEffectRetry 不同则不同
  const legacyKey = taskDuplicateKey({ ...base, retryPolicy: undefined, autoRetry: true });
  assert.equal(
    legacyKey,
    taskDuplicateKey({
      ...base,
      retryPolicy: { maxAttempts: 2, backoffMinutes: [0], retryOn: ["any"], allowSideEffectRetry: true },
      autoRetry: false,
    }),
  );
  assert.notEqual(
    legacyKey,
    taskDuplicateKey({
      ...base,
      retryPolicy: { maxAttempts: 2, backoffMinutes: [0], retryOn: ["any"], allowSideEffectRetry: false },
    }),
  );
  assert.notEqual(key, taskDuplicateKey({ ...base, name: "另一个任务" }));
});

test("触发解析 → 归一化：条件步骤与重试策略写入任务输入", () => {
  const parsed = parseTrigger(
    "tg 9.30 签到 @bot if:contains=已签到 stop-ok if:button=每日签到 skip #retry:3@5,15,45:timeout,busy",
    { allowMissingTarget: true },
  );
  assert.equal(parsed.ok, true, parsed.ok ? "" : parsed.error);
  if (!parsed.ok || !parsed.result.task) return;
  const normalized = normalizeTaskInput(parsed.result.task);
  assert.equal(normalized.steps.length, 3);
  assert.deepEqual(normalized.steps[1], {
    type: "branch",
    when: { contains: "已签到" },
    then: { action: "stop-ok" },
  });
  assert.deepEqual(normalized.steps[2], {
    type: "branch",
    when: { buttonExists: "每日签到" },
    then: { action: "skip-next" },
  });
  assert.deepEqual(normalized.retryPolicy, {
    maxAttempts: 3,
    backoffMinutes: [5, 15, 45],
    retryOn: ["timeout", "busy"],
    allowSideEffectRetry: false,
  });
  const command = taskToCommand(normalized, "tg");
  assert.ok(command.includes("if:contains=已签到 stop-ok"));
  assert.ok(command.includes("if:button=每日签到 skip"));
  assert.ok(command.includes("#retry:3@5,15,45:timeout,busy"));
});

test("normalizeTaskInput：普通 click 与条件 click 统一坐标上限 0–99", () => {
  const normalized = normalizeTaskInput(
    input({
      steps: [
        { type: "click", row: 99, column: 50 },
        { type: "branch", when: { contains: "x" }, then: { action: "click", row: 80, column: 99 } },
      ],
    }),
  );
  assert.equal((normalized.steps[0] as { row?: number }).row, 99);
  assert.equal((normalized.steps[0] as { column?: number }).column, 50);
  assert.equal((normalized.steps[1] as { then?: { row?: number; column?: number } }).then?.row, 80);
  assert.equal((normalized.steps[1] as { then?: { row?: number; column?: number } }).then?.column, 99);

  const clamped = normalizeTaskInput(
    input({
      steps: [
        { type: "click", row: 150, column: -5 },
        { type: "branch", when: { contains: "x" }, then: { action: "click", row: 200, column: 100 } },
      ],
    }),
  );
  assert.equal((clamped.steps[0] as { row?: number }).row, 99);
  assert.equal((clamped.steps[0] as { column?: number }).column, 0);
  assert.equal((clamped.steps[1] as { then?: { row?: number; column?: number } }).then?.row, 99);
  assert.equal((clamped.steps[1] as { then?: { row?: number; column?: number } }).then?.column, 99);
});

test("TaskEditor 重试策略载荷：关闭时显式返回 null（JSON 保留字段），开启时生成策略", () => {
  const base = {
    retryEnabled: false,
    retryMaxAttempts: 3,
    retryBackoff: "5, 15",
    retryOn: ["timeout", "busy"],
    retryAllowSideEffect: false,
  };
  const disabled = buildRetryPolicyPayload(base);
  assert.equal(disabled, null);
  const wire = JSON.parse(JSON.stringify({ autoRetry: false, retryPolicy: disabled })) as Record<string, unknown>;
  assert.equal("retryPolicy" in wire, true, "关闭重试也必须发送 retryPolicy 字段");
  assert.equal(wire.retryPolicy, null);

  const enabled = buildRetryPolicyPayload({ ...base, retryEnabled: true, retryAllowSideEffect: true });
  assert.deepEqual(enabled, {
    maxAttempts: 3,
    backoffMinutes: [5, 15],
    retryOn: ["timeout", "busy"],
    allowSideEffectRetry: true,
  });
});

test("format.stepSummary：分支坐标点击无文本时输出行列位置，不出现空点击", () => {
  const step = branch({ when: { contains: "请点" }, then: { action: "click", row: 1, column: 2 } });
  assert.equal(stepSummary(step), "如果回复包含「请点」就点击 [1,2]");
  const textStep = branch({ when: { contains: "请点" }, then: { action: "click", text: "签到" } });
  assert.equal(stepSummary(textStep), "如果回复包含「请点」就点击「签到」");
});
