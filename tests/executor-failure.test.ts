/**
 * 执行器：步骤失败与整体结果的判定。
 */
import assert from "node:assert/strict";
import { test } from "./harness.ts";
import { executeTask } from "../backend/telegram/executor.ts";
import { BudgetExhaustedError } from "../backend/telegram/deadline.ts";
import type { Task } from "../backend/types.ts";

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

function failingClient() {
  return {
    async getMessages() {
      return [{ id: 100, out: false, message: "旧消息" }];
    },
    async sendMessage() {
      throw new Error("CHAT_WRITE_FORBIDDEN");
    },
    async deleteMessages() {},
    get connected() {
      return true;
    },
  };
}

test("执行器：所有步骤都失败 → ok=false", async () => {
  const outcome = await executeTask(failingClient() as never, makeTask(), {
    entity: { id: 1, className: "User", bot: true } as never,
    hooks: { log: () => undefined },
    pollIntervalMs: 500,
    stepWaitMs: 500,
  });
  assert.equal(outcome.ok, false);
  assert.match(outcome.message, /执行失败/);
  assert.match(outcome.detail, /CHAT_WRITE_FORBIDDEN/);
});

test("执行器：步骤失败优先于关键词（点击失败 + 回复含关键词 → 失败）", async () => {
  let sent = false;
  const history: Array<{ id: number; out: boolean; message: string }> = [{ id: 100, out: false, message: "旧消息" }];
  const client = {
    async getMessages() {
      return sent ? [...history, { id: 200, out: false, message: "签到成功" }] : history.slice();
    },
    async sendMessage(_entity: unknown, params: { message: string }) {
      sent = true;
      history.push({ id: 101, out: true, message: params.message });
      return { id: 101 };
    },
    async deleteMessages() {},
    get connected() {
      return true;
    },
  };
  const outcome = await executeTask(
    client as never,
    makeTask({
      steps: [{ type: "text", text: "/sign" }, { type: "click", text: "立即签到" }],
      successKeywords: ["签到成功"],
    }),
    {
      entity: { id: 1, className: "User", bot: true } as never,
      hooks: { log: () => undefined },
      pollIntervalMs: 500,
      stepWaitMs: 400,
    },
  );
  assert.equal(outcome.ok, false);
  assert.match(outcome.message, /执行失败：1 个步骤出错/);
});

test("执行器：动作之后的回复命中关键词 → 成功", async () => {
  const history: Array<{ id: number; out: boolean; message: string }> = [{ id: 100, out: false, message: "旧消息" }];
  const client = {
    async getMessages() {
      return history.slice();
    },
    async sendMessage(_entity: unknown, params: { message: string }) {
      history.push({ id: 150, out: true, message: params.message });
      history.push({ id: 200, out: false, message: "签到成功" });
      return { id: 150 };
    },
    async deleteMessages() {},
    get connected() {
      return true;
    },
  };
  const outcome = await executeTask(
    client as never,
    makeTask({ steps: [{ type: "text", text: "/sign" }], successKeywords: ["签到成功"] }),
    {
      entity: { id: 1, className: "User", bot: true } as never,
      hooks: { log: () => undefined },
      pollIntervalMs: 500,
      stepWaitMs: 400,
    },
  );
  assert.equal(outcome.ok, true);
  assert.match(outcome.message, /命中关键词/);
});

test("执行器：动作之前的历史消息含关键词 → 不命中", async () => {
  const history: Array<{ id: number; out: boolean; message: string }> = [
    { id: 100, out: false, message: "旧消息" },
    { id: 150, out: false, message: "欢迎使用，签到成功！" },
  ];
  const client = {
    async getMessages() {
      return history.slice();
    },
    async sendMessage(_entity: unknown, params: { message: string }) {
      history.push({ id: 160, out: true, message: params.message });
      return { id: 160 };
    },
    async deleteMessages() {},
    get connected() {
      return true;
    },
  };
  const outcome = await executeTask(
    client as never,
    makeTask({ steps: [{ type: "text", text: "/sign" }], successKeywords: ["签到成功"] }),
    {
      entity: { id: 1, className: "User", bot: true } as never,
      hooks: { log: () => undefined },
      pollIntervalMs: 500,
      stepWaitMs: 400,
    },
  );
  assert.equal(outcome.ok, false);
  assert.match(outcome.message, /未匹配到关键词/);
});

