/** 执行器：条件步骤判定与动作、结构化失败分类、副作用标记 */
import assert from "node:assert/strict";
import { test } from "./harness.ts";
import { executeTask, taskBudgetMs } from "../backend/telegram/executor.ts";
import { extractRuleFromReplies } from "../backend/metrics.ts";
import type { Step, Task } from "../backend/types.ts";

interface FakeMessage {
  id: number;
  out: boolean;
  message: string;
  replyMarkup?: unknown;
  buttons?: unknown[];
}

function makeTask(over: Partial<Task> = {}): Task {
  return {
    id: 1,
    name: "分支测试",
    enabled: true,
    target: { kind: "user", id: "1", username: "bot", peerKind: "bot" },
    threadId: null,
    schedule: { kind: "daily", time: "09:30", jitterSeconds: 0 },
    steps: [{ type: "text", text: "签到" }],
    successKeywords: [],
    timeoutSeconds: 5,
    stepDelaySeconds: 0,
    deleteAfterSeconds: 0,
    cleanupPrevious: false,
    source: "ui",
    nextRunAt: null,
    lastRunAt: null,
    lastResult: null,
    lastMessage: null,
    createdAt: 0,
    updatedAt: 0,
    ...over,
  } as Task;
}

type Push = (message: Omit<FakeMessage, "id"> & { id?: number }) => void;

function fakeClient(options: {
  onSend?: (text: string, callIndex: number, push: Push) => void;
  failSend?: (text: string, callIndex: number) => Error | null;
  /** 模拟「消息已实际发出/已到达服务端后客户端才超时抛错」 */
  failSendAfter?: (text: string, callIndex: number) => Error | null;
  /** 模拟 bot callback 回应；返回 message 作为 callback 弹窗文本 */
  onInvoke?: (params: { msgId?: number }) => { message?: string } | undefined;
} = {}) {
  const history: FakeMessage[] = [{ id: 100, out: false, message: "旧消息" }];
  let nextId = 150;
  let sendCount = 0;
  const sentTexts: string[] = [];
  const logs: string[] = [];
  const push: Push = (message) => {
    const id = message.id ?? nextId++;
    if (id >= nextId) nextId = id + 1;
    history.push({ ...message, id });
  };
  const client = {
    sentTexts,
    logs,
    get sendCount() {
      return sendCount;
    },
    history,
    async getMessages(_entity: unknown, params: { ids?: number[] } = {}) {
      if (Array.isArray(params.ids)) return history.filter((item) => params.ids!.includes(item.id));
      return history.slice().sort((a, b) => a.id - b.id);
    },
    async sendMessage(_entity: unknown, params: { message: string }) {
      sendCount += 1;
      const failure = options.failSend?.(params.message, sendCount) ?? null;
      if (failure) throw failure;
      sentTexts.push(params.message);
      const id = nextId++;
      history.push({ id, out: true, message: params.message });
      options.onSend?.(params.message, sendCount, push);
      const lateFailure = options.failSendAfter?.(params.message, sendCount) ?? null;
      if (lateFailure) throw lateFailure;
      return { id };
    },
    async deleteMessages() {
      return undefined;
    },
    async getInputEntity() {
      return { id: 1 };
    },
    async invoke(params: { msgId?: number }) {
      return options.onInvoke?.(params) ?? {};
    },
    get connected() {
      return true;
    },
  };
  return client;
}

async function run(
  client: ReturnType<typeof fakeClient>,
  task: Task,
  overrides: { pollIntervalMs?: number; stepWaitMs?: number } = {},
) {
  return executeTask(client as never, task, {
    entity: { id: 1, username: "bot", className: "User", bot: true } as never,
    hooks: { log: (level, message) => client.logs.push(`${level}:${message}`) },
    pollIntervalMs: overrides.pollIntervalMs ?? 500,
    stepWaitMs: overrides.stepWaitMs ?? 500,
  });
}

const branch = (when: Step["when"], action: NonNullable<Step["then"]>["action"], extra: Partial<NonNullable<Step["then"]>> = {}): Step => ({
  type: "branch",
  when,
  then: { action, ...extra },
});

