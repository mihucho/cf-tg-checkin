/** Phase 3 纯函数：条件判定矩阵、失败分类、重试策略与到期合并 */
import assert from "node:assert/strict";
import { test } from "./harness.ts";
import {
  DEFAULT_RETRY_ON,
  DAILY_RETRY_LIMIT,
  backoffForAttempt,
  classifyFailureMessage,
  classifyReplyFailure,
  decideRetry,
  defaultPolicy,
  describeBranchAction,
  describeBranchCondition,
  evaluateBranch,
  failureKindLabel,
  hasIdempotencyGuard,
  isBusyText,
  legacyPolicy,
  localDayKey,
  mergeDueTasks,
  normalizeRetryPolicy,
  resolveRetryPolicy,
  validateBranchRegex,
} from "../backend/flow.ts";
import type { RetryPolicy, Step } from "../backend/types.ts";
import { makeTask } from "./fixtures.ts";

const NOW = Date.UTC(2026, 9, 24, 2, 0, 0); // 2026-10-24 10:00 (+08)

function branchStep(
  when: Step["when"],
  action: NonNullable<Step["then"]>["action"],
  extra: Partial<NonNullable<Step["then"]>> = {},
): Step {
  return { type: "branch", when, then: { action, ...extra } };
}

/* ---------- 条件判定矩阵 ---------- */

test("evaluateBranch：contains / notContains / regex / buttonExists 命中与不命中", () => {
  const ctx = { replyText: "签到成功！第3天", buttons: ["每日签到", "👤 个人中心"] };

  const containsHit = evaluateBranch(branchStep({ contains: "已签到" }, "stop-ok"), ctx);
  assert.equal(containsHit.matched, false);
  assert.equal(containsHit.conditionLabel.includes("回复包含"), true);
  assert.equal(containsHit.actionLabel, "判成功并停止");

  const containsOk = evaluateBranch(branchStep({ contains: "签到成功" }, "stop-ok"), ctx);
  assert.equal(containsOk.matched, true);

  assert.equal(evaluateBranch(branchStep({ notContains: "已签到" }, "stop-ok"), ctx).matched, true);
  assert.equal(evaluateBranch(branchStep({ notContains: "签到成功" }, "stop-ok"), ctx).matched, false);

  assert.equal(evaluateBranch(branchStep({ regex: "^签到成功.*第\\d+天$" }, "stop-ok"), ctx).matched, true);
  assert.equal(evaluateBranch(branchStep({ regex: "^失败" }, "stop-ok"), ctx).matched, false);
  assert.equal(
    evaluateBranch(branchStep({ regex: "成功 " }, "stop-ok"), { replyText: "成功", buttons: [] }).matched,
    false,
    "正则尾随空格不能被 trim 掉",
  );
  assert.equal(
    evaluateBranch(branchStep({ regex: "成功 " }, "stop-ok"), { replyText: "成功 ", buttons: [] }).matched,
    true,
  );

  assert.equal(evaluateBranch(branchStep({ buttonExists: "每日签到" }, "skip-next"), ctx).matched, true);
  assert.equal(evaluateBranch(branchStep({ buttonExists: "个人中心" }, "skip-next"), ctx).matched, true);
  assert.equal(evaluateBranch(branchStep({ buttonExists: "不存在的按钮" }, "skip-next"), ctx).matched, false);
});

test("evaluateBranch：无上一步回复时文本条件一律不命中，buttonExists 只看当前按钮", () => {
  const noReply = { replyText: null, buttons: [] as string[] };
  for (const when of [{ contains: "a" }, { notContains: "a" }, { regex: "a" }] as Step["when"][]) {
    const result = evaluateBranch(branchStep(when, "stop-ok"), noReply);
    assert.equal(result.matched, false, JSON.stringify(when));
    assert.equal(result.reason, "没有上一步回复");
  }
  const buttonNoReply = evaluateBranch(branchStep({ buttonExists: "签到" }, "skip-next"), {
    replyText: null,
    buttons: ["签到"],
  });
  assert.equal(buttonNoReply.matched, true);
  const buttonNone = evaluateBranch(branchStep({ buttonExists: "签到" }, "skip-next"), noReply);
  assert.equal(buttonNone.matched, false);
  assert.equal(buttonNone.reason, "没有当前按钮");
});