/** 带 callback 按钮菜单的假 client：invoke 行为可配置，点击后可选原地编辑菜单文本 */
function interactiveClient(options: { invoke: () => Promise<unknown>; afterClick?: (store: MenuMessage[]) => void; helperClick?: () => Promise<unknown> }) {
  type MenuMessage = {
    id: number;
    out: boolean;
    message: string;
    replyMarkup?: unknown;
    buttons?: Array<Array<{ text?: string; click?: () => Promise<unknown> }>>;
  };
  const store: MenuMessage[] = [{ id: 100, out: false, message: "旧消息" }];
  let sentCount = 0;
  const menuButtons = {
    rows: [{ buttons: [{ text: "立即签到", data: Buffer.from("sign"), className: "KeyboardButtonCallback" }] }],
  };
  const client = {
    store,
    async getMessages(_entity: unknown, params: { limit?: number; ids?: number[] } = {}) {
      if (Array.isArray(params.ids)) return store.filter((item) => params.ids!.includes(item.id));
      return store.slice().sort((a, b) => a.id - b.id);
    },
    async sendMessage(_entity: unknown, params: { message: string }) {
      sentCount += 1;
      const id = 150 + sentCount;
      store.push({ id, out: true, message: params.message });
      store.push({
        id: 150 + sentCount + 100,
        out: false,
        message: "请选择操作",
        replyMarkup: menuButtons,
        buttons: [[{ text: "立即签到", click: () => (options.helperClick ? options.helperClick() : Promise.resolve({})) }]],
      });
      return { id };
    },
    async deleteMessages() {},
    async getInputEntity() {
      return {};
    },
    async invoke() {
      const result = await options.invoke();
      options.afterClick?.(store as never);
      return result;
    },
    get connected() {
      return true;
    },
  };
  return client;
}

test("执行器：原地编辑消息命中关键词 → 成功", async () => {
  let menuId = 0;
  const client = interactiveClient({
    invoke: async () => ({ message: "" }),
    afterClick: (store) => {
      const menu = store.find((item) => item.message === "请选择操作");
      if (!menu) return;
      menuId = menu.id;
      menu.message = "✅ 签到成功";
      delete menu.replyMarkup;
      delete menu.buttons;
    },
  });
  const outcome = await executeTask(
    client as never,
    makeTask({
      steps: [{ type: "text", text: "/sign" }, { type: "click", text: "立即签到" }],
      successKeywords: ["签到成功"],
    }),
    {
      entity: { id: 1, className: "User", bot: true } as never,
      hooks: { log: () => undefined },
      pollIntervalMs: 250,
      stepWaitMs: 400,
    },
  );
  assert.ok(menuId > 0, "菜单应已生成并点击");
  assert.equal(outcome.ok, true, outcome.detail);
  assert.match(outcome.message, /命中关键词/);
});

test("执行器：callback 超时不兜底重放 → 按点击失败上报", async () => {
  let helperClicked = false;
  const client = interactiveClient({
    invoke: async () => {
      throw new Error("BOT_RESPONSE_TIMEOUT");
    },
    helperClick: async () => {
      helperClicked = true;
      return {};
    },
  });
  const outcome = await executeTask(
    client as never,
    makeTask({ steps: [{ type: "text", text: "/sign" }, { type: "click", text: "立即签到" }] }),
    {
      entity: { id: 1, className: "User", bot: true } as never,
      hooks: { log: () => undefined },
      pollIntervalMs: 250,
      stepWaitMs: 400,
    },
  );
  assert.equal(helperClicked, false, "超时时请求可能已到达，不允许兜底重放");
  assert.equal(outcome.ok, false);
  assert.match(outcome.detail, /点击失败/);
});

test("执行器：callback 明确 400 参数错误 → 允许 teleproto 兜底", async () => {
  let helperClicked = false;
  const client = interactiveClient({
    invoke: async () => {
      throw new Error("BUTTON_DATA_INVALID");
    },
    helperClick: async () => {
      helperClicked = true;
      return { message: "已签到" };
    },
  });
  const outcome = await executeTask(
    client as never,
    makeTask({ steps: [{ type: "text", text: "/sign" }, { type: "click", text: "立即签到" }] }),
    {
      entity: { id: 1, className: "User", bot: true } as never,
      hooks: { log: () => undefined },
      pollIntervalMs: 250,
      stepWaitMs: 400,
    },
  );
  assert.equal(helperClicked, true);
  assert.equal(outcome.ok, true, outcome.detail);
});