test("执行器 branch：回复包含已签到 → stop-ok 提前结束判成功", async () => {
  const client = fakeClient({
    onSend: (text, _index, push) => {
      if (text === "签到") push({ out: false, message: "✅ 已签到，明天再来" });
    },
  });
  const outcome = await run(
    client,
    makeTask({
      steps: [{ type: "text", text: "签到" }, branch({ contains: "已签到" }, "stop-ok"), { type: "text", text: "不应发送" }],
    }),
  );
  assert.equal(outcome.ok, true, outcome.detail);
  assert.equal(outcome.message.includes("条件命中"), true);
  assert.equal(outcome.detail.includes("条件命中"), true);
  assert.equal(outcome.detail.includes("回复包含"), true);
  assert.equal(outcome.successGuard, true);
  assert.equal(outcome.sideEffect, true);
  assert.deepEqual(client.sentTexts, ["签到"]);
});

test("执行器 branch：条件未命中继续执行下一步，日志显式记录未命中", async () => {
  const client = fakeClient({
    onSend: (text, _index, push) => {
      if (text === "签到") push({ out: false, message: "请先操作菜单" });
      if (text === "继续") push({ out: false, message: "完成" });
    },
  });
  const outcome = await run(
    client,
    makeTask({
      steps: [{ type: "text", text: "签到" }, branch({ contains: "已签到" }, "stop-ok"), { type: "text", text: "继续" }],
    }),
  );
  assert.equal(outcome.ok, true, outcome.detail);
  assert.equal(outcome.detail.includes("条件未命中"), true);
  assert.deepEqual(client.sentTexts, ["签到", "继续"]);
});

test("执行器 branch：notContains / regex 命中", async () => {
  const notContainsClient = fakeClient({
    onSend: (_text, _index, push) => push({ out: false, message: "请先操作" }),
  });
  const notContains = await run(
    notContainsClient,
    makeTask({ steps: [{ type: "text", text: "签到" }, branch({ notContains: "已签到" }, "stop-ok")] }),
  );
  assert.equal(notContains.ok, true, notContains.detail);
  assert.equal(notContains.message.includes("条件命中"), true);

  const regexClient = fakeClient({
    onSend: (_text, _index, push) => push({ out: false, message: "签到成功 第3天" }),
  });
  const regex = await run(
    regexClient,
    makeTask({ steps: [{ type: "text", text: "签到" }, branch({ regex: "^签到成功 第\\d+天$" }, "stop-ok")] }),
  );
  assert.equal(regex.ok, true, regex.detail);
  assert.equal(regex.message.includes("条件命中"), true);
});

test("执行器 branch：buttonExists 看当前按钮", async () => {
  const client = fakeClient({
    onSend: (_text, _index, push) =>
      push({
        out: false,
        message: "请选择操作",
        replyMarkup: {
          rows: [{ buttons: [{ text: "每日签到", className: "KeyboardButton" }] }],
        },
      }),
  });
  const outcome = await run(
    client,
    makeTask({
      steps: [{ type: "text", text: "/start" }, branch({ buttonExists: "每日签到" }, "stop-ok")],
    }),
  );
  assert.equal(outcome.ok, true, outcome.detail);
  assert.equal(outcome.message.includes("条件命中"), true);
});

test("执行器 branch：无上一步回复按不命中处理并记日志", async () => {
  const client = fakeClient({ onSend: (_text, _index, push) => push({ out: false, message: "回复" }) });
  const outcome = await run(
    client,
    makeTask({
      steps: [branch({ contains: "已签到" }, "stop-ok"), { type: "text", text: "签到" }],
    }),
  );
  assert.equal(outcome.ok, true, outcome.detail);
  assert.equal(outcome.detail.includes("没有上一步回复"), true);
  assert.equal(outcome.detail.includes("条件未命中"), true);
  assert.deepEqual(client.sentTexts, ["签到"]);
});