test("evaluateBranch：非法正则按不命中处理；描述文案完整", () => {
  const result = evaluateBranch(branchStep({ regex: "([" }, "stop-ok"), {
    replyText: "x",
    buttons: [],
  });
  assert.equal(result.matched, false);
  assert.equal(result.reason, "正则无效");
  assert.equal(describeBranchCondition({ regex: "^x" }), "回复匹配正则「^x」");
  assert.equal(describeBranchAction({ action: "click", text: "关注" }), "点击「关注」后继续");
  assert.equal(describeBranchAction({ action: "click", row: 1, column: 2 }), "点击 [1,2] 后继续");
  assert.equal(describeBranchAction({ action: "send", text: "口令" }), "发送「口令」后继续");
  assert.equal(describeBranchAction({ action: "retry-task" }), "稍后重试整任务");
  assert.equal(describeBranchAction({ action: "skip-next" }), "跳过下一步");
});

test("validateBranchRegex：不要求捕获组，但拒绝嵌套量词与过长正则", () => {
  assert.equal(validateBranchRegex("^已签到").ok, true);
  const nested = validateBranchRegex("(a+)+");
  assert.equal(nested.ok, false);
  assert.match(nested.ok ? "" : nested.error, /嵌套量词/);
  assert.equal(validateBranchRegex("a".repeat(201)).ok, false);
});

/* ---------- 失败分类 ---------- */

test("classifyFailureMessage：timeout / no-reply / button-missing / busy / rejected / auth / config", () => {
  assert.equal(classifyFailureMessage("读取最新消息失败，无法建立执行基线"), "timeout");
  assert.equal(classifyFailureMessage("Rpc timed out after 500ms"), "timeout");
  assert.equal(classifyFailureMessage("tick budget exhausted before RPC (remaining 10ms)"), "timeout");
  assert.equal(classifyFailureMessage("步骤1 没有等到带按钮的消息"), "button-missing");
  assert.equal(classifyFailureMessage("步骤2 没找到按钮「签到」"), "button-missing");
  assert.equal(classifyFailureMessage("FLOOD_WAIT_30"), "busy");
  assert.equal(classifyFailureMessage("回复：太频繁，请稍后再试"), "busy");
  assert.equal(classifyFailureMessage("AUTH_KEY_UNREGISTERED"), "auth");
  assert.equal(classifyFailureMessage("会话已失效，请重新登录"), "auth");
  assert.equal(classifyFailureMessage("无法解析目标「@x」"), "config");
  assert.equal(classifyFailureMessage("步骤1 内容为空，跳过"), "config");
  assert.equal(classifyFailureMessage("CHAT_WRITE_FORBIDDEN"), "rejected");
  assert.equal(classifyFailureMessage("活动已结束"), "rejected");
});

test("classifyReplyFailure / isBusyText：繁忙文案优先归类 busy", () => {
  assert.equal(isBusyText("系统繁忙，请稍后再试"), true);
  assert.equal(isBusyText("稍后再试"), true);
  assert.equal(isBusyText("已签到"), false);
  assert.equal(classifyReplyFailure(["太频繁，请稍后再试"]), "busy");
  assert.equal(classifyReplyFailure(["活动已结束"]), "rejected");
  assert.equal(classifyReplyFailure([]), "rejected");
  assert.equal(failureKindLabel("no-reply"), "无回复");
});

/* ---------- 重试策略规范化 / 映射 ---------- */

