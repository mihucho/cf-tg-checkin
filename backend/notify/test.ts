/**
 * 通知测试：把当前配置的通道真实打一遍，用来验证「地址 / 加签 / 关键词」对不对。
 *
 * 测试消息使用带摘要、引用示例、明细与备注的最简结构，各渠道按自身样式渲染，
 * 点一下就能看到真实排版（Markdown / 卡片 / 纯文本）。
 */
import type { Settings } from "../types";
import type { DigestCard } from "./digest";
import { finalizeNotifyContent, draftToContent } from "./content";
import type { NotifyTone } from "./events";

export interface TestMessage {
  title: string;
  text: string;
  card: DigestCard;
  tone: NotifyTone;
}

export function buildTestMessage(settings: Settings): TestMessage {
  const title = "🧪 通知测试";
  const draft = draftToContent({
    title,
    tone: "info",
    summary: "这是一条测试通知，收到说明推送链路是通的。",
    quote: "引用样式示例：机器人回复内容",
    footnotes: [
      "正式通知只在勾选的事件发生时推送。",
      "来自 TG 签到台 · 通知测试",
    ],
  });
  return finalizeNotifyContent(draft, { now: Date.now(), timezone: settings.timezone ?? 8 });
}