test("执行器 branch：send 动作发送文本后继续", async () => {
  const client = fakeClient({
    onSend: (text, _index, push) => {
      if (text === "签到") push({ out: false, message: "请先关注频道" });
    },
  });
  const outcome = await run(
    client,
    makeTask({
      steps: [
        { type: "text", text: "签到" },
        branch({ contains: "请先关注" }, "send", { text: "已关注" }),
        { type: "text", text: "签到" },
      ],
    }),
  );
  assert.equal(outcome.ok, true, outcome.detail);
  assert.deepEqual(client.sentTexts, ["签到", "已关注", "签到"]);
});

test("执行器 branch：send 后清空旧菜单，下一步重新等待新菜单", async () => {
  const clickedIds: number[] = [];
  const client = fakeClient({
    onSend: (text, _index, push) => {
      if (text === "/start") {
        push({
          out: false,
          message: "请先关注",
          replyMarkup: { rows: [{ buttons: [{ text: "签到", data: Buffer.from("old") }] }] },
        });
      }
      if (text === "继续") {
        push({
          out: false,
          message: "新菜单",
          replyMarkup: { rows: [{ buttons: [{ text: "签到", data: Buffer.from("new") }] }] },
        });
      }
    },
    onInvoke: (params) => {
      if (typeof params.msgId === "number") clickedIds.push(params.msgId);
      return {};
    },
  });
  const outcome = await run(
    client,
    makeTask({
      steps: [
        { type: "text", text: "/start" },
        branch({ contains: "请先关注" }, "send", { text: "继续" }),
        { type: "click", text: "签到" },
      ],
    }),
  );
  assert.equal(outcome.ok, true, outcome.detail);
  const oldMenu = client.history.find((item) => item.message === "请先关注");
  const newMenu = client.history.find((item) => item.message === "新菜单");
  assert.ok(oldMenu && newMenu);
  assert.deepEqual(clickedIds, [newMenu.id], "branch send 后必须重新等待并点击新菜单，不能复用旧菜单");
  assert.notEqual(clickedIds[0], oldMenu.id);
});

test("执行器 branch：点击只返回 callback 文本时立即命中分支，不白等 stepWait", async () => {
  const client = fakeClient({
    onSend: (text, _index, push) => {
      if (text === "/start") {
        push({
          out: false,
          message: "请选择操作",
          replyMarkup: { rows: [{ buttons: [{ text: "签到", data: Buffer.from("sign") }] }] },
        });
      }
    },
    onInvoke: () => ({ message: "今天已签到" }),
  });
  const started = Date.now();
  const outcome = await run(
    client,
    makeTask({
      steps: [
        { type: "text", text: "/start" },
        { type: "click", text: "签到" },
        branch({ contains: "已签到" }, "stop-ok"),
      ],
    }),
    { pollIntervalMs: 100, stepWaitMs: 1500 },
  );
  const elapsed = Date.now() - started;
  assert.equal(outcome.ok, true, outcome.detail);
  assert.match(outcome.detail, /条件命中/);
  assert.ok(elapsed < 700, `callback 文本应直接交给分支判定，实际等待 ${elapsed}ms`);
});

test("执行器 branch：click 动作点按钮后继续（键盘按钮）", async () => {
  const client = fakeClient({
    onSend: (text, _index, push) => {
      if (text === "/start") {
        push({
          out: false,
          message: "请先关注频道",
          replyMarkup: { rows: [{ buttons: [{ text: "关注", className: "KeyboardButton" }] }] },
        });
      }
    },
  });
  const outcome = await run(
    client,
    makeTask({
      steps: [
        { type: "text", text: "/start" },
        branch({ contains: "请先关注" }, "click", { text: "关注" }),
        { type: "text", text: "签到" },
      ],
    }),
  );
  assert.equal(outcome.ok, true, outcome.detail);
  assert.deepEqual(client.sentTexts, ["/start", "关注", "签到"]);
});

test("执行器 branch：skip-next 跳过下一步", async () => {
  const client = fakeClient({
    onSend: (text, _index, push) => {
      if (text === "签到") push({ out: false, message: "已签到" });
    },
  });
  const outcome = await run(
    client,
    makeTask({
      steps: [
        { type: "text", text: "签到" },
        branch({ contains: "已签到" }, "skip-next"),
        { type: "text", text: "不应发送" },
        { type: "text", text: "最后一步" },
      ],
    }),
  );
  assert.equal(outcome.ok, true, outcome.detail);
  assert.equal(outcome.detail.includes("跳过步骤3"), true);
  assert.deepEqual(client.sentTexts, ["签到", "最后一步"]);
});

