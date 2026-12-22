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
  dingtalk: "固定推送到 https://oapi.dingtalk.com/robot/send?access_token=<Token>（加签密钥在下面单独填）",
  wecom: "固定推送到 https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=<Key>",
  feishu: "固定推送到 https://open.feishu.cn/open-apis/bot/v2/hook/<Token>",
  bark: "固定请求 POST {服务地址}/push；填 Bark 设备 Key，也可粘贴完整推送地址或自建服务地址（https://你的服务/<Key>）。",
  serverchan: "固定推送到 Server酱：SCT 开头的 SendKey 走 sctapi.ftqq.com，sctp 开头的 SendKey 走 Server酱³（push.ft07.com）。",
  pushplus: "固定推送到 https://www.pushplus.plus/send（markdown 模板，需要实名）。",
  generic: "自建服务：填完整地址，内容是一份通用 JSON。",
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