test("normalizeRetryPolicy：上限收敛、非法值过滤、any 独占、allowSideEffectRetry 布尔收敛", () => {
  const policy = normalizeRetryPolicy({
    maxAttempts: 999,
    backoffMinutes: [-1, 0, 5, 99999, "bad", 3],
    retryOn: ["timeout", "timeout", "unknown", "any"],
  });
  assert.equal(policy?.maxAttempts, 10);
  assert.deepEqual(policy?.backoffMinutes, [0, 5, 1440, 3]);
  assert.deepEqual(policy?.retryOn, ["any"]);
  assert.equal(policy?.allowSideEffectRetry, false);
  assert.equal(normalizeRetryPolicy(null), undefined);
  assert.equal(normalizeRetryPolicy("x"), undefined);
  const empty = normalizeRetryPolicy({});
  assert.equal(empty?.maxAttempts, 3);
  assert.deepEqual(empty?.backoffMinutes, [5, 15, 45]);
  assert.deepEqual(empty?.retryOn, DEFAULT_RETRY_ON);
  assert.equal(empty?.allowSideEffectRetry, false);
  assert.equal(normalizeRetryPolicy({ allowSideEffectRetry: true })?.allowSideEffectRetry, true);
  assert.equal(normalizeRetryPolicy({ allowSideEffectRetry: "true" })?.allowSideEffectRetry, false);
  assert.equal(normalizeRetryPolicy({ allowSideEffectRetry: 1 })?.allowSideEffectRetry, false);
});

test("resolveRetryPolicy：旧 autoRetry=true 映射为 2 次 / [0] / any / allowSideEffectRetry=true", () => {
  assert.deepEqual(resolveRetryPolicy({ autoRetry: true }), {
    maxAttempts: 2,
    backoffMinutes: [0],
    retryOn: ["any"],
    allowSideEffectRetry: true,
  });
  assert.equal(resolveRetryPolicy({ autoRetry: false }), undefined);
  const explicit = { maxAttempts: 4, backoffMinutes: [5], retryOn: ["timeout"] as const };
  assert.equal(resolveRetryPolicy({ autoRetry: true, retryPolicy: { ...explicit, retryOn: [...explicit.retryOn] } })?.maxAttempts, 4);
  assert.equal(resolveRetryPolicy({ autoRetry: true, retryPolicy: { ...explicit, retryOn: [...explicit.retryOn] } })?.allowSideEffectRetry, false);
  assert.equal(legacyPolicy().maxAttempts, 2);
  assert.equal(legacyPolicy().allowSideEffectRetry, true);
  assert.equal(defaultPolicy().maxAttempts, 3);
  assert.equal(defaultPolicy().allowSideEffectRetry, false);
});

test("hasIdempotencyGuard：successKeywords 或 branch stop-ok", () => {
  assert.equal(hasIdempotencyGuard({ successKeywords: ["已签到"] }), true);
  assert.equal(hasIdempotencyGuard({ steps: [branchStep({ contains: "x" }, "stop-ok")] }), true);
  assert.equal(hasIdempotencyGuard({ steps: [branchStep({ contains: "x" }, "stop-fail")] }), false);
  assert.equal(hasIdempotencyGuard({ steps: [{ type: "text", text: "x" }], successKeywords: [] }), false);
});

test("localDayKey / backoffForAttempt：本地日跨日与退避列表不足取最后一项", () => {
  // 2026-10-24 23:30 UTC +08 = 2026-10-25 07:30
  const utcDay = Date.UTC(2026, 9, 24, 23, 30);
  assert.equal(localDayKey(utcDay, 8), "2026-10-25");
  assert.equal(localDayKey(utcDay, 0), "2026-10-24");
  const policy: RetryPolicy = { maxAttempts: 5, backoffMinutes: [5], retryOn: ["timeout"] };
  assert.equal(backoffForAttempt(policy, 0), 5);
  assert.equal(backoffForAttempt(policy, 3), 5);
  assert.equal(backoffForAttempt({ ...policy, backoffMinutes: [5, 15, 45] }, 1), 15);
  assert.equal(backoffForAttempt({ ...policy, backoffMinutes: [] }, 0), 0);
});

/* ---------- decideRetry ---------- */

const policy3: RetryPolicy = {
  maxAttempts: 3,
  backoffMinutes: [5, 15, 45],
  retryOn: ["timeout", "no-reply", "button-missing", "busy"],
};

function retryTask(patch: Parameters<typeof makeTask>[0] = {}) {
  return makeTask({ retryPolicy: policy3, ...patch });
}