test("执行器 branch：stop-fail / retry-task 的结构化结果", async () => {
  const failClient = fakeClient({
    onSend: (_text, _index, push) => push({ out: false, message: "账号异常" }),
  });
  const failed = await run(
    failClient,
    makeTask({ steps: [{ type: "text", text: "签到" }, branch({ contains: "账号异常" }, "stop-fail")] }),
  );
  assert.equal(failed.ok, false);
  assert.equal(failed.failureKind, "rejected");
  assert.match(failed.message, /判失败并停止/);

  const retryClient = fakeClient({
    onSend: (_text, _index, push) => push({ out: false, message: "太频繁，请稍后再试" }),
  });
  const retry = await run(
    retryClient,
    makeTask({ steps: [{ type: "text", text: "签到" }, branch({ contains: "太频繁" }, "retry-task")] }),
  );
  assert.equal(retry.ok, false);
  assert.equal(retry.failureKind, "busy");
  assert.equal(retry.retryRequested, true);
  assert.equal(retry.sideEffect, true);
});

test("执行器失败分类：no-reply / busy / rejected / button-missing / auth / config 与 sideEffect", async () => {
  const noReplyClient = fakeClient();
  const noReply = await run(
    noReplyClient,
    makeTask({ steps: [{ type: "text", text: "签到" }], successKeywords: ["签到成功"] }),
  );
  assert.equal(noReply.ok, false);
  assert.equal(noReply.failureKind, "no-reply");
  assert.equal(noReply.sideEffect, true);

  const busyClient = fakeClient({
    onSend: (_text, _index, push) => push({ out: false, message: "系统繁忙，请稍后再试" }),
  });
  const busy = await run(
    busyClient,
    makeTask({ steps: [{ type: "text", text: "签到" }], successKeywords: ["签到成功"] }),
  );
  assert.equal(busy.failureKind, "busy");

  const rejectedClient = fakeClient({
    onSend: (_text, _index, push) => push({ out: false, message: "活动已结束" }),
  });
  const rejected = await run(
    rejectedClient,
    makeTask({ steps: [{ type: "text", text: "签到" }], successKeywords: ["签到成功"] }),
  );
  assert.equal(rejected.failureKind, "rejected");

  const buttonClient = fakeClient();
  const buttonMissing = await run(
    buttonClient,
    makeTask({ steps: [{ type: "click", text: "立即签到" }] }),
  );
  assert.equal(buttonMissing.ok, false);
  assert.equal(buttonMissing.failureKind, "button-missing");
  assert.equal(buttonMissing.sideEffect, false);

  const authClient = fakeClient({
    failSend: () => new Error("AUTH_KEY_UNREGISTERED"),
  });
  const auth = await run(authClient, makeTask({ steps: [{ type: "text", text: "签到" }] }));
  assert.equal(auth.ok, false);
  assert.equal(auth.failureKind, "auth");
  assert.equal(auth.sideEffect, true, "发送 RPC 已发起，保守视为可能已产生副作用");

  const config = await run(fakeClient(), makeTask({ steps: [] }));
  assert.equal(config.ok, false);
  assert.equal(config.failureKind, "config");
});

test("执行器成功命中关键词时标记 successGuard，sideEffect=true", async () => {
  const client = fakeClient({
    onSend: (_text, _index, push) => push({ out: false, message: "签到成功" }),
  });
  const outcome = await run(
    client,
    makeTask({ steps: [{ type: "text", text: "签到" }], successKeywords: ["签到成功"] }),
  );
  assert.equal(outcome.ok, true);
  assert.equal(outcome.successGuard, true);
  assert.equal(outcome.sideEffect, true);
});

