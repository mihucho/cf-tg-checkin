/**
 * 执行器：抓「最后一步之后的回复」的格式。
 *
 * 用一个极简的假 client 覆盖真实路径：发文本 → 轮询 → 拿到对方的回复。
 * 重点是**日志格式**：摘要折成一行，详情保留原始换行，而且不能重复记两次。
 */
import assert from "node:assert/strict";
import { test } from "./harness.ts";
import { executeTask } from "../backend/telegram/executor.ts";
import type { Task } from "../backend/types.ts";

const MULTI_LINE = "签到成功！\n当前积分 3 点";

/** 假 client：第一次 getMessages 只有旧消息，sendMessage 之后能读到机器人回复 */
function fakeClient(reply: { id: number; text: string; out?: boolean }) {
  let sent = false;
  const history: Array<{ id: number; out: boolean; message: string }> = [
    { id: 100, out: false, message: "上一条旧消息" },
  ];
  return {
    calls: { send: 0, fetch: 0 },
    async getMessages() {
      this.calls.fetch += 1;
      return history.slice();
    },
    async sendMessage(_entity: unknown, params: { message: string }) {
      this.calls.send += 1;
      sent = true;
      history.push({ id: 101, out: true, message: params.message });
      if (reply.id > 101) history.push({ id: reply.id, out: reply.out ?? false, message: reply.text });
      return { id: 101 };
    },
    async deleteMessages() {
      return undefined;
    },
    get connected() {
      return true;
    },
    get hasSent() {
      return sent;
    },
  };
}