test("执行器：callback 兜底也失败 → 点击失败", async () => {
  const client = interactiveClient({
    invoke: async () => {
      throw new Error("BUTTON_DATA_INVALID");
    },
    helperClick: async () => {
      throw new Error("CHAT_WRITE_FORBIDDEN");
    },
  });
  const outcome = await executeTask(
    client as never,
    makeTask({ steps: [{ type: "text", text: "/sign" }, { type: "click", text: "立即签到" }] }),
    {
      entity: { id: 1, className: "User", bot: true } as never,
      hooks: { log: () => undefined },
      pollIntervalMs: 250,
      stepWaitMs: 400,
    },
  );
  assert.equal(outcome.ok, false);
  assert.match(outcome.detail, /点击失败/);
});

test("执行器：键盘按钮点击发出的消息进 sent", async () => {
  const store: Array<{ id: number; out: boolean; message: string; replyMarkup?: unknown }> = [
    {
      id: 100,
      out: false,
      message: "请选择操作",
      replyMarkup: { rows: [{ buttons: [{ text: "签到", className: "KeyboardButton" }] }] },
    },
  ];
  const sentParams: Array<{ message: string; replyTo?: number }> = [];
  const client = {
    async getMessages(_entity: unknown, params: { ids?: number[] } = {}) {
      if (Array.isArray(params.ids)) return store.filter((item) => params.ids!.includes(item.id));
      return store.slice();
    },
    async sendMessage(_entity: unknown, params: { message: string; replyTo?: number }) {
      sentParams.push(params);
      store.push({ id: 205, out: true, message: params.message });
      return { id: 205 };
    },
    async deleteMessages() {},
    get connected() {
      return true;
    },
  };
  const outcome = await executeTask(
    client as never,
    makeTask({ threadId: 12, steps: [{ type: "click", text: "签到" }] }),
    {
      entity: { id: 1, className: "User", bot: true } as never,
      hooks: { log: () => undefined },
      pollIntervalMs: 250,
      stepWaitMs: 400,
    },
  );
  assert.equal(sentParams[0]?.replyTo, 12);
  assert.deepEqual(outcome.sent, [205]);
});

test("执行器：未知按钮兜底发送也保留话题", async () => {
  const store = [
    {
      id: 100,
      out: false,
      message: "请选择操作",
      replyMarkup: {
        rows: [
          {
            buttons: [
              {
                text: "继续",
                className: "KeyboardButtonUnknown",
                type: { className: "UnknownButtonType" },
              },
            ],
          },
        ],
      },
    },
  ];
  const sentParams: Array<{ message: string; replyTo?: number }> = [];
  const client = {
    async getMessages() {
      return store.slice();
    },
    async sendMessage(_entity: unknown, params: { message: string; replyTo?: number }) {
      sentParams.push(params);
      return { id: 206 };
    },
    async deleteMessages() {},
    get connected() {
      return true;
    },
  };
  const outcome = await executeTask(
    client as never,
    makeTask({
      target: { kind: "channel", id: "1", username: "group", threadId: 34 },
      steps: [{ type: "click", text: "继续" }],
    }),
    {
      entity: { id: 1, className: "Channel", megagroup: true } as never,
      hooks: { log: () => undefined },
      pollIntervalMs: 250,
      stepWaitMs: 400,
    },
  );
  assert.equal(sentParams[0]?.replyTo, 34);
  assert.equal(outcome.ok, true, outcome.detail);
});