test("执行器：发送已执行后抛错仍保守标记 sideEffect=true", async () => {
  const client = fakeClient({
    failSendAfter: () => new Error("BOT_RESPONSE_TIMEOUT"),
  });
  const outcome = await run(client, makeTask({ steps: [{ type: "text", text: "签到" }] }));
  assert.equal(client.sentTexts.length, 1, "发送动作已执行");
  assert.equal(outcome.ok, false);
  assert.equal(outcome.failureKind, "timeout");
  assert.equal(outcome.sideEffect, true, "客户端超时抛错不能认定未产生副作用");
});

test("执行器：键盘按钮发送已执行后抛错仍保守标记 sideEffect=true", async () => {
  const client = fakeClient({
    failSendAfter: () => new Error("BOT_RESPONSE_TIMEOUT"),
  });
  // 当前菜单里有一个按文本发送的键盘按钮：点击等价于发送按钮文本
  client.history.push({
    id: 110,
    out: false,
    message: "请选择操作",
    replyMarkup: { rows: [{ buttons: [{ text: "签到", className: "KeyboardButton" }] }] },
  });
  const outcome = await run(client, makeTask({ steps: [{ type: "click", text: "签到" }] }));
  assert.deepEqual(client.sentTexts, ["签到"]);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.failureKind, "timeout");
  assert.equal(outcome.sideEffect, true, "按钮文本发送已执行后抛错仍视为有副作用");
});

test("执行器：步骤失败时仍扫描成功关键词，只设置 successGuard 不改判成功", async () => {
  const client = fakeClient({
    onSend: (_text, _index, push) => push({ out: false, message: "签到成功" }),
  });
  const outcome = await run(
    client,
    makeTask({
      steps: [{ type: "text", text: "签到" }, { type: "click", text: "不存在的按钮" }],
      successKeywords: ["签到成功"],
    }),
  );
  assert.equal(outcome.ok, false, "步骤失败仍按失败处理");
  assert.equal(outcome.failureKind, "button-missing");
  assert.equal(outcome.successGuard, true, "关键词已命中应标记成功护栏");
  assert.match(outcome.detail, /已命中关键词「签到成功」/);
});

test("执行器：skip-next 跳过末尾时收尾仍按实际动作收集回复并可供指标提取", async () => {
  const client = fakeClient({
    onSend: (text, _index, push) => {
      if (text === "签到") push({ out: false, message: "已签到，积分：321" });
    },
  });
  const outcome = await run(
    client,
    makeTask({
      steps: [
        { type: "text", text: "签到" },
        branch({ contains: "已签到" }, "skip-next"),
        { type: "text", text: "不应发送" },
      ],
      successKeywords: [],
    }),
  );
  assert.equal(outcome.ok, true, outcome.detail);
  assert.deepEqual(client.sentTexts, ["签到"]);
  assert.equal(outcome.replyFullText, "已签到，积分：321");
  assert.equal(outcome.replies.length, 1);
  assert.equal(outcome.replies[0].stepIndex, 0, "回复应归属实际动作步骤");
  const extracted = extractRuleFromReplies(
    { id: "r", name: "积分", kind: "number", pattern: "积分[：:]\\s*(\\d+)" },
    outcome.replies,
  );
  assert.equal(extracted.ok, true);
  assert.equal(extracted.ok ? extracted.value.valueNum : null, 321);
});

test("taskBudgetMs：条件步骤计入预算", () => {
  const base = taskBudgetMs(
    makeTask({ steps: [{ type: "text", text: "签到" }], timeoutSeconds: 30, stepDelaySeconds: 0 }),
  );
  const withBranch = taskBudgetMs(
    makeTask({
      steps: [{ type: "text", text: "签到" }, branch({ contains: "已签到" }, "stop-ok")],
      timeoutSeconds: 30,
      stepDelaySeconds: 0,
    }),
  );
  assert.ok(withBranch > base, `branch=${withBranch} base=${base}`);
  const withClickBranch = taskBudgetMs(
    makeTask({
      steps: [{ type: "text", text: "签到" }, branch({ buttonExists: "签到" }, "click", { text: "签到" })],
      timeoutSeconds: 30,
      stepDelaySeconds: 0,
    }),
  );
  assert.ok(withClickBranch > withBranch);
});
