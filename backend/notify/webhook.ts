/**
 * 失败提醒的 Webhook：按设置里手动选择的渠道，拼对应的包体。
 *
 * 为什么不能只发一份通用 JSON：
 *  - 钉钉 / 企业微信 / 飞书 自定义机器人都有私有包体格式，发扁平 JSON 会被直接丢弃；
 *  - 它们**出错也返回 HTTP 200**，错误在 body 的 errcode/code 里，
 *    所以必须解析响应，否则「消息没到」也会被记成成功；
 *  - 钉钉开启「加签」时还要把 timestamp + sign 拼到 URL 上（HMAC-SHA256）。
 *
 * 渠道由用户在设置里显式选择（不靠域名猜）；`detectWebhookKind()` 只用于老配置的迁移兜底。
 */

import type { WebhookKind } from "../types";
import type { DigestCard } from "./digest";
import { INLINE_CODE_CLOSE, INLINE_CODE_OPEN, simpleContent, stripInlineCodeMarkup } from "./content";
import type { NotifyTone } from "./events";

export type { WebhookKind };

export interface WebhookMessage {
  taskId?: number | null;
  taskName?: string | null;
  title: string;
  text: string;
  at: number;
  /**
   * 这次通知是不是「出问题」。
   * 通用 JSON 渠道的 ok 字段表示通知类型：失败提醒为 false，其余为 true。
   */
  ok?: boolean;
  /** 事件卡片内容：钉钉、企微、飞书统一渲染成 Markdown / 卡片 */
  card?: DigestCard;
  /** 事件 id（通用 JSON 的 event 字段） */
  event?: string | null;
  /** 语气级别：决定各渠道标题颜色 / 卡片模板 */
  tone?: NotifyTone;
}

export interface WebhookPayload {
  url: string;
  body: string;
  kind: WebhookKind;
  contentType: string;
}

export interface WebhookTemplate {
  /** 固定地址前缀（token 拼在后面） */
  base: string;
  /** token 放在 query 的哪个参数上（自定义渠道为 null） */
  queryKey: string | null;
  label: string;
  tokenLabel: string;
  tokenHint: string;
}

/**
 * 各渠道的固定地址：选了渠道就只剩「填 token」这一件事，不用自己拼 URL。
 * 自定义渠道（自建服务）没有模板，仍然填完整地址。
 */
export const WEBHOOK_TEMPLATES: Record<"dingtalk" | "wecom" | "feishu", WebhookTemplate> = {
  dingtalk: {
    base: "https://oapi.dingtalk.com/robot/send",
    queryKey: "access_token",
    label: "钉钉自定义机器人",
    tokenLabel: "机器人 Token（access_token）",
    tokenHint: "钉钉群 → 群设置 → 机器人 → 自定义机器人 → Webhook 地址里 &access_token= 后面那一段。",
  },
  wecom: {
    base: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send",
    queryKey: "key",
    label: "企业微信群机器人",
    tokenLabel: "机器人 Key",
    tokenHint: "企业微信群 → 群机器人 → 添加后 Webhook 地址里 key= 后面那一段。",
  },
  feishu: {
    base: "https://open.feishu.cn/open-apis/bot/v2/hook",
    queryKey: null,
    label: "飞书自定义机器人",
    tokenLabel: "机器人 Token",
    tokenHint: "飞书群 → 设置 → 群机器人 → 自定义机器人 → Webhook 地址最后那一段。",
  },
};

/**
 * 可写入的 Webhook Token。
 *
 * 空值与脱敏值（含 `****`）都表示「不修改」。
 */
export function usableWebhookToken(raw: unknown): string | null {
  const token = String(raw ?? "").trim();
  if (!token || token.includes("****")) return null;
  return token;
}

