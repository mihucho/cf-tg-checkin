/** 系统通知事件内容：统一模型 / 时间只出现一次 / 各事件信息完整 */
import assert from "node:assert/strict";
import { test } from "./harness.ts";
import {
  NOTIFY_TEXT_LIMIT,
  buildAutoPausedContent,
  buildConnectionProblemContent,
  buildMonitorAutoPauseContent,
  buildMonitorHitContent,
  buildMetricAlertContent,
  buildRunFailedContent,
  buildRunRecoveredContent,
  buildRunSuccessContent,
  buildStorageWarningContent,
  buildSuccessRateLowContent,
  finalizeNotifyContent,
  draftToContent,
  renderTelegramText,
  simpleContent,
} from "../backend/notify/content.ts";
import { buildWebhookBody } from "../backend/notify/webhook.ts";
import { buildDigest } from "../backend/notify/digest.ts";
import { buildTestMessage } from "../backend/notify/test.ts";
import { DEFAULT_SETTINGS } from "../backend/types.ts";

const TZ = 8;
const NOW = Date.UTC(2026, 9, 24, 12, 0, 0); // UTC+8 20:00
const TIME_LINE = "时间：10/24 20:00";

function countTime(text: string): number {
  return text.split("时间：").length - 1;
}

test("finalizeNotifyContent：时间只追加一次，telegram 与卡片两边一致", () => {
  const content = finalizeNotifyContent(
    simpleContent("⚠️ 测试", "第一行\n第二行"),
    { now: NOW, timezone: TZ },
  );
  assert.equal(countTime(content.text), 1);
  assert.ok(content.text.endsWith(TIME_LINE));
  assert.equal(content.card.footnotes.filter((line) => line.startsWith("时间：")).length, 1);
  assert.equal(content.card.footnotes[content.card.footnotes.length - 1], TIME_LINE);
});

test("finalizeNotifyContent：标题 + 正文总长不超过上限，时间行保留", () => {
  const long = "长".repeat(3000);
  const content = finalizeNotifyContent(
    simpleContent("长通知", long),
    { now: NOW, timezone: TZ },
  );
  assert.ok(`${content.title}\n${content.text}`.length <= NOTIFY_TEXT_LIMIT);
  assert.ok(content.text.endsWith(TIME_LINE));
  assert.equal(countTime(content.text), 1);
});

test("执行失败：目标 / 原因 / 机器人回复 / 连续失败 / 下次执行 / 自动重试", () => {
  const content = finalizeNotifyContent(
    buildRunFailedContent({
      taskName: "每日签到",
      taskId: 7,
      failedTargets: ["@group_a", "@group_b"],
      totalTargets: 3,
      reason: "未匹配到关键词",
      reply: "请先绑定账号",
      streak: 2,
      durationMs: 1500,
      nextRunAt: Date.UTC(2026, 9, 25, 1, 30),
      retried: true,
      timezone: TZ,
    }),
    { now: NOW, timezone: TZ },
  );
  assert.equal(content.title, "⚠️ 任务「每日签到」自动重试后仍失败");
  assert.match(content.text, /目标：@group_a、@group_b（共 3 个目标，失败 2 个）/);
  assert.match(content.text, /失败原因：未匹配到关键词/);
  assert.match(content.text, /机器人回复：请先绑定账号/);
  assert.match(content.text, /连续失败：2 次/);
  assert.match(content.text, /自动重试：已自动重试，仍失败/);
  assert.match(content.text, /耗时：1\.5 秒/);
  assert.match(content.text, /下次执行：10\/25 09:30/);
  assert.equal(countTime(content.text), 1);
  assert.match(content.card.footnotes.join("\n"), /下次执行：10\/25 09:30/);
  // 飞书卡片能看到摘要和字段，钉钉/企微 markdown 能看到明细与时间
  const feishu = JSON.parse(buildWebhookBody("feishu", { ...content, at: NOW }));
  assert.equal(feishu.msg_type, "interactive");
  assert.match(JSON.stringify(feishu.card), /自动重试后仍失败/);
  const dingtalk = JSON.parse(buildWebhookBody("dingtalk", { ...content, at: NOW }));
  assert.equal(dingtalk.msgtype, "markdown");
  assert.equal(countTime(dingtalk.markdown.text), 1);
  assert.match(dingtalk.markdown.text, /- 时间：10\/24 20:00/);
});