test("执行器：等待按钮期间任务被删除 → 不点击并标记 cancelled", async () => {
  let cancelled = false;
  let calls = 0;
  let invoked = false;
  const menuButton = {
    text: "立即签到",
    data: Buffer.from("sign"),
    className: "KeyboardButtonCallback",
  };
  const client = {
    async getMessages(_entity: unknown, params: { ids?: number[] } = {}) {
      if (Array.isArray(params.ids)) return [];
      calls += 1;
      if (calls === 1) return [{ id: 100, out: false, message: "旧消息" }];
      cancelled = true;
      return [
        {
          id: 200,
          out: false,
          message: "请选择操作",
          replyMarkup: { rows: [{ buttons: [menuButton] }] },
        },
      ];
    },
    async sendMessage() {
      return { id: 150 };
    },
    async getInputEntity() {
      return {};
    },
    async invoke() {
      invoked = true;
      return {};
    },
    async deleteMessages() {},
    get connected() {
      return true;
    },
  };
  const outcome = await executeTask(
    client as never,
    makeTask({ steps: [{ type: "click", text: "立即签到" }] }),
    {
      entity: { id: 1, className: "User", bot: true } as never,
      hooks: { log: () => undefined },
      pollIntervalMs: 250,
      stepWaitMs: 400,
      isCancelled: () => cancelled,
    },
  );
  assert.equal(invoked, false);
  assert.equal(outcome.cancelled, true);
  assert.equal(outcome.ok, false);
});

test("执行器：发送后任务被删除 → 不等待最终回复并保留已发送 id", async () => {
  let cancelled = false;
  let reads = 0;
  const client = {
    async getMessages() {
      reads += 1;
      return [{ id: 100, out: false, message: "旧消息" }];
    },
    async sendMessage() {
      cancelled = true;
      return { id: 150 };
    },
    async deleteMessages() {},
    get connected() {
      return true;
    },
  };
  const outcome = await executeTask(client as never, makeTask(), {
    entity: { id: 1, className: "User", bot: true } as never,
    hooks: { log: () => undefined },
    pollIntervalMs: 250,
    stepWaitMs: 400,
    isCancelled: () => cancelled,
  });
  assert.equal(reads, 1, "发送后不应再进入最终回复轮询");
  assert.equal(outcome.cancelled, true);
  assert.deepEqual(outcome.sent, [150]);
});

test("执行器：最后一次点击的 callback 才参与关键词判定", async () => {
  type Menu = {
    id: number;
    out: boolean;
    message: string;
    replyMarkup?: unknown;
  };
  const store: Menu[] = [{ id: 100, out: false, message: "旧消息" }];
  let clickCount = 0;
  const makeMenu = (id: number, text: string) => ({
    id,
    out: false,
    message: "请选择操作",
    replyMarkup: {
      rows: [
        {
          buttons: [
            {
              text,
              data: Buffer.from(text),
              className: "KeyboardButtonCallback",
            },
          ],
        },
      ],
    },
  });
  const client = {
    async getMessages(_entity: unknown, params: { ids?: number[] } = {}) {
      if (Array.isArray(params.ids)) return store.filter((item) => params.ids!.includes(item.id));
      return store.slice().sort((a, b) => a.id - b.id);
    },
    async sendMessage(_entity: unknown, params: { message: string }) {
      store.push({ id: 150, out: true, message: params.message });
      store.push(makeMenu(200, "第一步"));
      return { id: 150 };
    },
    async getInputEntity() {
      return {};
    },
    async invoke() {
      clickCount += 1;
      if (clickCount === 1) {
        store.push(makeMenu(300, "第二步"));
        return { message: "签到成功" };
      }
      return { message: "" };
    },
    async deleteMessages() {},
    get connected() {
      return true;
    },
  };
  const outcome = await executeTask(
    client as never,
    makeTask({
      steps: [
        { type: "text", text: "/sign" },
        { type: "click", text: "第一步" },
        { type: "click", text: "第二步" },
      ],
      successKeywords: ["签到成功"],
    }),
    {
      entity: { id: 1, className: "User", bot: true } as never,
      hooks: { log: () => undefined },
      pollIntervalMs: 250,
      stepWaitMs: 400,
    },
  );
  assert.equal(outcome.ok, false, "前一次点击的 callback 不能冒充最后一次动作结果");
  assert.match(outcome.message, /未匹配到关键词/);
});