/** Bark：解析设备 Key 与自建服务器地址（支持裸 key、完整推送地址、自建地址） */
function parseBarkInput(raw: string): { server: string; key: string } {
  const value = String(raw ?? "").trim();
  const looksUrl =
    /^https?:\/\//i.test(value) || /^[a-z0-9.-]+\.[a-z]{2,}(\/|\?|$)/i.test(value);
  if (!looksUrl) return { server: "https://api.day.app", key: value.replace(/^\/+|\/+$/g, "") };
  try {
    const url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`);
    let key = url.searchParams.get("device_key") ?? url.searchParams.get("key") ?? "";
    if (!key) {
      const segments = url.pathname
        .split("/")
        .filter(Boolean)
        .map((segment) => decodeURIComponent(segment));
      if (segments[0] && segments[0] !== "push") key = segments[0];
    }
    return { server: url.origin, key };
  } catch {
    return { server: "https://api.day.app", key: value };
  }
}

function barkUrlFromToken(raw: string): string {
  const { server, key } = parseBarkInput(raw);
  const base = `${server.replace(/\/+$/, "")}/push`;
  return key ? `${base}?device_key=${encodeURIComponent(key)}` : base;
}

/** Server酱 SendKey：支持裸 key 或粘贴完整推送地址 */
function extractServerChanKey(raw: string): string {
  const value = String(raw ?? "").trim();
  if (!value) return "";
  const looksUrl =
    /^https?:\/\//i.test(value) || /^[a-z0-9.-]+\.[a-z]{2,}\//i.test(value);
  if (looksUrl) {
    try {
      const url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`);
      const match = url.pathname.match(/\/(?:send\/)?([^/]+)\.send$/i);
      if (match) return decodeURIComponent(match[1]);
    } catch {
      /* 非法地址按裸 key 处理 */
    }
  }
  return value.replace(/\.send$/i, "");
}

function serverChanUrlFromToken(raw: string): string {
  const key = extractServerChanKey(raw);
  if (!key) return "";
  const sc3 = /^sctp(\d+)t/i.exec(key);
  if (sc3) {
    return `https://${sc3[1]}.push.ft07.com/send/${encodeURIComponent(key)}.send`;
  }
  return `https://sctapi.ftqq.com/${encodeURIComponent(key)}.send`;
}

