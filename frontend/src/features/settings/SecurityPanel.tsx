import { useState } from "react";
import { Icon } from "@/app/icons";
import type { NotifyCatalogItem, Settings } from "@/app/types";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { buildNotifyOverlay, type SettingsFormState } from "./form";
import { sendTestNotification, type NotifyTestLine } from "./actions";
import {
  HOURS,
  WEEKDAYS,
  WEBHOOK_KIND_OPTIONS,
  WEBHOOK_TOKEN_LABEL,
  WEBHOOK_TOKEN_PLACEHOLDER,
  WEBHOOK_URL_HINT,
} from "./constants";
import { SelectControl, SettingsField, TextControl } from "./controls";

interface SecurityPanelProps {
  form: SettingsFormState;
  update: (patch: Partial<SettingsFormState>) => void;
  settings: Settings;
  catalog: NotifyCatalogItem[];
}

type TestResultState =
  | { status: "sending" }
  | { status: "done"; lines: NotifyTestLine[] }
  | { status: "error"; message: string }
  | null;

function HourSelect({
  name,
  value,
  label,
  onChange,
}: {
  name: string;
  value: string;
  label: string;
  onChange: (value: string) => void;
}) {
  return (
    <Select name={name} value={value} onValueChange={onChange}>
      <SelectTrigger className="input-tiny" aria-label={label}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {HOURS.map((hour) => (
          <SelectItem key={hour} value={String(hour)}>
            {`${String(hour).padStart(2, "0")}:00`}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** 通知类型卡片里的附加控件：日报/周报时间、存储与成功率阈值 */
function NotifyExtras({
  id,
  form,
  update,
}: {
  id: string;
  form: SettingsFormState;
  update: (patch: Partial<SettingsFormState>) => void;
}) {
  if (id === "daily_digest") {
    return (
      <span className="notify-type-time">
        <HourSelect
          name="digestHour"
          label="日报发送时间"
          value={form.digestHour}
          onChange={(digestHour) => update({ digestHour })}
        />
      </span>
    );
  }

  if (id === "weekly_digest") {
    return (
      <span className="notify-type-time">
        <Select
          name="digestWeekday"
          value={form.digestWeekday}
          onValueChange={(digestWeekday) => update({ digestWeekday })}
        >
          <SelectTrigger className="input-tiny" aria-label="周报发送星期">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {WEEKDAYS.map((label, index) => (
              <SelectItem key={label} value={String(index)}>
                {label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <HourSelect
          name="weeklyHour"
          label="周报发送时间"
          value={form.weeklyHour}
          onChange={(weeklyHour) => update({ weeklyHour })}
        />
      </span>
    );
  }

  if (id === "storage_warning") {
    return (
      <span className="notify-type-time">
        <Input
          className="input-tiny input-num"
          type="number"
          name="storageWarnPercent"
          min="0"
          max="99"
          step="5"
          aria-label="存储告警阈值（百分比）"
          value={form.storageWarnPercent}
          onChange={(event) => update({ storageWarnPercent: event.target.value })}
          onClick={(event) => event.stopPropagation()}
        />
        <span className="notify-type-unit">%</span>
      </span>
    );
  }

  if (id === "success_rate_low") {
    return (
      <span className="notify-type-time">
        <Input
          className="input-tiny input-num"
          type="number"
          name="successRateThreshold"
          min="0"
          max="99"
          step="5"
          aria-label="成功率告警阈值（百分比）"
          value={form.successRateThreshold}
          onChange={(event) => update({ successRateThreshold: event.target.value })}
          onClick={(event) => event.stopPropagation()}
        />
        <span className="notify-type-unit">%</span>
      </span>
    );
  }

  return null;
}

function CheckRow({
  id,
  name,
  label,
  checked,
  onChange,
  hidden,
}: {
  id: string;
  name: string;
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  hidden?: boolean;
}) {
  return (
    <div className="check-row" hidden={hidden}>
      <Checkbox
        id={id}
        name={name}
        checked={checked}
        onCheckedChange={(value) => onChange(value === true)}
      />
      <Label htmlFor={id}>{label}</Label>
    </div>
  );
}

/** 「登录与安全」分组：通知类型、Webhook、人机验证 */
export function SecurityPanel({ form, update, settings, catalog }: SecurityPanelProps) {
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<TestResultState>(null);
  const kind = form.notifyWebhookKind || "generic";
  const configuredWebhookPlaceholder = `已配置：${settings.notifyWebhook || "（已隐藏）"}（留空表示不修改）`;
  const tokenPlaceholder = settings.notifyWebhookConfigured
    ? configuredWebhookPlaceholder
    : WEBHOOK_TOKEN_PLACEHOLDER[kind] || "粘贴机器人 Token，或整条 Webhook 地址";
  const urlPlaceholder = settings.notifyWebhookConfigured
    ? configuredWebhookPlaceholder
    : "https://你的服务/hook";

  const toggleEvent = (id: string, checked: boolean) => {
    const current = form.notifyEvents;
    const next = catalog
      .filter((item) => (item.id === id ? checked : current.includes(item.id)))
      .map((item) => item.id);
    if (checked && !next.includes(id)) next.push(id);
    update({ notifyEvents: next });
  };

  const handleKindChange = (value: string) => {
    // 换渠道时把上一家的 token 清掉：不同平台的 token 不通用
    if (value !== kind) update({ notifyWebhookKind: value, notifyWebhookToken: "" });
    else update({ notifyWebhookKind: value });
  };

  const handleTest = async () => {
    setTestResult({ status: "sending" });
    setTesting(true);
    try {
      const outcome = await sendTestNotification(buildNotifyOverlay(form));
      if ("lines" in outcome) setTestResult({ status: "done", lines: outcome.lines });
      else setTestResult({ status: "error", message: outcome.errorMessage });
    } finally {
      setTesting(false);
    }
  };

  return (
    <>
      <div className="settings-section-title">通知</div>
      <CheckRow
        id="settings-notifyOnFailure"
        name="notifyOnFailure"
        label="同时在 Telegram 里给自己发一条（关掉就只走 Webhook）"
        checked={form.notifyOnFailure}
        onChange={(notifyOnFailure) => update({ notifyOnFailure })}
      />
      <div className="field field-block">
        <span className="field-label">通知类型</span>
        <div className="notify-types">
          {catalog.map((item) => {
            const checked = form.notifyEvents.includes(item.id);
            return (
              <label key={item.id} className={`notify-type${checked ? " is-on" : ""}`}>
                <Checkbox
                  id={`notify-${item.id}`}
                  name={`notifyEvents-${item.id}`}
                  checked={checked}
                  onCheckedChange={(value) => toggleEvent(item.id, value === true)}
                />
                <span className="notify-type-body">
                  <span className="notify-type-head">
                    <span className="notify-type-label">{item.label}</span>
                    <NotifyExtras id={item.id} form={form} update={update} />
                  </span>
                  <span className="notify-type-hint">{item.hint}</span>
                </span>
              </label>
            );
          })}
        </div>
        <p className="field-hint">
          勾选的事件会推到上面的 Webhook；开了「同时在 Telegram 里提醒」也会发到你的私聊。
        </p>
      </div>
      <SettingsField
        id="settings-notifyWebhookKind"
        label="Webhook 渠道"
        hint="选了渠道地址就固定了，只需要填机器人的 Token；自建服务才填完整地址。"
      >
        <SelectControl
          name="notifyWebhookKind"
          value={kind}
          options={WEBHOOK_KIND_OPTIONS}
          onChange={handleKindChange}
        />
      </SettingsField>
      <div className="field" id="settings-webhook-token-field" hidden={kind === "generic"}>
        <Label htmlFor="settings-notifyWebhookToken">
          {WEBHOOK_TOKEN_LABEL[kind] || "机器人 Token"}
        </Label>
        <Input
          id="settings-notifyWebhookToken"
          name="notifyWebhookToken"
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder={tokenPlaceholder}
          value={form.notifyWebhookToken}
          onChange={(event) => update({ notifyWebhookToken: event.target.value })}
        />
        <p className="field-hint" id="settings-webhook-url-hint">
          {WEBHOOK_URL_HINT[kind] || ""}
        </p>
      </div>
      <div className="field" hidden={kind !== "generic"}>
        <Label htmlFor="settings-notifyWebhook">
          Webhook 地址
        </Label>
        <Input
          id="settings-notifyWebhook"
          name="notifyWebhook"
          type="text"
          autoComplete="off"
          spellCheck={false}
          placeholder={urlPlaceholder}
          value={form.notifyWebhook}
          onChange={(event) => update({ notifyWebhook: event.target.value })}
        />
        <p className="field-hint">
          {"自定义渠道：失败时向该地址发一份 JSON（含任务编号、任务名、结果、时间）。地址里带 token，所以回显是脱敏的。"}
        </p>
      </div>
      <div className="field" hidden={kind !== "dingtalk"}>
        <Label htmlFor="settings-notifyWebhookSecret">
          钉钉加签密钥（可选）
        </Label>
        <Input
          id="settings-notifyWebhookSecret"
          name="notifyWebhookSecret"
          type="password"
          autoComplete="new-password"
          spellCheck={false}
          placeholder={
            settings.notifyWebhookSecretConfigured ? "已配置（留空表示不修改）" : "机器人安全设置里的「加签」密钥"
          }
          value={form.notifyWebhookSecret}
          onChange={(event) => update({ notifyWebhookSecret: event.target.value })}
        />
        <p className="field-hint">
          只有钉钉需要：机器人在安全设置里开启「加签」时填这里。只存在服务端，不会回传。
        </p>
      </div>
      <CheckRow
        id="settings-clearNotifyWebhookSecret"
        name="clearNotifyWebhookSecret"
        label="清除已保存的加签密钥"
        checked={form.clearNotifyWebhookSecret}
        onChange={(clearNotifyWebhookSecret) => update({ clearNotifyWebhookSecret })}
        hidden={kind !== "dingtalk"}
      />
      <CheckRow
        id="settings-clearAdminUserId"
        name="clearAdminUserId"
        label="清除管理员 ID（任何账号的指令都会生效，慎用）"
        checked={form.clearAdminUserId}
        onChange={(clearAdminUserId) => update({ clearAdminUserId })}
      />
      <CheckRow
        id="settings-clearNotifyWebhook"
        name="clearNotifyWebhook"
        label="清除已保存的 Webhook 地址（关闭通知推送）"
        checked={form.clearNotifyWebhook}
        onChange={(clearNotifyWebhook) => update({ clearNotifyWebhook })}
      />
      <div className="notify-test">
        <Button size="sm" type="button" loading={testing} onClick={() => void handleTest()}>
          <Icon name="bolt" size={15} />
          <span>发送测试通知</span>
        </Button>
        <span className="field-hint">
          直接用表单里当前填的值发一条（不用先保存），能立刻看出地址/加签/关键词对不对。
        </span>
      </div>
      <div className="notify-test-result" hidden={!testResult}>
        {testResult?.status === "sending" ? (
          <div className="notify-test-line muted">正在发送…</div>
        ) : null}
        {testResult?.status === "done"
          ? testResult.lines.map((line, index) => (
              <div key={index} className={`notify-test-line is-${line.kind}`}>
                <span className={`dot ${line.kind === "ok" ? "ok" : line.kind === "error" ? "danger" : "idle"}`} />
                <span>{line.text}</span>
              </div>
            ))
          : null}
        {testResult?.status === "error" ? (
          <div className="notify-test-line is-error">{testResult.message}</div>
        ) : null}
      </div>
      <div className="settings-section-title">人机验证</div>
      <SettingsField
        id="settings-turnstileSiteKey"
        label="Turnstile 站点密钥（Site Key）"
        hint="Cloudflare 控制台 → Turnstile → Add site 里获取。填了才会在登录页出现验证框。"
      >
        <TextControl
          name="turnstileSiteKey"
          value={form.turnstileSiteKey}
          placeholder="例如 0x4AAAAAAA…"
          onChange={(turnstileSiteKey) => update({ turnstileSiteKey })}
        />
      </SettingsField>
      <SettingsField
        id="settings-turnstileSecret"
        label="Turnstile 私钥（Secret Key）"
        hint="只存在服务端，接口不会回传。留空保存 = 保持不变。"
      >
        <Input
          id="settings-turnstileSecret"
          name="turnstileSecretKey"
          type="password"
          autoComplete="new-password"
          spellCheck={false}
          placeholder={settings.turnstileSecretConfigured ? "已配置（留空表示不修改）" : "例如 0x4AAAAAAA…"}
          value={form.turnstileSecretKey}
          onChange={(event) => update({ turnstileSecretKey: event.target.value })}
        />
      </SettingsField>
      <CheckRow
        id="settings-clearTurnstile"
        name="clearTurnstileSecret"
        label="清除已保存的私钥（关闭人机验证）"
        checked={form.clearTurnstileSecret}
        onChange={(clearTurnstileSecret) => update({ clearTurnstileSecret })}
      />
    </>
  );
}