test("执行器：后续文本动作会清掉之前点击的原地编辑结果", async () => {
  const menu: {
    id: number;
    out: boolean;
    message: string;
    replyMarkup?: unknown;
  } = {
    id: 200,
    out: false,
    message: "请选择操作",
    replyMarkup: {
      rows: [
        {
          buttons: [
            {
              text: "第一步",
              data: Buffer.from("first"),
              className: "KeyboardButtonCallback",
            },
          ],
        },
      ],
    },
  };
  const store: Array<{
    id: number;
    out: boolean;
    message: string;
    replyMarkup?: unknown;
  }> = [{ id: 100, out: false, message: "旧消息" }];
  let sentCount = 0;
  const client = {
    async getMessages(_entity: unknown, params: { ids?: number[] } = {}) {
      if (Array.isArray(params.ids)) return store.filter((item) => params.ids!.includes(item.id));
      return store.slice().sort((a, b) => a.id - b.id);
    },
    async sendMessage(_entity: unknown, params: { message: string }) {
      sentCount += 1;
      const id = sentCount === 1 ? 150 : 250;
      store.push({ id, out: true, message: params.message });
      if (sentCount === 1) store.push(menu);
      return { id };
    },
    async getInputEntity() {
      return {};
    },
    async invoke() {
      menu.message = "✅ 签到成功";
      delete menu.replyMarkup;
      return { message: "" };
    },
    async deleteMessages() {},
    get connected() {
      return true;
    },
  };
  const outcome = await executeTask(
    client as never,
    makeTask({
      steps: [
        { type: "text", text: "/sign" },
        { type: "click", text: "第一步" },
        { type: "text", text: "确认" },
      ],
      successKeywords: ["签到成功"],
    }),
    {
      entity: { id: 1, className: "User", bot: true } as never,
      hooks: { log: () => undefined },
      pollIntervalMs: 250,
      stepWaitMs: 400,
    },
  );
  assert.equal(outcome.ok, false, "旧点击原地编辑的文本不能跨过后续文本动作");
});

test("执行器：从历史消息选中的按钮会重读真正被点击的消息", async () => {
  const older = {
    id: 200,
    out: false,
    message: "旧菜单",
    replyMarkup: {
      rows: [
        {
          buttons: [
            {
              text: "签到",
              data: Buffer.from("sign"),
              className: "KeyboardButtonCallback",
            },
          ],
        },
      ],
    },
  };
  const newest = {
    id: 300,
    out: false,
    message: "新菜单",
    replyMarkup: {
      rows: [
        {
          buttons: [
            {
              text: "其他",
              data: Buffer.from("other"),
              className: "KeyboardButtonCallback",
            },
          ],
        },
      ],
    },
  };
  const store = [{ id: 100, out: false, message: "旧消息" }, older, newest];
  const client = {
    async getMessages(_entity: unknown, params: { ids?: number[] } = {}) {
      if (Array.isArray(params.ids)) return store.filter((item) => params.ids!.includes(item.id));
      return store.slice().sort((a, b) => a.id - b.id);
    },
    async sendMessage() {
      return { id: 150 };
    },
    async getInputEntity() {
      return {};
    },
    async invoke() {
      older.message = "✅ 签到成功";
      delete (older as { replyMarkup?: unknown }).replyMarkup;
      return { message: "" };
    },
    async deleteMessages() {},
    get connected() {
      return true;
    },
  };
  const outcome = await executeTask(
    client as never,
    makeTask({
      steps: [{ type: "click", text: "签到" }],
      successKeywords: ["签到成功"],
    }),
    {
      entity: { id: 1, className: "User", bot: true } as never,
      hooks: { log: () => undefined },
      pollIntervalMs: 250,
      stepWaitMs: 400,
    },
  );
  assert.equal(outcome.ok, true, outcome.detail);
  assert.match(outcome.message, /命中关键词/);
});

test("执行器：链接按钮无法点击 → 步骤失败", async () => {
  const store = [
    {
      id: 100,
      out: false,
      message: "请选择操作",
      replyMarkup: { rows: [{ buttons: [{ text: "了解更多", url: "https://example.com", className: "KeyboardButtonUrl" }] }] },
    },
  ];
  const client = {
    async getMessages() {
      return store.slice();
    },
    async sendMessage() {
      return { id: 201 };
    },
    async deleteMessages() {},
    get connected() {
      return true;
    },
  };
  const outcome = await executeTask(client as never, makeTask({ steps: [{ type: "click", text: "了解更多" }] }), {
    entity: { id: 1, className: "User", bot: true } as never,
    hooks: { log: () => undefined },
    pollIntervalMs: 250,
    stepWaitMs: 400,
  });
  assert.equal(outcome.ok, false);
  assert.match(outcome.detail, /无法点击/);
});

test("执行器：没有步骤 → 明确失败", async () => {
  const outcome = await executeTask(failingClient() as never, makeTask({ steps: [] }), {
    entity: { id: 1, className: "User", bot: true } as never,
    hooks: { log: () => undefined },
  });
  assert.equal(outcome.ok, false);
  assert.match(outcome.message, /没有可执行的步骤/);
});

