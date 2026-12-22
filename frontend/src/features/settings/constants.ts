export const SETTINGS_TAB_KEY = "cf-tg.settings.tab";

export const REPO_URL = "https://github.com/mihucho/cf-tg-checkin";

export const WEBHOOK_TOKEN_LABEL: Record<string, string> = {
  dingtalk: "机器人 Token（access_token）",
  wecom: "机器人 Key",
  feishu: "机器人 Token",
  bark: "Bark 设备 Key",
  serverchan: "Server酱 SendKey",
  pushplus: "PushPlus Token",
  generic: "Webhook 地址",
};

export const WEBHOOK_URL_HINT: Record<string, string> = {
  dingtalk: "固定推送到钉钉机器人（加签密钥在下面填）",
  wecom: "固定推送到企业微信群机器人",
  feishu: "固定推送到飞书机器人",
  bark: "填 Bark 设备 Key，或完整推送地址",
  serverchan: "填 SendKey，自动选择 Server酱或 Server酱³",
  pushplus: "固定推送到 PushPlus（需要实名）",
  generic: "填完整地址，内容为通用 JSON",
};

export const WEBHOOK_TOKEN_PLACEHOLDER: Record<string, string> = {
  bark: "粘贴设备 Key，或完整推送地址",
  serverchan: "粘贴 SendKey",
  pushplus: "粘贴 PushPlus token",
};

export const WEBHOOK_KIND_OPTIONS: Array<[string, string]> = [
  ["dingtalk", "钉钉自定义机器人"],
  ["wecom", "企业微信群机器人"],
  ["feishu", "飞书自定义机器人"],
  ["bark", "Bark（iOS 推送）"],
  ["serverchan", "Server酱（微信推送）"],
  ["pushplus", "PushPlus（微信推送）"],
  ["generic", "自定义渠道（自建服务）"],
];

/** 试算输入框下方的示例文案（只是输入提示，不是数据）。 */
export const PARSE_EXAMPLES = [
  "9.30 签到",
  "每30分 签到 btn:立即签到 #kw:签到成功|已签到",
  "9.30-10.30 rand:早安|晚上好 #jitter:120 @example_bot",
];

export const WEEKDAYS = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];

export const HOURS = Array.from({ length: 24 }, (_, hour) => hour);

export const SETTINGS_TABS: Array<{ id: string; title: string }> = [
  { id: "schedule", title: "执行" },
  { id: "trigger", title: "消息指令" },
  { id: "security", title: "登录与安全" },
  { id: "hooks", title: "入站 Webhook" },
  { id: "about", title: "关于" },
];