test("执行成功 / 恢复：结果、耗时、下次执行与之前连续失败次数", () => {
  const success = finalizeNotifyContent(
    buildRunSuccessContent({
      taskName: "每日签到",
      taskId: 7,
      result: "签到成功",
      durationMs: 2300,
      nextRunAt: Date.UTC(2026, 9, 25, 1, 30),
      timezone: TZ,
    }),
    { now: NOW, timezone: TZ },
  );
  assert.equal(success.title, "✅ 任务「每日签到」执行成功");
  assert.match(success.text, /结果：签到成功/);
  assert.match(success.text, /耗时：2\.3 秒/);
  assert.match(success.text, /下次执行：10\/25 09:30/);

  const recovered = finalizeNotifyContent(
    buildRunRecoveredContent({
      taskName: "每日签到",
      taskId: 7,
      previousStreak: 3,
      result: "签到成功",
      durationMs: 900,
      nextRunAt: null,
      timezone: TZ,
    }),
    { now: NOW, timezone: TZ },
  );
  assert.equal(recovered.title, "✅ 任务「每日签到」恢复正常");
  assert.match(recovered.text, /之前连续失败：3 次/);
  assert.match(recovered.text, /本次结果：签到成功/);
  assert.doesNotMatch(recovered.text, /下次执行：/);
});

test("自动暂停：连续失败次数、最后原因、恢复指引", () => {
  const content = finalizeNotifyContent(
    buildAutoPausedContent({
      taskName: "每日签到",
      taskId: 7,
      streak: 3,
      reason: "未匹配到关键词",
    }),
    { now: NOW, timezone: TZ },
  );
  assert.equal(content.title, "⏸ 任务「每日签到」已自动暂停");
  assert.match(content.text, /连续失败：3 次/);
  assert.match(content.text, /最后失败原因：未匹配到关键词/);
  assert.match(content.text, /恢复指引：排查后到任务详情里重新启用/);
});

test("会话过期 / 连接异常：影响范围、原因、后续动作", () => {
  const session = finalizeNotifyContent(
    buildConnectionProblemContent("session_expired", { affectedCount: 4, reason: "AUTH_KEY_UNREGISTERED" }),
    { now: NOW, timezone: TZ },
  );
  assert.match(session.text, /影响范围：全部 4 个任务/);
  assert.match(session.text, /原因：AUTH_KEY_UNREGISTERED/);
  assert.match(session.text, /后续动作：到「账号」页重新登录/);

  const connection = finalizeNotifyContent(
    buildConnectionProblemContent("connection_error", { taskName: "每日签到", reason: "ETIMEDOUT" }),
    { now: NOW, timezone: TZ },
  );
  assert.match(connection.text, /影响范围：任务「每日签到」/);
  assert.match(connection.text, /后续动作：通常是网络\/机房问题/);
});

test("存储告警：已用 / 阈值 / 百分比 / 日志条数与任务数", () => {
  const content = finalizeNotifyContent(
    buildStorageWarningContent({
      bytes: 2 * 1024 * 1024,
      percent: 12.5,
      threshold: 10,
      logCount: 321,
      taskCount: 5,
      monitorCount: 2,
    }),
    { now: NOW, timezone: TZ },
  );
  assert.match(content.text, /已用 2\.0 MB（约 12\.5%，阈值 10%）/);
  assert.match(content.text, /当前占用：日志 321 条 · 任务 5 个 · 监控 2 个/);
});

test("成功率告警：保留统计并补下次执行时间", () => {
  const content = finalizeNotifyContent(
    buildSuccessRateLowContent({
      taskName: "每日签到",
      taskId: 7,
      rate: { taskId: 7, name: "每日签到", ok: 2, fail: 4, total: 6, rate: 33 },
      threshold: 60,
      windowDays: 7,
      nextRunAt: Date.UTC(2026, 9, 25, 1, 30),
      timezone: TZ,
    }),
    { now: NOW, timezone: TZ },
  );
  assert.match(content.text, /最近 7 天执行 6 次：成功 2 · 失败 4（成功率 33%，低于阈值 60%）/);
  assert.match(content.text, /下次执行：10\/25 09:30/);
});