test("执行器：话题任务读取消息时传 topMsgId，普通任务不传", async () => {
  const makeClient = (calls: Array<Record<string, unknown>>) => {
    const history: Array<{ id: number; out: boolean; message: string }> = [{ id: 100, out: false, message: "旧消息" }];
    let nextId = 150;
    return {
      async getMessages(_entity: unknown, params: Record<string, unknown> = {}) {
        if (Array.isArray(params.ids)) return [];
        calls.push(params);
        return history.slice();
      },
      async sendMessage(_e: unknown, payload: { message: string }) {
        const sentId = nextId++;
        history.push({ id: sentId, out: true, message: payload.message });
        history.push({ id: sentId + 1, out: false, message: "签到成功" });
        return { id: sentId };
      },
      async deleteMessages() {},
      get connected() {
        return true;
      },
    };
  };
  const options = {
    entity: { id: 1, className: "User", bot: true } as never,
    hooks: { log: () => undefined },
    pollIntervalMs: 250,
    stepWaitMs: 300,
  };
  const topicCalls: Array<Record<string, unknown>> = [];
  const topic = await executeTask(
    makeClient(topicCalls) as never,
    makeTask({ threadId: 12, steps: [{ type: "text", text: "/sign" }], successKeywords: ["签到成功"] }),
    options,
  );
  assert.equal(topic.ok, true, topic.detail);
  assert.ok(topicCalls.length > 0);
  assert.ok(
    topicCalls.every((params) => params.topMsgId === 12),
    JSON.stringify(topicCalls),
  );

  const plainCalls: Array<Record<string, unknown>> = [];
  const plain = await executeTask(
    makeClient(plainCalls) as never,
    makeTask({ steps: [{ type: "text", text: "/sign" }], successKeywords: ["签到成功"] }),
    options,
  );
  assert.equal(plain.ok, true, plain.detail);
  assert.ok(plainCalls.length > 0);
  assert.ok(
    plainCalls.every((params) => params.topMsgId === undefined),
    JSON.stringify(plainCalls),
  );
});

test("执行器：点击前预读最新消息失败 → 步骤失败且不执行点击", async () => {
  const store: Array<{ id: number; out: boolean; message: string; replyMarkup?: unknown }> = [
    { id: 100, out: false, message: "旧消息" },
  ];
  let limitOneCalls = 0;
  let sentCount = 0;
  let clickInvokes = 0;
  const menuMarkup = {
    rows: [
      {
        buttons: [
          {
            text: "立即签到",
            data: Buffer.from("sign"),
            className: "KeyboardButtonCallback",
          },
        ],
      },
    ],
  };
  const client = {
    async getMessages(_entity: unknown, params: { limit?: number; ids?: number[] } = {}) {
      if (Array.isArray(params.ids)) return store.filter((item) => params.ids!.includes(item.id));
      if (params.limit === 1) {
        limitOneCalls += 1;
        if (limitOneCalls === 1) return [{ id: 100, out: false, message: "旧消息" }];
        throw new Error("transient network error");
      }
      return store.slice().sort((a, b) => a.id - b.id);
    },
    async sendMessage(_entity: unknown, params: { message: string }) {
      sentCount += 1;
      store.push({ id: 150, out: true, message: params.message });
      store.push({ id: 200, out: false, message: "请选择操作", replyMarkup: menuMarkup });
      return { id: 150 };
    },
    async getInputEntity() {
      return {};
    },
    async invoke() {
      clickInvokes += 1;
      return { message: "" };
    },
    async deleteMessages() {},
    get connected() {
      return true;
    },
  };
  const outcome = await executeTask(
    client as never,
    makeTask({
      steps: [{ type: "text", text: "/sign" }, { type: "click", text: "立即签到" }],
      successKeywords: ["签到成功"],
    }),
    {
      entity: { id: 1, className: "User", bot: true } as never,
      hooks: { log: () => undefined },
      pollIntervalMs: 50,
      stepWaitMs: 200,
    },
  );
  assert.equal(limitOneCalls, 2);
  assert.equal(sentCount, 1, "只应执行点击前的文本步骤");
  assert.equal(clickInvokes, 0, "预读最新消息失败时不能继续执行点击");
  assert.equal(outcome.ok, false);
  assert.match(outcome.message, /读取点击前最新消息失败/);
  assert.match(outcome.detail, /未执行点击/);
});