test("decideRetry：成功 / 成功护栏 / 多目标已有成功 → 不重试", () => {
  const task = retryTask();
  assert.equal(decideRetry({ task, outcome: { ok: true }, now: NOW, timezone: 8 }).action, "none");
  assert.equal(
    decideRetry({
      task,
      outcome: { ok: false, failureKind: "no-reply", successGuard: true },
      now: NOW,
      timezone: 8,
    }).action,
    "none",
  );
  assert.equal(
    decideRetry({
      task,
      outcome: { ok: false, failureKind: "timeout" },
      hasSuccessfulTarget: true,
      now: NOW,
      timezone: 8,
    }).action,
    "none",
  );
});

test("decideRetry：按 retryOn 过滤；无策略不重试；默认 5/15/45 退避", () => {
  const noPolicy = makeTask();
  assert.equal(
    decideRetry({
      task: noPolicy,
      outcome: { ok: false, failureKind: "timeout" },
      now: NOW,
      timezone: 8,
    }).action,
    "none",
  );
  const rejected = decideRetry({
    task: retryTask(),
    outcome: { ok: false, failureKind: "rejected" },
    now: NOW,
    timezone: 8,
  });
  assert.equal(rejected.action, "none");
  assert.equal(rejected.action === "none" ? rejected.reason : "", "not-in-retry-on");

  const first = decideRetry({
    task: retryTask(),
    outcome: { ok: false, failureKind: "no-reply", sideEffect: false },
    now: NOW,
    timezone: 8,
  });
  assert.equal(first.action, "retry");
  if (first.action === "retry") {
    assert.equal(first.attempt, 1);
    assert.equal(first.maxAttempts, 3);
    assert.equal(first.delayMs, 5 * 60_000);
    assert.equal(first.retryAt, NOW + 5 * 60_000);
    assert.equal(first.countDay, 1);
  }

  const anyPolicy = retryTask({ retryPolicy: { maxAttempts: 2, backoffMinutes: [0], retryOn: ["any"] } });
  const anyResult = decideRetry({
    task: anyPolicy,
    outcome: { ok: false, failureKind: "rejected" },
    now: NOW,
    timezone: 8,
  });
  assert.equal(anyResult.action, "retry");
  if (anyResult.action === "retry") assert.equal(anyResult.delayMs, 0);
});

test("decideRetry：副作用默认不重试，除非 allowSideEffectRetry / 成功护栏 / branch retry-task", () => {
  const noGuard = retryTask();
  const blocked = decideRetry({
    task: noGuard,
    outcome: { ok: false, failureKind: "no-reply", sideEffect: true },
    now: NOW,
    timezone: 8,
  });
  assert.equal(blocked.action, "none");
  assert.equal(blocked.action === "none" ? blocked.reason : "", "side-effect");

  // 旧 autoRetry 开关迁移出的策略带 allowSideEffectRetry=true，保持旧行为
  const legacy = decideRetry({
    task: makeTask({ autoRetry: true }),
    outcome: { ok: false, failureKind: "rejected", sideEffect: true },
    now: NOW,
    timezone: 8,
  });
  assert.equal(legacy.action, "retry");
  // 显式策略默认拦截副作用（包括显式 any）
  const explicitAny = decideRetry({
    task: retryTask({ retryPolicy: { maxAttempts: 2, backoffMinutes: [0], retryOn: ["any"] } }),
    outcome: { ok: false, failureKind: "rejected", sideEffect: true },
    now: NOW,
    timezone: 8,
  });
  assert.equal(explicitAny.action, "none");
  assert.equal(explicitAny.action === "none" ? explicitAny.reason : "", "side-effect");
  // 显式开启 allowSideEffectRetry 才放行副作用重试
  const explicitAllow = decideRetry({
    task: retryTask({
      retryPolicy: { maxAttempts: 2, backoffMinutes: [0], retryOn: ["any"], allowSideEffectRetry: true },
    }),
    outcome: { ok: false, failureKind: "rejected", sideEffect: true },
    now: NOW,
    timezone: 8,
  });
  assert.equal(explicitAllow.action, "retry");

  const keywordGuard = retryTask({ successKeywords: ["签到成功"] });
  assert.equal(
    decideRetry({
      task: keywordGuard,
      outcome: { ok: false, failureKind: "no-reply", sideEffect: true },
      now: NOW,
      timezone: 8,
    }).action,
    "retry",
  );
  const branchGuard = retryTask({ steps: [branchStep({ contains: "已签到" }, "stop-ok")] });
  assert.equal(
    decideRetry({
      task: branchGuard,
      outcome: { ok: false, failureKind: "timeout", sideEffect: true },
      now: NOW,
      timezone: 8,
    }).action,
    "retry",
  );
});