function makeTask(over: Partial<Task> = {}): Task {
  return {
    id: 1,
    name: "测试任务",
    enabled: true,
    target: { kind: "user", id: "1", username: "bot", peerKind: "bot" },
    threadId: null,
    schedule: { kind: "daily", time: "09:30", jitterSeconds: 0 },
    steps: [{ type: "text", text: "/sign" }],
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

test("执行器：多行回复在摘要里折成一行，详情保留换行", async () => {
  const client = fakeClient({ id: 200, text: MULTI_LINE });
  const outcome = await executeTask(client as never, makeTask(), {
    entity: { id: 1, username: "bot", className: "User", bot: true } as never,
    hooks: { log: () => undefined },
    pollIntervalMs: 500,
    stepWaitMs: 800,
  });

  assert.equal(outcome.ok, true);
  assert.equal(outcome.replyId, 200);
  assert.equal(outcome.replyText, "签到成功！ / 当前积分 3 点", "回复摘要要折成一行");
  assert.equal(outcome.replyFullText, MULTI_LINE, "完整回复保留原始换行");
  assert.equal(outcome.replies.length, 1, "replies[] 记录每步回复全文");
  assert.equal(outcome.replies[0].text, MULTI_LINE);
  assert.equal(outcome.replies[0].stepIndex, 0);
  const replyLines = outcome.detail.split("\n").filter((line) => line.includes("收到机器人回复"));
  assert.equal(replyLines.length, 1, "回复只该记一条");
  assert.match(replyLines[0], /收到机器人回复 #200：$/);
  assert.match(outcome.detail, /收到机器人回复 #200：\n  签到成功！\n  当前积分 3 点/);
  assert.match(outcome.message, /收到回复「签到成功！ \/ 当前积分 3 点」/);
});

test("执行器：回复来自别人（群组场景）也能拿到", async () => {
  const client = fakeClient({ id: 300, text: "今天签过了" });
  const outcome = await executeTask(client as never, makeTask({ target: { kind: "chat", id: "-100", peerKind: "group" } }), {
    entity: { id: -100, className: "Chat" } as never,
    hooks: { log: () => undefined },
    pollIntervalMs: 500,
    stepWaitMs: 800,
  });
  assert.equal(outcome.peerKind, "group");
  assert.equal(outcome.replyText, "今天签过了");
  assert.equal(outcome.replyFullText, "今天签过了");
});

test("执行器：自己的消息不算回复", async () => {
  const client = fakeClient({ id: 400, text: "我自己的回声", out: true });
  const outcome = await executeTask(client as never, makeTask(), {
    entity: { id: 1, username: "bot", className: "User", bot: true } as never,
    hooks: { log: () => undefined },
    pollIntervalMs: 500,
    stepWaitMs: 700,
  });
  assert.equal(outcome.replyText, null);
  assert.equal(outcome.replyFullText, null);
  assert.equal(outcome.message, "执行完成");
});

/* ---------- 多步骤：点完按钮之后的回复 ---------- */

/**
 * 假 client：模拟真实时序 —— 发文本之后机器人才回菜单，点完按钮再回文字结果。
 * 注意菜单必须出现在我们的消息之后，否则执行器（正确地）会把它当成过期菜单忽略。
 */
function multiStepClient(resultText: string) {
  const history: Array<{ id: number; out: boolean; message: string; replyMarkup?: unknown }> = [
    { id: 100, out: false, message: "旧消息" },
  ];
  return {
    async getMessages() {
      return history.slice();
    },
    async sendMessage(_entity: unknown, params: { message: string }) {
      history.push({ id: 102, out: true, message: params.message });
      // 机器人回一条带按钮的菜单
      history.push({
        id: 103,
        out: false,
        message: "请选择要签到的账号",
        replyMarkup: { rows: [{ buttons: [{ text: "个人资料", data: Buffer.from("x") }] }] },
      });
      return { id: 102 };
    },
    async invoke() {
      history.push({ id: 104, out: false, message: resultText });
      return {};
    },
    async getInputEntity() {
      return { id: 1 };
    },
    async deleteMessages() {
      return undefined;
    },
    get connected() {
      return true;
    },
  };
}

test("多步骤：最后一步是点击时也能拿到回复（点完机器人发的消息）", async () => {
  const client = multiStepClient("签到成功，明天再来");
  const outcome = await executeTask(client as never, makeTask({ steps: [{ type: "text", text: "/sign" }, { type: "click", text: "个人资料" }] }), {
    entity: { id: 1, username: "bot", className: "User", bot: true } as never,
    hooks: { log: () => undefined },
    pollIntervalMs: 500,
    stepWaitMs: 1500,
  });
  assert.equal(outcome.replyText, "签到成功，明天再来", "多步骤任务也要显示最后一步之后的回复");
  assert.equal(outcome.replyFullText, "签到成功，明天再来");
  assert.ok(outcome.replyId && outcome.replyId >= 103);
  assert.match(outcome.detail, /收到机器人回复 #10\d：签到成功/);
});

/* ---------- callback 弹窗回应 ---------- */

/**
 * 最后一步点按钮时，机器人可能只回一个 callback 弹窗（没有新消息）。
 * 这条文本要作为最终「收到回复」，并参与关键词判定。
 */
function callbackOnlyClient(text: string) {
  const history: Array<{ id: number; out: boolean; message: string; replyMarkup?: unknown }> = [
    { id: 100, out: false, message: "旧消息" },
    {
      id: 101,
      out: false,
      message: "菜单",
      replyMarkup: { rows: [{ buttons: [{ text: "签到", data: Buffer.from([1]) }] }] },
    },
  ];
  return {
    async getMessages() {
      return history.slice();
    },
    async getInputEntity() {
      return { id: 1 };
    },
    async invoke() {
      return { message: text };
    },
    async sendMessage() {
      return { id: 102 };
    },
    async deleteMessages() {},
    get connected() {
      return true;
    },
  };
}

test("执行器：只有 callback 回应时也作为「收到回复」", async () => {
  const answer = "您今天已经签到过了，请明天再来!";
  const outcome = await executeTask(callbackOnlyClient(answer) as never, makeTask({ steps: [{ type: "click", text: "签到" }] }), {
    entity: { id: 1, className: "User", bot: true } as never,
    hooks: { log: () => undefined },
    pollIntervalMs: 100,
    stepWaitMs: 400,
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.replyText, answer);
  assert.equal(outcome.replyFullText, answer);
  assert.ok(
    outcome.replies.some((item) => item.stepIndex === 0 && item.text === answer),
    JSON.stringify(outcome.replies),
  );
  assert.match(outcome.message, /收到回复/);
  assert.doesNotMatch(outcome.detail, /没有等到新的按钮菜单/);
});

test("执行器：callback 回应也能命中成功关键词", async () => {
  const outcome = await executeTask(
    callbackOnlyClient("签到成功，明天再来") as never,
    makeTask({ steps: [{ type: "click", text: "签到" }], successKeywords: ["签到成功"] }),
    {
      entity: { id: 1, className: "User", bot: true } as never,
      hooks: { log: () => undefined },
      pollIntervalMs: 100,
      stepWaitMs: 400,
    },
  );
  assert.equal(outcome.ok, true);
  assert.match(outcome.message, /命中关键词/);
});

/* ---------- 多步文本回复与原地编辑 ---------- */

test("执行器：连续两个文本步骤分别记录各自回复", async () => {
  const history: Array<{ id: number; out: boolean; message: string }> = [
    { id: 100, out: false, message: "旧消息" },
  ];
  let sends = 0;
  const client = {
    async getMessages() {
      return history.slice().sort((a, b) => a.id - b.id);
    },
    async sendMessage(_entity: unknown, params: { message: string }) {
      sends += 1;
      const id = 100 + sends * 2 - 1;
      history.push({ id, out: true, message: params.message });
      history.push({
        id: id + 1,
        out: false,
        message: sends === 1 ? "第一步回复：积分 10" : "第二步回复：积分 20",
      });
      return { id };
    },
    async deleteMessages() {
      return undefined;
    },
    get connected() {
      return true;
    },
  };
  const outcome = await executeTask(
    client as never,
    makeTask({
      steps: [
        { type: "text", text: "第一步" },
        { type: "text", text: "第二步" },
      ],
    }),
    {
      entity: { id: 1, username: "bot", className: "User", bot: true } as never,
      hooks: { log: () => undefined },
      pollIntervalMs: 100,
      stepWaitMs: 500,
    },
  );
  assert.equal(outcome.ok, true);
  assert.equal(outcome.replies.length, 2, JSON.stringify(outcome.replies));
  assert.deepEqual(
    outcome.replies.map((item) => [item.stepIndex, item.text]),
    [
      [0, "第一步回复：积分 10"],
      [1, "第二步回复：积分 20"],
    ],
  );
  assert.equal(outcome.replyFullText, "第二步回复：积分 20");
});

test("执行器：文本→等待→文本，等待期间到达的回复归到前一个文本步骤", async () => {
  const history: Array<{ id: number; out: boolean; message: string }> = [
    { id: 100, out: false, message: "旧消息" },
  ];
  let sends = 0;
  const client = {
    async getMessages() {
      return history.slice().sort((a, b) => a.id - b.id);
    },
    async sendMessage(_entity: unknown, params: { message: string }) {
      sends += 1;
      const id = 100 + sends * 2 - 1;
      history.push({ id, out: true, message: params.message });
      if (sends === 1) {
        // 模拟等待期间机器人回复第一条消息
        setTimeout(() => {
          history.push({ id: id + 1, out: false, message: "等待期间回复：积分 7" });
        }, 30);
      } else {
        history.push({ id: id + 1, out: false, message: "第二条回复：积分 9" });
      }
      return { id };
    },
    async deleteMessages() {
      return undefined;
    },
    get connected() {
      return true;
    },
  };
  const outcome = await executeTask(
    client as never,
    makeTask({
      steps: [
        { type: "text", text: "签到" },
        { type: "wait", seconds: 0.12 },
        { type: "text", text: "查询" },
      ],
    }),
    {
      entity: { id: 1, username: "bot", className: "User", bot: true } as never,
      hooks: { log: () => undefined },
      pollIntervalMs: 100,
      stepWaitMs: 500,
    },
  );
  assert.equal(outcome.ok, true);
  assert.equal(outcome.replies.length, 2, JSON.stringify(outcome.replies));
  assert.deepEqual(
    outcome.replies.map((item) => [item.stepIndex, item.text]),
    [
      [0, "等待期间回复：积分 7"],
      [2, "第二条回复：积分 9"],
    ],
  );
});

test("执行器：点击后原地编辑消息且无关键词时也作为步骤回复与最终回复", async () => {
  type MenuMessage = {
    id: number;
    out: boolean;
    message: string;
    replyMarkup?: unknown;
  };
  const store: MenuMessage[] = [
    { id: 100, out: false, message: "旧消息" },
    {
      id: 101,
      out: false,
      message: "请选择操作",
      replyMarkup: { rows: [{ buttons: [{ text: "签到", data: Buffer.from("sign") }] }] },
    },
  ];
  const client = {
    async getMessages(_entity: unknown, params: { limit?: number; ids?: number[] } = {}) {
      if (Array.isArray(params.ids)) return store.filter((item) => params.ids!.includes(item.id));
      return store.slice().sort((a, b) => a.id - b.id);
    },
    async getInputEntity() {
      return { id: 1 };
    },
    async invoke() {
      // 无 callback 弹窗，只原地编辑菜单消息
      const menu = store.find((item) => item.id === 101);
      if (menu) {
        menu.message = "✅ 签到成功，积分 88";
        delete menu.replyMarkup;
      }
      return {};
    },
    async sendMessage() {
      return { id: 110 };
    },
    async deleteMessages() {
      return undefined;
    },
    get connected() {
      return true;
    },
  };
  const outcome = await executeTask(
    client as never,
    makeTask({ steps: [{ type: "click", text: "签到" }] }),
    {
      entity: { id: 1, className: "User", bot: true } as never,
      hooks: { log: () => undefined },
      pollIntervalMs: 50,
      stepWaitMs: 300,
    },
  );
  assert.equal(outcome.ok, true, outcome.detail);
  assert.ok(
    outcome.replies.some((item) => item.stepIndex === 0 && item.text.includes("积分 88")),
    JSON.stringify(outcome.replies),
  );
  assert.equal(outcome.replyFullText, "✅ 签到成功，积分 88");
  assert.match(outcome.message, /收到回复/);
});

/* ---------- 连续多条回复 ---------- */

test("执行器：连续多条回复全部按 id 升序写入 replies[]，最终回复取最后一条", async () => {
  const history: Array<{ id: number; out: boolean; message: string }> = [
    { id: 100, out: false, message: "旧消息" },
  ];
  const client = {
    async getMessages() {
      return history.slice().sort((a, b) => a.id - b.id);
    },
    async sendMessage(_entity: unknown, params: { message: string }) {
      history.push({ id: 101, out: true, message: params.message });
      history.push({ id: 102, out: false, message: "签到成功" });
      history.push({ id: 103, out: false, message: "当前积分：123" });
      return { id: 101 };
    },
    async deleteMessages() {
      return undefined;
    },
    get connected() {
      return true;
    },
  };
  const outcome = await executeTask(
    client as never,
    makeTask({ successKeywords: ["签到成功"] }),
    {
      entity: { id: 1, username: "bot", className: "User", bot: true } as never,
      hooks: { log: () => undefined },
      pollIntervalMs: 30,
      stepWaitMs: 400,
    },
  );
  assert.equal(outcome.ok, true, outcome.detail);
  assert.deepEqual(
    outcome.replies.map((item) => [item.stepIndex, item.text]),
    [
      [0, "签到成功"],
      [0, "当前积分：123"],
    ],
  );
  assert.equal(outcome.replyId, 103);
  assert.equal(outcome.replyText, "当前积分：123");
  assert.equal(outcome.replyFullText, "当前积分：123");
});

test("执行器：首条回复为空文本时继续等待并记录后续非空回复", async () => {
  const history: Array<{ id: number; out: boolean; message: string }> = [
    { id: 100, out: false, message: "旧消息" },
  ];
  const client = {
    async getMessages() {
      return history.slice().sort((a, b) => a.id - b.id);
    },
    async sendMessage(_entity: unknown, params: { message: string }) {
      history.push({ id: 101, out: true, message: params.message });
      history.push({ id: 102, out: false, message: "" });
      setTimeout(() => {
        history.push({ id: 103, out: false, message: "当前积分：456" });
      }, 20);
      return { id: 101 };
    },
    async deleteMessages() {
      return undefined;
    },
    get connected() {
      return true;
    },
  };
  const outcome = await executeTask(client as never, makeTask(), {
    entity: { id: 1, username: "bot", className: "User", bot: true } as never,
    hooks: { log: () => undefined },
    pollIntervalMs: 30,
    stepWaitMs: 500,
  });
  assert.equal(outcome.ok, true, outcome.detail);
  assert.deepEqual(
    outcome.replies.map((item) => [item.stepIndex, item.text]),
    [[0, "当前积分：456"]],
  );
  assert.equal(outcome.replyId, 103);
  assert.equal(outcome.replyText, "当前积分：456");
  assert.equal(outcome.replyFullText, "当前积分：456");
});

test("执行器：首条回复到达后再异步补发第二条时继续收齐", async () => {
  const history: Array<{ id: number; out: boolean; message: string }> = [
    { id: 100, out: false, message: "旧消息" },
  ];
  const client = {
    async getMessages() {
      return history.slice().sort((a, b) => a.id - b.id);
    },
    async sendMessage(_entity: unknown, params: { message: string }) {
      history.push({ id: 101, out: true, message: params.message });
      history.push({ id: 102, out: false, message: "签到成功" });
      setTimeout(() => {
        history.push({ id: 103, out: false, message: "当前积分：789" });
      }, 20);
      return { id: 101 };
    },
    async deleteMessages() {
      return undefined;
    },
    get connected() {
      return true;
    },
  };
  const outcome = await executeTask(client as never, makeTask(), {
    entity: { id: 1, username: "bot", className: "User", bot: true } as never,
    hooks: { log: () => undefined },
    pollIntervalMs: 30,
    stepWaitMs: 500,
  });
  assert.equal(outcome.ok, true, outcome.detail);
  assert.deepEqual(
    outcome.replies.map((item) => [item.stepIndex, item.text]),
    [
      [0, "签到成功"],
      [0, "当前积分：789"],
    ],
  );
  assert.equal(outcome.replyId, 103);
  assert.equal(outcome.replyText, "当前积分：789");
  assert.equal(outcome.replyFullText, "当前积分：789");
});