test("执行器：初始基线读取失败重试一次仍失败 → 明确失败且不发送", async () => {
  let getCalls = 0;
  let sendCalls = 0;
  const client = {
    async getMessages() {
      getCalls += 1;
      throw new Error("network down");
    },
    async sendMessage() {
      sendCalls += 1;
      return { id: 150 };
    },
    async deleteMessages() {},
    get connected() {
      return true;
    },
  };
  const outcome = await executeTask(client as never, makeTask({ steps: [{ type: "text", text: "/sign" }] }), {
    entity: { id: 1, className: "User", bot: true } as never,
    hooks: { log: () => undefined },
    pollIntervalMs: 50,
    stepWaitMs: 200,
  });
  assert.equal(getCalls, 2, "基线读取失败应重试一次");
  assert.equal(sendCalls, 0, "基线建立失败时不能发送消息");
  assert.equal(outcome.ok, false);
  assert.match(outcome.message, /读取最新消息失败/);
  assert.match(outcome.detail, /无法建立执行基线/);
});

test("执行器：点击失败后不再空等新菜单且不执行后续步骤", async () => {
  const store = [
    {
      id: 100,
      out: false,
      message: "请选择操作",
      replyMarkup: {
        rows: [
          {
            buttons: [{ text: "了解更多", url: "https://example.com", className: "KeyboardButtonUrl" }],
          },
        ],
      },
    },
  ];
  const sent: string[] = [];
  const client = {
    async getMessages() {
      return store.slice();
    },
    async sendMessage(_entity: unknown, params: { message: string }) {
      sent.push(params.message);
      return { id: 150 };
    },
    async deleteMessages() {},
    get connected() {
      return true;
    },
  };
  const start = Date.now();
  const outcome = await executeTask(
    client as never,
    makeTask({
      steps: [
        { type: "click", text: "了解更多" },
        { type: "text", text: "后续不应该发送" },
      ],
    }),
    {
      entity: { id: 1, className: "User", bot: true } as never,
      hooks: { log: () => undefined },
      pollIntervalMs: 50,
      stepWaitMs: 1_000,
    },
  );
  assert.equal(outcome.ok, false);
  assert.match(outcome.detail, /无法点击/);
  assert.deepEqual(sent, [], "点击失败后不应继续执行后续步骤");
  assert.ok(Date.now() - start < 800, "点击失败后不应空等完整 stepWait");
});

test("执行器：最后一步发送前预算耗尽 → timeout 且 sideEffect=false", async () => {
  const client = {
    async getMessages() {
      return [{ id: 100, out: false, message: "旧消息" }];
    },
    async sendMessage(): Promise<never> {
      throw new BudgetExhaustedError(10);
    },
    async deleteMessages() {},
    get connected() {
      return true;
    },
  };
  const outcome = await executeTask(
    client as never,
    makeTask({ steps: [{ type: "text", text: "签到" }], successKeywords: ["签到成功"] }),
    {
      entity: { id: 1, className: "User", bot: true } as never,
      hooks: { log: () => undefined },
      pollIntervalMs: 100,
      stepWaitMs: 500,
    },
  );
  assert.equal(outcome.ok, false);
  assert.equal(outcome.failureKind, "timeout");
  assert.equal(outcome.sideEffect, false, "RPC 未启动不能标记副作用");
  assert.match(outcome.message, /超出时间预算/);
});

test("执行器：预算耗尽后立即结束，不再 sleep stepDelay", async () => {
  let attempts = 0;
  const client = {
    async getMessages() {
      return [{ id: 100, out: false, message: "旧消息" }];
    },
    async sendMessage(): Promise<never> {
      attempts += 1;
      throw new BudgetExhaustedError(5);
    },
    async deleteMessages() {},
    get connected() {
      return true;
    },
  };
  const started = Date.now();
  const outcome = await executeTask(
    client as never,
    makeTask({
      steps: [{ type: "text", text: "签到" }, { type: "text", text: "后续步骤" }],
      stepDelaySeconds: 4,
    }),
    {
      entity: { id: 1, className: "User", bot: true } as never,
      hooks: { log: () => undefined },
      pollIntervalMs: 100,
      stepWaitMs: 500,
    },
  );
  const elapsed = Date.now() - started;
  assert.equal(outcome.ok, false);
  assert.equal(outcome.failureKind, "timeout");
  assert.equal(outcome.sideEffect, false);
  assert.equal(attempts, 1, "预算耗尽后不应继续执行后续步骤");
  assert.ok(elapsed < 800, `预算耗尽后不应等待步骤间隔，实际 ${elapsed}ms`);
});

