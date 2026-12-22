/** 通知测试：精简样例内容与渠道渲染 */
import assert from "node:assert/strict";
import { test } from "./harness.ts";
import { buildTestMessage } from "../backend/notify/test.ts";
import { failureNoticeText } from "../backend/notify/events.ts";
import { DEFAULT_SETTINGS } from "../backend/types.ts";
import { buildWebhookBody } from "../backend/notify/webhook.ts";

test("buildTestMessage：最简结构（摘要 / 引用 / 明细 / 备注 / 时间）且不含配置诊断", () => {
  const sample = buildTestMessage({
    ...DEFAULT_SETTINGS,
    notifyWebhook: "https://open.feishu.cn/open-apis/bot/v2/hook/x",
    notifyWebhookKind: "feishu",
    notifyWebhookSecret: "SEC123",
    notifyEvents: ["run_failed", "daily_digest"],
    timezone: 8,
  });
  assert.equal(sample.title, "🧪 通知测试");
  assert.equal(sample.tone, "info");
  assert.equal(sample.card.summary, "这是一条测试通知，收到说明推送链路是通的。");
  assert.equal(sample.card.quote, "引用样式示例：机器人回复内容");
  assert.deepEqual(sample.card.bullets, []);
  assert.deepEqual(sample.card.rows, []);
  assert.equal(sample.card.footnotes[0], "正式通知只在勾选的事件发生时推送。");
  assert.equal(sample.card.footnotes[1], "来自 TG 签到台 · 通知测试");
  assert.match(sample.card.footnotes[2], /^时间：\d+\/\d+ \d{2}:\d{2}$/);
  const text = sample.text;
  assert.doesNotMatch(text, /Webhook|Telegram|已勾选通知|加签|示例任务|连续失败|下次执行/);
  const order = [
    "这是一条测试通知，收到说明推送链路是通的。",
    "引用样式示例：机器人回复内容",
    "正式通知只在勾选的事件发生时推送。",
    "来自 TG 签到台 · 通知测试",
    "时间：",
  ].map((item) => text.indexOf(item));
  assert.ok(order.every((idx, i) => idx >= 0 && (i === 0 || idx > order[i - 1])), "摘要 → 引用 → 明细 → 备注 → 时间");
});

test("failureNoticeText：有机器人回复时附在原因后面", () => {
  const text = failureNoticeText("未匹配到关键词（签到成功）", "请先绑定账号\n发送 /bind 完成绑定");
  assert.equal(text, "未匹配到关键词（签到成功）\n机器人回复：请先绑定账号\n发送 /bind 完成绑定");
});

test("failureNoticeText：没有回复 / 空白回复时只留原因", () => {
  assert.equal(failureNoticeText("执行超时", null), "执行超时");
  assert.equal(failureNoticeText("执行超时", ""), "执行超时");
  assert.equal(failureNoticeText("执行超时", "   "), "执行超时");
});

test("failureNoticeText：原因 300 字、回复 500 字分别截断", () => {
  const reason = "因".repeat(400);
  const reply = "回".repeat(600);
  const text = failureNoticeText(reason, reply);
  const [line1, line2] = text.split("\n");
  assert.equal(line1.length, 300);
  assert.equal(line2, `机器人回复：${"回".repeat(500)}…`);
});


test("buildTestMessage：各渠道按最简结构渲染且不重复", () => {
  const base = {
    ...DEFAULT_SETTINGS,
    notifyWebhook: "https://example.com/hook",
    notifyEvents: ["run_failed"],
  };
  const sample = buildTestMessage({ ...base, notifyWebhookKind: "dingtalk", timezone: 8 });

  const ding = JSON.parse(buildWebhookBody("dingtalk", { ...sample, event: "notify_test", at: 1 }));
  assert.equal(ding.msgtype, "markdown");
  assert.match(ding.markdown.text, /^### 🧪 通知测试/);
  assert.match(ding.markdown.text, /\*\*这是一条测试通知，收到说明推送链路是通的。\*\*/);
  assert.match(ding.markdown.text, /^> 引用样式示例：机器人回复内容$/m);
  assert.match(ding.markdown.text, /^- 正式通知只在勾选的事件发生时推送。$/m);
  assert.match(ding.markdown.text, /^- 来自 TG 签到台 · 通知测试$/m);
  const dingText = ding.markdown.text as string;
  const dingOrder = [
    "这是一条测试通知",
    "引用样式示例：机器人回复内容",
    "正式通知只在勾选的事件发生时推送。",
    "来自 TG 签到台 · 通知测试",
    "时间：",
  ].map((item) => dingText.indexOf(item));
  assert.ok(dingOrder.every((idx, i) => idx >= 0 && (i === 0 || idx > dingOrder[i - 1])), "钉钉顺序正确");
  assert.equal(dingText.split("引用样式示例").length - 1, 1);
  assert.equal(dingText.split("来自 TG 签到台").length - 1, 1);
  assert.doesNotMatch(dingText, /Webhook|Telegram|已勾选通知|示例任务/);

  const wecom = JSON.parse(buildWebhookBody("wecom", { ...sample, event: "notify_test", at: 1 }));
  assert.equal(wecom.msgtype, "markdown");
  assert.match(wecom.markdown.content, /^<font color="comment">🧪 通知测试/);
  assert.match(wecom.markdown.content, /^> 引用样式示例：机器人回复内容$/m);
  assert.match(wecom.markdown.content, /^• 正式通知只在勾选的事件发生时推送。$/m);
  assert.doesNotMatch(wecom.markdown.content, /Webhook|示例任务/);

  const feishu = JSON.parse(buildWebhookBody("feishu", { ...sample, event: "notify_test", at: 1 }));
  assert.equal(feishu.msg_type, "interactive");
  assert.equal(feishu.card.header.template, "blue");
  const elements = feishu.card.elements as Array<{ tag: string; text?: { content?: string }; elements?: Array<{ content?: string }> }>;
  assert.equal(elements.some((item) => Array.isArray((item as { fields?: unknown[] }).fields)), false, "没有 fields 重复区");
  assert.deepEqual(elements.map((item) => item.tag), ["div", "div", "note"], "摘要 / 引用 / 备注各一块");
  assert.match(elements[0].text?.content ?? "", /这是一条测试通知/);
  assert.match(elements[1].text?.content ?? "", /\*\*引用\*\*\n引用样式示例：机器人回复内容/);
  const note = elements[2].elements?.[0]?.content ?? "";
  const noteOrder = ["正式通知只在勾选的事件发生时推送。", "来自 TG 签到台 · 通知测试", "时间："]
    .map((item) => note.indexOf(item));
  assert.ok(noteOrder.every((idx, i) => idx >= 0 && (i === 0 || idx > noteOrder[i - 1])), "飞书备注顺序正确");
  const feishuText = JSON.stringify(feishu.card);
  assert.equal(feishuText.split("正式通知只在勾选的事件发生时推送。").length - 1, 1, "明细只出现一次");
  assert.equal(feishuText.split("来自 TG 签到台 · 通知测试").length - 1, 1, "备注只出现一次");
  assert.doesNotMatch(feishuText, /Webhook|Telegram|已勾选通知|示例任务/);

  const generic = JSON.parse(buildWebhookBody("generic", { ...sample, event: "notify_test", at: 1 }));
  assert.equal(generic.event, "notify_test");
  assert.equal(generic.tone, "info");
  assert.equal(generic.card.quote, sample.card.quote);
  assert.match(generic.message, /引用样式示例：机器人回复内容/);
  assert.doesNotMatch(generic.message, /Webhook|示例任务/);
});