test("指标告警：目标、当前值、上次值/变化、阈值齐全", () => {
  const threshold = finalizeNotifyContent(
    buildMetricAlertContent({
      kind: "metric_threshold",
      taskName: "每日签到",
      taskId: 7,
      ruleName: "积分",
      targetLabel: "@group_a",
      currentText: "2000 分",
      previousText: "1200 分",
      deltaText: "+800 分",
      threshold: { side: "above", limitText: "1500 分" },
    }),
    { now: NOW, timezone: TZ },
  );
  assert.match(threshold.text, /目标：@group_a/);
  assert.match(threshold.text, /当前值：2000 分/);
  assert.match(threshold.text, /上次值：1200 分/);
  assert.match(threshold.text, /变化：\+800 分/);
  assert.match(threshold.text, /阈值：上限 1500 分/);
  assert.equal(countTime(threshold.text), 1);

  const changed = finalizeNotifyContent(
    buildMetricAlertContent({
      kind: "metric_changed",
      taskName: "每日签到",
      taskId: 7,
      ruleName: "积分",
      targetLabel: "@group_a",
      currentText: "2000 分",
      previousText: "1200 分",
      deltaText: "+800 分",
    }),
    { now: NOW, timezone: TZ },
  );
  assert.equal(changed.title, "📊 指标变化：任务「每日签到」· 积分");
  assert.match(changed.text, /当前值：2000 分/);
  assert.match(changed.text, /上次值：1200 分/);
  assert.match(changed.text, /变化：\+800 分/);
});

test("监控命中：来源、关键词、摘要、原消息链接、去向与转发结果", () => {
  const content = finalizeNotifyContent(
    buildMonitorHitContent({
      monitorName: "优惠监控",
      source: "@some_channel",
      terms: ["优惠", "限免"],
      excerpt: "优惠 限免 今日有效",
      link: "https://t.me/some_channel/12",
      destination: "收藏夹",
      delivery: { forwarded: true, via: "forward", status: "confirmed" },
    }),
    { now: NOW, timezone: TZ },
  );
  assert.equal(content.title, "🔔 监控命中：优惠监控");
  assert.match(content.text, /来源：@some_channel/);
  assert.match(content.text, /关键词：优惠、限免/);
  assert.match(content.text, /内容：优惠 限免 今日有效/);
  assert.match(content.text, /原消息：https:\/\/t\.me\/some_channel\/12/);
  assert.match(content.text, /去向：收藏夹/);
  assert.match(content.text, /转发结果：已转发/);

  const copy = buildMonitorHitContent({
    monitorName: "优惠监控",
    source: "@some_channel",
    terms: ["优惠"],
    excerpt: "优惠",
    destination: "@target_group",
    delivery: { forwarded: true, via: "copy", status: "confirmed" },
  });
  assert.match(copy.text, /转发结果：来源禁止转发，已复制文本并附原消息链接/);

  const limited = buildMonitorHitContent({
    monitorName: "优惠监控",
    source: "@some_channel",
    terms: ["优惠"],
    excerpt: "优惠",
    destination: "收藏夹",
    delivery: { forwarded: false, status: "pending", limitReached: true },
  });
  assert.match(limited.text, /转发结果：达到每日转发上限，未转发/);

  const pause = buildMonitorAutoPauseContent("优惠监控");
  assert.equal(pause.title, "⏸️ 监控已自动暂停：优惠监控");
  assert.match(pause.text, /1 小时内命中超过 100 条/);
});

test("日报 / 测试通知也带唯一时间，通用 JSON 的 message 带完整正文", () => {
  const digest = buildDigest(
    { ok: 1, fail: 0, failedTasks: [], totalTasks: 2, enabledTasks: 2, nextRunAt: null },
    { timezone: TZ, now: NOW },
  );
  assert.equal(countTime(digest.text), 1);
  assert.equal(countTime(JSON.stringify(digest.card)), 1);

  const sample = buildTestMessage({ ...DEFAULT_SETTINGS, timezone: TZ });
  assert.equal(countTime(sample.text), 1);

  const generic = JSON.parse(
    buildWebhookBody("generic", {
      taskId: 7,
      taskName: "每日签到",
      title: digest.title,
      text: digest.text,
      card: digest.card,
      ok: true,
      at: NOW,
    }),
  );
  assert.equal(generic.message, digest.text);
  assert.equal(generic.text, `${digest.title}\n${digest.text}`);
  assert.equal(countTime(generic.message), 1);
  assert.equal(countTime(generic.text), 1);
});