test("执行器：点击回调前预算耗尽 → timeout 且 sideEffect=false", async () => {
  const menu = {
    id: 101,
    out: false,
    message: "请选择操作",
    replyMarkup: { rows: [{ buttons: [{ text: "立即签到", data: Buffer.from("sign") }] }] },
  };
  const client = {
    async getMessages(_entity: unknown, params: { ids?: number[] } = {}) {
      if (Array.isArray(params.ids)) return [menu].filter((item) => params.ids!.includes(item.id));
      return [{ id: 100, out: false, message: "旧消息" }, menu];
    },
    async sendMessage() {
      return { id: 150 };
    },
    async getInputEntity() {
      return {};
    },
    async invoke(): Promise<never> {
      throw new BudgetExhaustedError(5);
    },
    async deleteMessages() {},
    get connected() {
      return true;
    },
  };
  const outcome = await executeTask(
    client as never,
    makeTask({ steps: [{ type: "click", text: "立即签到" }] }),
    {
      entity: { id: 1, className: "User", bot: true } as never,
      hooks: { log: () => undefined },
      pollIntervalMs: 100,
      stepWaitMs: 500,
    },
  );
  assert.equal(outcome.ok, false);
  assert.equal(outcome.failureKind, "timeout");
  assert.equal(outcome.sideEffect, false, "invoke 在预算检查阶段被拒绝，未真正点击");
});

test("执行器：两次点击时第一次的原地编辑不能冒充最后一次动作结果", async () => {
  type Menu = {
    id: number;
    out: boolean;
    message: string;
    replyMarkup?: unknown;
  };
  const firstMenu: Menu = {
    id: 200,
    out: false,
    message: "请选择操作",
    replyMarkup: {
      rows: [
        {
          buttons: [
            { text: "第一步", data: Buffer.from("step1"), className: "KeyboardButtonCallback" },
          ],
        },
      ],
    },
  };
  const secondMenu: Menu = {
    id: 300,
    out: false,
    message: "请选择操作",
    replyMarkup: {
      rows: [
        {
          buttons: [
            { text: "第二步", data: Buffer.from("step2"), className: "KeyboardButtonCallback" },
          ],
        },
      ],
    },
  };
  const store: Menu[] = [{ id: 100, out: false, message: "旧消息" }, firstMenu];
  let clickCount = 0;
  const client = {
    async getMessages(_entity: unknown, params: { ids?: number[] } = {}) {
      if (Array.isArray(params.ids)) return store.filter((item) => params.ids!.includes(item.id));
      return store.slice().sort((a, b) => a.id - b.id);
    },
    async sendMessage(_entity: unknown, params: { message: string }) {
      store.push({ id: 150, out: true, message: params.message });
      return { id: 150 };
    },
    async getInputEntity() {
      return {};
    },
    async invoke() {
      clickCount += 1;
      if (clickCount === 1) {
        firstMenu.message = "完成A";
        delete firstMenu.replyMarkup;
        store.push(secondMenu);
        return { message: "" };
      }
      // 第二次点击无 callback、无原地编辑：没有本次动作之后的成功回执
      return { message: "" };
    },
    async deleteMessages() {},
    get connected() {
      return true;
    },
  };
  const outcome = await executeTask(
    client as never,
    makeTask({
      steps: [
        { type: "text", text: "/sign" },
        { type: "click", text: "第一步" },
        { type: "click", text: "第二步" },
      ],
      successKeywords: ["完成A"],
    }),
    {
      entity: { id: 1, className: "User", bot: true } as never,
      hooks: { log: () => undefined },
      pollIntervalMs: 50,
      stepWaitMs: 200,
    },
  );
  assert.equal(clickCount, 2);
  assert.equal(outcome.ok, false, "第一次点击的原地编辑不能跨过第二次点击");
  assert.match(outcome.message, /未匹配到关键词/);
});
