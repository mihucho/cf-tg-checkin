import type { AccountInfo, Settings } from "@/app/types";
import { Input } from "@/components/ui/input";
import { NumberControl, SettingsField, SwitchField, TextControl } from "./controls";
import type { SettingsFormState } from "./form";
import { TesterCard } from "./TesterCard";
import { TriggerHelp } from "./TriggerHelp";

interface TriggerPanelProps {
  form: SettingsFormState;
  update: (patch: Partial<SettingsFormState>) => void;
  account: AccountInfo;
  settings: Settings;
}

/** 「消息指令」分组：开关、来源、轮询、前缀、管理员、默认目标 + 试算与语法速查 */
export function TriggerPanel({ form, update, account, settings }: TriggerPanelProps) {
  const meId = account.me && account.me.id ? String(account.me.id) : "";
  const adminPlaceholder = settings.adminUserIdConfigured
    ? `已配置：${settings.adminUserId || "（已隐藏）"}（留空表示不修改）`
    : meId
      ? "登录后自动填入"
      : "登录后自动填入，或手动填写";

  return (
    <>
      <SwitchField
        label="启用消息指令"
        name="triggerEnabled"
        checked={form.triggerEnabled}
        text="允许用 Telegram 消息管理任务"
        hint="关闭后不再读取新消息；已有任务的定时不受影响。"
        onChange={(triggerEnabled) => update({ triggerEnabled })}
      />
      <div className="form-row">
        <SettingsField
          id="settings-controlChat"
          label="指令来源"
          hint="默认读收藏夹。也可以填群组用户名或数字 ID。"
        >
          <TextControl
            name="controlChat"
            value={form.controlChat}
            placeholder="self"
            onChange={(controlChat) => update({ controlChat })}
          />
        </SettingsField>
        <SettingsField
          id="settings-pollSeconds"
          label="检查间隔（秒）"
          hint="读取新消息的频率。越短越及时，但请求量也越大。"
        >
          <NumberControl
            name="pollSeconds"
            value={form.pollSeconds}
            step="5"
            min="15"
            max="3600"
            onChange={(pollSeconds) => update({ pollSeconds })}
          />
        </SettingsField>
      </div>
      <div className="form-row">
        <SettingsField
          id="settings-triggerPrefix"
          label="指令前缀"
          hint="仅以该前缀开头的消息会被解析为指令。留空表示解析全部消息。"
        >
          <TextControl
            name="triggerPrefix"
            value={form.triggerPrefix}
            placeholder="默认 tg；留空 = 解析全部"
            onChange={(triggerPrefix) => update({ triggerPrefix })}
          />
        </SettingsField>
        <SettingsField
          id="settings-adminUserId"
          label="管理员 ID"
          hint="仅该账号发出的消息指令有效。值只显示首尾，留空表示不修改；要清空请勾下面的「清除管理员 ID」。"
        >
          <Input
            id="settings-adminUserId"
            name="adminUserId"
            type="text"
            inputMode="numeric"
            autoComplete="off"
            placeholder={adminPlaceholder}
            value={form.adminUserId}
            onChange={(event) => update({ adminUserId: event.target.value })}
          />
        </SettingsField>
      </div>
      <SettingsField
        id="settings-defaultTarget"
        label="默认目标"
        hint="指令中未能识别目标时使用，例如 @example_bot。"
      >
        <TextControl
          name="defaultTarget"
          value={form.defaultTarget}
          placeholder="@username 或数字 ID"
          onChange={(defaultTarget) => update({ defaultTarget })}
        />
      </SettingsField>
      <TesterCard />
      <TriggerHelp />
    </>
  );
}
