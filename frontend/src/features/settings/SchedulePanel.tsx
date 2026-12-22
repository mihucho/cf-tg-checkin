import { NumberControl, SettingsField, SwitchField } from "./controls";
import type { SettingsFormState } from "./form";

interface PanelProps {
  form: SettingsFormState;
  update: (patch: Partial<SettingsFormState>) => void;
}

/** 「执行」分组：时区、轮询与清理上一次消息 */
export function SchedulePanel({ form, update }: PanelProps) {
  return (
    <>
      <div className="form-row">
        <SettingsField
          id="settings-timezone"
          label="时区（UTC 偏移）"
          hint="北京时间填 8，支持小数。"
        >
          <NumberControl
            name="timezone"
            value={form.timezone}
            step="0.5"
            min="-12"
            max="14"
            onChange={(timezone) => update({ timezone })}
          />
        </SettingsField>
        <SettingsField
          id="settings-stepPollSeconds"
          label="按钮检测间隔（秒）"
          hint="检查下一步按钮出现的间隔。"
        >
          <NumberControl
            name="stepPollSeconds"
            value={form.stepPollSeconds}
            step="1"
            min="1"
            max="30"
            onChange={(stepPollSeconds) => update({ stepPollSeconds })}
          />
        </SettingsField>
      </div>
      <SettingsField
        id="settings-stepWaitSeconds"
        label="按钮等待上限（秒）"
        hint="超过该时长仍无下一步按钮，则判定这一步失败。"
      >
        <NumberControl
          name="stepWaitSeconds"
          value={form.stepWaitSeconds}
          step="5"
          min="5"
          max="300"
          onChange={(stepWaitSeconds) => update({ stepWaitSeconds })}
        />
      </SettingsField>
      <SwitchField
        label="上一次的消息"
        name="cleanupPrevious"
        checked={form.cleanupPrevious}
        text="执行前删除上一次自己发的消息"
        hint="关闭后所有任务都不再删除上一条消息。"
        onChange={(cleanupPrevious) => update({ cleanupPrevious })}
      />
    </>
  );
}