/* ------------------------------------------------ 渠道样式与 tone */

test("渠道样式：钉钉 markdown 标题/摘要/列表/引用，各 tone 不依赖颜色", () => {
  const content = finalizeNotifyContent(
    draftToContent({
      title: "⚠️ 任务「每日签到」执行失败",
      tone: "danger",
      summary: "任务执行失败",
      rows: [{ label: "目标", value: "@example_bot" }],
      bullets: ["目标：@example_bot", "连续失败：2 次"],
      quote: "失败原因：未匹配到关键词\n机器人回复：请重试",
      footnotes: ["下次执行：10/25 09:30"],
    }),
    { now: NOW, timezone: TZ },
  );
  const body = JSON.parse(buildWebhookBody("dingtalk", { ...content, at: NOW }));
  assert.equal(body.msgtype, "markdown");
  assert.equal(body.markdown.title, content.title, "title 字段是纯标题");
  assert.match(body.markdown.text, /^### ⚠️ 任务「每日签到」执行失败/);
  assert.match(body.markdown.text, /\*\*任务执行失败\*\*/);
  assert.match(body.markdown.text, /^- 目标：@example\\_bot$/m);
  assert.match(body.markdown.text, /^> 失败原因：未匹配到关键词$/m);
  assert.match(body.markdown.text, /^> 机器人回复：请重试$/m);
  assert.equal(countTime(body.markdown.text), 1);
  assert.match(body.markdown.text, /- 时间：10\/24 20:00$/m);
});

test("渠道样式：企业微信按 tone 选颜色、不用 ###、列表用 •、引用块", () => {
  const cases = [
    ["danger", "warning"],
    ["warning", "warning"],
    ["success", "info"],
    ["info", "comment"],
  ] as const;
  for (const [tone, color] of cases) {
    const content = finalizeNotifyContent(
      draftToContent({
        title: "标题",
        tone,
        summary: "一行汇总",
        bullets: ["明细一", "明细二"],
        quote: "引用一行\n引用二行",
        footnotes: ["备注"],
      }),
      { now: NOW, timezone: TZ },
    );
    const body = JSON.parse(buildWebhookBody("wecom", { ...content, at: NOW }));
    assert.equal(body.msgtype, "markdown");
    assert.ok(body.markdown.content.startsWith(`<font color="${color}">标题</font>`));
    assert.doesNotMatch(body.markdown.content, /^###/m);
    assert.match(body.markdown.content, /\*\*一行汇总\*\*/);
    assert.match(body.markdown.content, /^• 明细一$/m);
    assert.match(body.markdown.content, /^> 引用一行$/m);
    assert.match(body.markdown.content, /^> 引用二行$/m);
  }
});

test("渠道样式：企业微信内容按 4096 字节截断", () => {
  const content = finalizeNotifyContent(
    draftToContent({
      title: "长内容",
      tone: "danger",
      bullets: ["长".repeat(3000)],
    }),
    { now: NOW, timezone: TZ },
  );
  const body = JSON.parse(buildWebhookBody("wecom", { ...content, at: NOW }));
  assert.ok(new TextEncoder().encode(body.markdown.content).length <= 4096);
  assert.ok(body.markdown.content.endsWith("…"));
});

test("渠道样式：飞书 header 按 tone 换色，含摘要/fields/明细/引用/note", () => {
  const templates = { danger: "red", warning: "orange", success: "green", info: "blue" } as const;
  for (const tone of ["danger", "warning", "success", "info"] as const) {
    const content = finalizeNotifyContent(
      draftToContent({
        title: "事件标题",
        tone,
        summary: "摘要",
        rows: [{ label: "目标", value: "@example_bot" }],
        bullets: ["明细"],
        quote: "机器人回复：内容",
        footnotes: ["备注"],
      }),
      { now: NOW, timezone: TZ },
    );
    const body = JSON.parse(buildWebhookBody("feishu", { ...content, at: NOW }));
    assert.equal(body.msg_type, "interactive");
    assert.equal(body.card.header.template, templates[tone]);
    assert.equal(body.card.header.title.content, "事件标题");
    const fields = body.card.elements.find((item: { fields?: unknown[] }) => Array.isArray(item.fields));
    assert.ok(fields?.fields.length);
    assert.match(JSON.stringify(body.card.elements), /明细/);
    assert.match(JSON.stringify(body.card.elements), /引用/);
    assert.match(JSON.stringify(body.card.elements), /备注/);
  }
});

test("渠道样式：Markdown 转义用户文本并收敛换行", () => {
  const content = finalizeNotifyContent(
    draftToContent({
      title: "任务 *加粗* #1",
      tone: "danger",
      bullets: ["任务：**异常** #标签\n第二行"],
      quote: "回复 *第一行*\n> 注入行",
    }),
    { now: NOW, timezone: TZ },
  );
  const ding = JSON.parse(buildWebhookBody("dingtalk", { ...content, at: NOW }));
  assert.match(ding.markdown.text, /^### 任务 \\\*加粗\\\* \\#1$/m);
  assert.match(ding.markdown.text, /^- 任务：\\\*\\\*异常\\\*\\\* \\#标签 第二行$/m);
  assert.match(ding.markdown.text, /^> 回复 \\\*第一行\\\*$/m);
  assert.match(ding.markdown.text, /^> \\> 注入行$/m);
  // 引用块没有被注入的第二行打断成独立段落
  assert.doesNotMatch(ding.markdown.text, /\n> 注入行/);

  const feishu = JSON.parse(buildWebhookBody("feishu", { ...content, at: NOW }));
  const detailText = feishu.card.elements
    .map((item: { text?: { content?: string } }) => item.text?.content ?? "")
    .join("\n");
  assert.match(detailText, /任务：\\\*\\\*异常\\\*\\\* \\#标签 第二行/);
});

test("渠道样式：Telegram 纯文本版式（字段项目符号 + ┃ 引用 + 时间末尾）", () => {
  const content = finalizeNotifyContent(
    draftToContent({
      title: "⚠️ 任务「每日签到」执行失败",
      tone: "danger",
      summary: "任务「每日签到」执行失败",
      bullets: ["目标：@example_bot", "连续失败：2 次"],
      quote: "失败原因：未匹配\n机器人回复：请重试",
      footnotes: ["下次执行：10/25 09:30"],
    }),
    { now: NOW, timezone: TZ },
  );
  const text = renderTelegramText(content);
  const lines = text.split("\n");
  assert.equal(lines[0], "⚠️ 任务「每日签到」执行失败");
  assert.equal(lines[1], "");
  assert.ok(lines.includes("任务「每日签到」执行失败"));
  assert.ok(lines.includes("• 目标：@example_bot"));
  assert.ok(lines.includes("• 连续失败：2 次"));
  assert.ok(lines.includes("┃ 失败原因：未匹配"));
  assert.ok(lines.includes("┃ 机器人回复：请重试"));
  assert.ok(lines.includes("• 下次执行：10/25 09:30"));
  assert.equal(lines[lines.length - 1], "时间：10/24 20:00");
  assert.doesNotMatch(text, /<[a-z]/i, "不加 HTML 标签");
  assert.equal(countTime(text), 1);
});

test("通用 Webhook JSON：保留旧字段并新增 event / tone / card", () => {
  const content = finalizeNotifyContent(
    buildRunFailedContent({
      taskName: "每日签到",
      taskId: 7,
      failedTargets: ["@example_bot"],
      reason: "未匹配到关键词",
      reply: "请先绑定账号",
      streak: 1,
      timezone: TZ,
    }),
    { now: NOW, timezone: TZ },
  );
  const body = JSON.parse(
    buildWebhookBody("generic", {
      taskId: 7,
      taskName: "每日签到",
      title: content.title,
      text: content.text,
      card: content.card,
      tone: content.tone,
      event: "run_failed",
      ok: false,
      at: NOW,
    }),
  );
  assert.equal(body.taskId, 7);
  assert.equal(body.taskName, "每日签到");
  assert.equal(body.ok, false);
  assert.equal(body.event, "run_failed");
  assert.equal(body.tone, "danger");
  assert.equal(body.message, content.text);
  assert.equal(body.text, `${content.title}\n${content.text}`);
  assert.equal(body.at, NOW);
  assert.equal(body.card.title, content.title);
  assert.equal(body.card.quote, content.card.quote);
  assert.equal(body.card.rows[0].label, "任务");
});