test("decideRetry：branch retry-task 显式请求跳过 retryOn / 副作用，仍受次数上限", () => {
  const task = retryTask({ retryPolicy: { maxAttempts: 2, backoffMinutes: [10], retryOn: ["timeout"] } });
  const result = decideRetry({
    task,
    outcome: { ok: false, failureKind: "busy", sideEffect: true, retryRequested: true },
    now: NOW,
    timezone: 8,
  });
  assert.equal(result.action, "retry");
  if (result.action === "retry") assert.equal(result.delayMs, 10 * 60_000);

  const noPolicy = makeTask();
  const fallback = decideRetry({
    task: noPolicy,
    outcome: { ok: false, failureKind: "busy", sideEffect: true, retryRequested: true },
    now: NOW,
    timezone: 8,
  });
  assert.equal(fallback.action, "retry");
  if (fallback.action === "retry") assert.equal(fallback.maxAttempts, 3);
});

test("decideRetry：次数上限（含首次）、退避列表不足沿用最后一项", () => {
  const task = retryTask({
    retryPolicy: { maxAttempts: 4, backoffMinutes: [5], retryOn: ["timeout"] },
    retryAttempt: 1,
  });
  const second = decideRetry({
    task,
    outcome: { ok: false, failureKind: "timeout" },
    now: NOW,
    timezone: 8,
  });
  assert.equal(second.action, "retry");
  if (second.action === "retry") {
    assert.equal(second.attempt, 2);
    assert.equal(second.delayMs, 5 * 60_000);
  }
  const exhausted = decideRetry({
    task: { ...task, retryAttempt: 3 },
    outcome: { ok: false, failureKind: "timeout" },
    now: NOW,
    timezone: 8,
  });
  assert.equal(exhausted.action, "none");
  assert.equal(exhausted.action === "none" ? exhausted.reason : "", "attempts-exhausted");
});

test("decideRetry：每日上限按本地日统计，跨日归零", () => {
  const today = localDayKey(NOW, 8);
  const yesterday = localDayKey(NOW - 86_400_000, 8);
  const capped = decideRetry({
    task: retryTask({ retryDay: today, retryCountDay: DAILY_RETRY_LIMIT }),
    outcome: { ok: false, failureKind: "timeout" },
    now: NOW,
    timezone: 8,
  });
  assert.equal(capped.action, "none");
  assert.equal(capped.action === "none" ? capped.reason : "", "daily-limit");

  const nextDay = decideRetry({
    task: retryTask({ retryDay: yesterday, retryCountDay: DAILY_RETRY_LIMIT }),
    outcome: { ok: false, failureKind: "timeout" },
    now: NOW,
    timezone: 8,
  });
  assert.equal(nextDay.action, "retry");
  if (nextDay.action === "retry") {
    assert.equal(nextDay.day, today);
    assert.equal(nextDay.countDay, 1);
  }

  const sameDay = decideRetry({
    task: retryTask({ retryDay: today, retryCountDay: 2 }),
    outcome: { ok: false, failureKind: "timeout" },
    now: NOW,
    timezone: 8,
  });
  assert.equal(sameDay.action, "retry");
  if (sameDay.action === "retry") assert.equal(sameDay.countDay, 3);
});

/* ---------- 到期合并 ---------- */

test("mergeDueTasks：按任务 id 去重，同一任务两批都命中时按重试语义执行", () => {
  const a = makeTask({ id: 1 });
  const b = makeTask({ id: 2 });
  const c = makeTask({ id: 3 });
  const merged = mergeDueTasks([a, b], [c, b]);
  assert.deepEqual(
    merged.map((item) => [item.task.id, item.retry]),
    [
      [1, false],
      [2, true],
      [3, true],
    ],
  );
  assert.equal(merged.length, 3);
});