/** PushPlus token：支持裸 token 或粘贴完整接口地址 */
function extractPushPlusToken(raw: string): string {
  const value = String(raw ?? "").trim();
  if (!value) return "";
  const looksUrl =
    /^https?:\/\//i.test(value) || /^[a-z0-9.-]+\.[a-z]{2,}(\/|\?|$)/i.test(value);
  if (looksUrl) {
    try {
      const url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`);
      return url.searchParams.get("token") ?? "";
    } catch {
      /* 非法地址按裸 token 处理 */
    }
  }
  return value;
}

/** 用固定模板 + token 拼出地址（token 里如果是一整个 URL，会先把 token 抠出来） */
export function webhookUrlFromToken(kind: WebhookKind, rawToken: string): string {
  const value = String(rawToken ?? "").trim();
  if (!value) return "";
  if (kind === "generic") return value; // 自定义渠道：原样当地址用
  if (kind === "bark") return barkUrlFromToken(value);
  if (kind === "serverchan") return serverChanUrlFromToken(value);
  if (kind === "pushplus") {
    const token = extractPushPlusToken(value);
    const clean = token.split(/[&#?\s]/)[0] ?? "";
    return clean ? `https://www.pushplus.plus/send?token=${encodeURIComponent(clean)}` : "";
  }

  const template = WEBHOOK_TEMPLATES[kind];
  // 用户直接粘了完整地址 / 自带参数时，先把 token 解析出来
  const token = webhookTokenFromUrl(kind, value) || value;
  // token 里混进了别的 query（很少见）：只取第一段
  const clean = token.split(/[&#?]/)[0] ?? "";
  if (!clean) return "";
  if (template.queryKey) {
    return `${template.base}?${template.queryKey}=${encodeURIComponent(clean)}`;
  }
  return `${template.base}/${encodeURIComponent(clean)}`;
}

/** 从已保存的地址里把 token 抠回来，好回填到输入框 */
export function webhookTokenFromUrl(kind: WebhookKind, rawUrl: string): string {
  const value = String(rawUrl ?? "").trim();
  if (!value) return "";
  if (kind === "generic") return value;
  if (kind === "bark") return parseBarkInput(value).key;
  if (kind === "serverchan") return extractServerChanKey(value);
  if (kind === "pushplus") return extractPushPlusToken(value);
  const template = WEBHOOK_TEMPLATES[kind];

  try {
    const url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`);
    if (template.queryKey) return url.searchParams.get(template.queryKey) ?? "";
    const marker = "/hook/";
    const index = url.pathname.indexOf(marker);
    return index >= 0 ? url.pathname.slice(index + marker.length) : url.pathname.split("/").filter(Boolean).pop() ?? "";
  } catch {
    return value;
  }
}

/**
 * 把人填的地址补成完整 URL。
 *
 * 实际最常见的错填是「只粘了 access_token」或者「少了 https://」——
 * 钉钉/企微/飞书的机器人配置页上，token 是单独一行，很容易只复制到那一串。
 * 这里按已选渠道把裸 token 拼回完整地址，省得用户自己去翻文档。
 */
export function normalizeWebhookUrl(rawValue: string, kind: WebhookKind): string {
  const value = String(rawValue ?? "").trim();
  if (!value) return "";
  if (kind === "bark" || kind === "serverchan" || kind === "pushplus") {
    if (/^https?:\/\//i.test(value)) return webhookUrlFromToken(kind, value);
    if (/^[a-z0-9.-]+\.[a-z]{2,}(\/|\?|$)/i.test(value)) return webhookUrlFromToken(kind, `https://${value}`);
    return webhookUrlFromToken(kind, value);
  }
  // 已经是完整地址
  if (/^https?:\/\//i.test(value)) return value;
  // 少了协议头（oapi.dingtalk.com/robot/send?access_token=…）
  if (/^[a-z0-9.-]+\.[a-z]{2,}\//i.test(value)) return `https://${value}`;
  // 看起来就是裸 token（16 位以上的字母数字）：按渠道模板拼
  if (/^[A-Za-z0-9_-]{16,}$/.test(value)) return webhookUrlFromToken(kind, value);
  return value;
}

/**
 * 打码后的地址，用于「测试通知」结果里回显——只露域名和 token 首尾，
 * 既能让人确认"到底推去了哪"，又不会把 token 打进日志/截图。
 */
export function maskWebhookUrl(rawUrl: string): string {
  const value = String(rawUrl ?? "").trim();
  if (!value) return "";
  // 不是地址（只填了 token 之类）就原样露出前几位，别再套一层 https:// 误导人
  if (!/^https?:\/\//i.test(value) && !/^[a-z0-9.-]+\.[a-z]{2,}(\/|$|\?)/i.test(value)) {
    return value.length > 6 ? `${value.slice(0, 6)}****` : "****";
  }
  try {
    const url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`);
    const masked = url.search.replace(/([?&][^=]+=)([^&]*)/g, (_all, prefix: string, val: string) => {
      // 短值也一律全遮蔽（不原样露出、不泄露长度）
      const shown = val.length <= 8 ? "****" : `${val.slice(0, 4)}****${val.slice(-4)}`;
      return `${prefix}${shown}`;
    });
    const path = url.pathname
      .replace(/\/([^/]+?)(\.send)$/i, "/****$2")
      .replace(/\/([A-Za-z0-9_-]{8,})$/, "/****");
    return `${url.protocol}//${url.host}${path || "/"}${masked}`;
  } catch {
    // 压根不是地址（比如只填了 token）：原样露出前 12 个字符，方便看出填错了
    return value.length > 6 ? `${value.slice(0, 6)}****` : "****";
  }
}

/**
 * 老配置没有 `notifyWebhookKind` 时用来兜底猜一次（之后以设置里的手动选择为准）。
 */
export function detectWebhookKind(rawUrl: string): WebhookKind {
  let host = "";
  try {
    host = new URL(rawUrl.trim()).hostname.toLowerCase();
  } catch {
    return "generic";
  }
  if (host.endsWith("dingtalk.com") || host.endsWith("dingtalkapps.com")) return "dingtalk";
  if (host.endsWith("weixin.qq.com")) return "wecom";
  if (host.endsWith("feishu.cn") || host.endsWith("larksuite.com")) return "feishu";
  if (host.endsWith("ftqq.com") || host.endsWith("ft07.com")) return "serverchan";
  if (host.endsWith("pushplus.plus")) return "pushplus";
  if (host.endsWith("day.app")) return "bark";
  return "generic";
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/**
 * 钉钉加签：`base64(HMAC-SHA256(key=secret, `${timestamp}\n${secret}`))`。
 * 返回**未编码**的 base64 —— URL 编码交给 URLSearchParams 做一次，
 * 提前编码会被二次转义（`+` → `%2B` → `%252B`），钉钉校验就失败。
 */
export async function dingtalkSign(secret: string, timestamp: number): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(`${timestamp}\n${secret}`));
  return base64(new Uint8Array(signature));
}

/** 拼出最终要 fetch 的 URL（钉钉需要把签名加在 query 上） */
export async function buildWebhookUrl(
  rawUrl: string,
  secret: string,
  timestamp: number,
  kind: WebhookKind,
): Promise<string> {
  if (kind !== "dingtalk" || !secret.trim()) return rawUrl.trim();
  const sign = await dingtalkSign(secret.trim(), timestamp);
  const url = new URL(rawUrl.trim());
  url.searchParams.set("timestamp", String(timestamp));
  url.searchParams.set("sign", sign);
  return url.toString();
}

/** 用户来源文本做最小 markdown 转义，并把换行收敛成单行 */
export function sanitizeMarkdownInline(text: string): string {
  return String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter(Boolean)
    .join(" ")
    .replace(/([\\`*_~\[\]()#>])/g, "\\$1");
}

/** 行内代码按渠道样式渲染：保留分隔空格，不让用户文本里的反引号混入结构化标记 */
function renderMarkdownLine(text: string, codeStyle: "backtick" | "bold"): string {
  const source = String(text ?? "");
  const codes: string[] = [];
  const markerRe = new RegExp(`${INLINE_CODE_OPEN}([\\s\\S]*?)${INLINE_CODE_CLOSE}`, "g");
  const masked = source.replace(markerRe, (_all, code: string) => {
    const index = codes.length;
    const clean = String(code).replace(/`/g, "'");
    codes.push(codeStyle === "bold" ? `**${sanitizeMarkdownInline(clean)}**` : `\`${clean}\``);
    return `\uE002${index}\uE003`;
  });
  const sanitized = sanitizeMarkdownInline(masked);
  return sanitized.replace(/\uE002(\d+)\uE003/g, (_all, idx: string) => codes[Number(idx)] ?? "");
}

function quoteMarkdownLines(text: string, codeStyle: "backtick" | "bold" = "backtick"): string[] {
  return String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => renderMarkdownLine(line, codeStyle))
    .filter(Boolean);
}

/** 纯文本渠道（通用 JSON）：去掉行内代码标记 */
function plainCard(card: DigestCard): DigestCard {
  return {
    ...card,
    ...(card.summary !== undefined ? { summary: stripInlineCodeMarkup(card.summary) } : {}),
    rows: card.rows.map((row) => ({
      label: stripInlineCodeMarkup(row.label),
      value: stripInlineCodeMarkup(row.value),
    })),
    bullets: card.bullets.map(stripInlineCodeMarkup),
    ...(card.quote !== undefined ? { quote: stripInlineCodeMarkup(card.quote) } : {}),
    footnotes: card.footnotes.map(stripInlineCodeMarkup),
  };
}

/** 按 UTF-8 字节截断（企微 markdown.content 上限 4096 字节） */
function clipUtf8Bytes(text: string, maxBytes: number): string {
  const encoder = new TextEncoder();
  if (encoder.encode(text).length <= maxBytes) return text;
  const suffix = "…";
  const budget = maxBytes - encoder.encode(suffix).length;
  let out = "";
  let bytes = 0;
  for (const char of text) {
    const size = encoder.encode(char).length;
    if (bytes + size > budget) break;
    out += char;
    bytes += size;
  }
  return `${out.trimEnd()}${suffix}`;
}

/** 仅正文（不含标题）：给 Server酱 / PushPlus / Bark 的 markdown 正文复用 */
export function cardToMarkdownBody(card: DigestCard): string {
  const lines: string[] = [];
  if (card.summary) lines.push(`**${renderMarkdownLine(card.summary, "backtick")}**`);
  for (const bullet of card.bullets) lines.push(`- ${renderMarkdownLine(bullet, "backtick")}`);
  if (card.quote) for (const line of quoteMarkdownLines(card.quote, "backtick")) lines.push(`> ${line}`);
  for (const footnote of card.footnotes) lines.push(`- ${renderMarkdownLine(footnote, "backtick")}`);
  return lines.join("\n");
}

function sliceChars(text: string, max: number): string {
  const chars = Array.from(String(text ?? ""));
  return chars.length > max ? chars.slice(0, max).join("") : chars.join("");
}

/** 标题类单行字段：换行收敛为空格后按字符截断 */
function clipSingleLine(text: string, max: number): string {
  return sliceChars(String(text ?? "").replace(/\s+/g, " ").trim(), max);
}

/** 钉钉 markdown：### 标题 + 加粗摘要 + 列表明细 + 引用块（不支持表格/颜色） */
export function cardToDingtalkMarkdown(card: DigestCard): string {
  const lines: string[] = [`### ${renderMarkdownLine(card.title, "bold")}`];
  if (card.summary) lines.push("", `**${renderMarkdownLine(card.summary, "bold")}**`);
  if (card.bullets.length) {
    lines.push("");
    for (const bullet of card.bullets) lines.push(`- ${renderMarkdownLine(bullet, "bold")}`);
  }
  if (card.quote) {
    lines.push("");
    for (const line of quoteMarkdownLines(card.quote, "bold")) lines.push(`> ${line}`);
  }
  if (card.footnotes.length) {
    lines.push("");
    for (const footnote of card.footnotes) lines.push(`- ${renderMarkdownLine(footnote, "bold")}`);
  }
  return lines.join("\n");
}

/** 企业微信 markdown：标题用 <font color> 区分语气，列表用 • 手工模拟（传统 markdown 不支持列表语法） */
export function cardToWecomMarkdown(card: DigestCard, tone: NotifyTone = "info"): string {
  const color = tone === "danger" || tone === "warning" ? "warning" : tone === "success" ? "info" : "comment";
  const lines: string[] = [`<font color="${color}">${renderMarkdownLine(card.title, "backtick")}</font>`];
  if (card.summary) lines.push("", `**${renderMarkdownLine(card.summary, "backtick")}**`);
  if (card.bullets.length) {
    lines.push("");
    for (const bullet of card.bullets) lines.push(`• ${renderMarkdownLine(bullet, "backtick")}`);
  }
  if (card.quote) {
    lines.push("");
    for (const line of quoteMarkdownLines(card.quote, "backtick")) lines.push(`> ${line}`);
  }
  if (card.footnotes.length) {
    lines.push("");
    for (const footnote of card.footnotes) lines.push(`• ${renderMarkdownLine(footnote, "backtick")}`);
  }
  return clipUtf8Bytes(lines.join("\n"), 4096);
}

/** 飞书交互卡片（JSON 1.0）：header 颜色按 tone 选，fields 放关键字段 */
export function cardToFeishu(card: DigestCard, tone: NotifyTone = "info"): Record<string, unknown> {
  const templates: Record<NotifyTone, string> = {
    danger: "red",
    warning: "orange",
    success: "green",
    info: "blue",
  };
  const elements: unknown[] = [];
  if (card.summary) {
    elements.push({
      tag: "div",
      text: { tag: "lark_md", content: `**${renderMarkdownLine(card.summary, "backtick")}**` },
    });
  }
  if (card.rows.length) {
    elements.push({
      tag: "div",
      fields: card.rows.map((row) => ({
        is_short: true,
        text: {
          tag: "lark_md",
          content: `**${renderMarkdownLine(row.label, "backtick")}**\n${renderMarkdownLine(row.value, "backtick")}`,
        },
      })),
    });
  }
  if (card.bullets.length) {
    if (elements.length) elements.push({ tag: "hr" });
    elements.push({
      tag: "div",
      text: {
        tag: "lark_md",
        content: `**明细**\n${card.bullets.map((item) => `- ${renderMarkdownLine(item, "backtick")}`).join("\n")}`,
      },
    });
  }
  if (card.quote) {
    elements.push({
      tag: "div",
      text: {
        tag: "lark_md",
        content: `**引用**\n${quoteMarkdownLines(card.quote, "backtick").join("\n")}`,
      },
    });
  }
  if (card.footnotes.length) {
    elements.push({
      tag: "note",
      elements: [
        {
          tag: "lark_md",
          content: card.footnotes.map((line) => renderMarkdownLine(line, "backtick")).join(" · "),
        },
      ],
    });
  }
  return {
    config: { wide_screen_mode: true },
    header: {
      template: templates[tone],
      title: { tag: "plain_text", content: card.title },
    },
    elements,
  };
}

/** 各平台的包体 */
export function buildWebhookBody(
  kind: WebhookKind,
  message: WebhookMessage,
  options: { url?: string } = {},
): string {
  const plainText = stripInlineCodeMarkup(message.text);
  const content = message.title ? `${message.title}\n${plainText}` : plainText;
  // 所有事件在三家 IM 都走卡片排版；调用方没给 card 时按标题/正文拼一张最小卡片
  const card = message.card ?? simpleContent(message.title, message.text).card;
  const tone = message.tone ?? "info";

  if (kind === "bark") {
    const { key } = parseBarkInput(options.url ?? "");
    const markdown = clipUtf8Bytes(cardToMarkdownBody(card), 2800);
    const level = tone === "danger" || tone === "warning" ? "timeSensitive" : "active";
    return JSON.stringify({
      device_key: key,
      title: clipSingleLine(card.title, 100),
      body: clipSingleLine(card.summary ?? card.title, 200),
      ...(markdown ? { markdown } : {}),
      group: "签到系统",
      level,
    });
  }
  if (kind === "serverchan") {
    const title = clipSingleLine(card.title, 32);
    const desp = cardToMarkdownBody(card);
    return new URLSearchParams({ title, desp }).toString();
  }
  if (kind === "pushplus") {
    const token = extractPushPlusToken(options.url ?? "");
    return JSON.stringify({
      token,
      title: clipSingleLine(card.title, 100),
      content: sliceChars(cardToMarkdownBody(card), 20_000),
      template: "markdown",
    });
  }
  if (kind === "dingtalk") {
    return JSON.stringify({
      msgtype: "markdown",
      markdown: { title: card.title, text: cardToDingtalkMarkdown(card) },
      at: { isAtAll: false },
    });
  }
  if (kind === "wecom") {
    return JSON.stringify({ msgtype: "markdown", markdown: { content: cardToWecomMarkdown(card, tone) } });
  }
  if (kind === "feishu") {
    return JSON.stringify({ msg_type: "interactive", card: cardToFeishu(card, tone) });
  }

  switch (kind) {
    default:
      // 通用 JSON：保留既有字段（自建服务可能已经在用），新增 event / tone / 结构化 card
      return JSON.stringify({
        taskId: message.taskId ?? null,
        taskName: message.taskName ?? null,
        ok: message.ok ?? true,
        event: message.event ?? null,
        tone,
        message: plainText,
        text: content,
        card: plainCard(card),
        at: message.at,
      });
  }
}

export async function buildWebhookPayload(
  rawUrl: string,
  secret: string,
  message: WebhookMessage,
  options: { kind?: WebhookKind; now?: number } = {},
): Promise<WebhookPayload> {
  const kind = options.kind ?? detectWebhookKind(rawUrl);
  const timestamp = options.now ?? Date.now();
  const url = await buildWebhookUrl(rawUrl, secret, timestamp, kind);
  return {
    kind,
    url,
    body: buildWebhookBody(kind, message, { url }),
    contentType:
      kind === "serverchan" ? "application/x-www-form-urlencoded; charset=utf-8" : "application/json",
  };
}

export interface WebhookResult {
  ok: boolean;
  error?: string;
}

/**
 * 判断这次推送是否真的成功。
 * 钉钉 / 企业微信 / 飞书 都用 HTTP 200 + 业务错误码，必须读 body。
 */
export function parseWebhookResult(kind: WebhookKind, status: number, rawBody: string): WebhookResult {
  const body = rawBody.trim();
  if (kind === "bark" || kind === "serverchan" || kind === "pushplus") {
    if (status !== 200) return { ok: false, error: `HTTP ${status}` };
    if (!body) return { ok: false, error: "响应为空" };
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(body);
    } catch {
      return { ok: false, error: "响应格式异常" };
    }
    if (!parsed || typeof parsed !== "object") return { ok: false, error: "响应格式异常" };
    const record = parsed as Record<string, unknown>;
    if (kind === "bark") {
      const code = record.code;
      if (code !== undefined && code !== null && Number(code) === 200) return { ok: true };
      return { ok: false, error: `${code ?? "?"}：${String(record.message ?? record.msg ?? "未知错误")}` };
    }
    if (kind === "serverchan") {
      const code = record.code;
      if (code !== undefined && code !== null && Number(code) === 0) return { ok: true };
      return { ok: false, error: `${code ?? "?"}：${String(record.message ?? record.msg ?? "未知错误")}` };
    }
    const code = record.code;
    if (code !== undefined && code !== null && Number(code) === 200) return { ok: true };
    const msg = String(record.msg ?? record.message ?? "未知错误");
    const dataText = typeof record.data === "string" ? record.data.trim() : "";
    const detail = dataText && dataText !== msg ? `${msg}（${dataText}）` : msg;
    return { ok: false, error: `${code ?? "?"}：${detail}` };
  }

  if (status < 200 || status >= 300) return { ok: false, error: `HTTP ${status}` };
  if (!body) return { ok: true };

  let data: unknown = null;
  try {
    data = JSON.parse(body);
  } catch {
    return { ok: true }; // 非 JSON（自建服务返回纯文本）视为成功
  }
  if (!data || typeof data !== "object") return { ok: true };

  const record = data as Record<string, unknown>;
  if (kind === "dingtalk" || kind === "wecom") {
    const errcode = record.errcode;
    if (errcode !== undefined && errcode !== null && Number(errcode) !== 0) {
      return { ok: false, error: `${errcode}：${String(record.errmsg ?? "未知错误")}` };
    }
    return { ok: true };
  }
  if (kind === "feishu") {
    const code = record.code ?? record.StatusCode;
    if (code !== undefined && code !== null && Number(code) !== 0) {
      return { ok: false, error: `${code}：${String(record.msg ?? record.StatusMessage ?? "未知错误")}` };
    }
    return { ok: true };
  }
  if (record.ok === false) return { ok: false, error: String(record.error ?? "接收方返回 ok=false") };
  return { ok: true };
}
