import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { toast } from "@/app/feedback";
import { Icon, type IconName } from "@/app/icons";
import { getState, useAppState } from "@/app/store";
import type { AccountInfo, NotifyCatalogItem, Settings } from "@/app/types";
import { PageHead } from "@/components/PagePrimitives";
import { SlidingTabs } from "@/components/SlidingTabs";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import { AboutPanel } from "./AboutPanel";
import { HookPanel } from "./HookPanel";
import { SchedulePanel } from "./SchedulePanel";
import { SecurityPanel } from "./SecurityPanel";
import { TriggerPanel } from "./TriggerPanel";
import { saveSettings, storeSettingsTab, storedSettingsTab } from "./actions";
import { SETTINGS_TABS } from "./constants";
import { buildFormState, validateAndBuildPayload, type SettingsFormState } from "./form";

const SETTINGS_TAB_ICONS: Record<string, IconName> = {
  schedule: "clock",
  trigger: "terminal",
  security: "target",
  hooks: "send",
  about: "info",
};

function SettingsPanel({
  id,
  active,
  children,
}: {
  id: string;
  active: boolean;
  children: ReactNode;
}) {
  return (
    <TabsContent
      value={id}
      forceMount
      hidden={!active}
      className="st-panel"
      id={`settings-panel-${id}`}
      aria-labelledby={`settings-tab-${id}`}
      data-panel={id}
    >
      {children}
    </TabsContent>
  );
}

/** 设置页主体：四个二级分组共用一个表单，非当前分组只隐藏不卸载 */
export function SettingsView() {
  const settings: Settings = useAppState((state) => state.data?.settings) || {};
  const account: AccountInfo = useAppState((state) => state.data?.account) || {};
  const catalog: NotifyCatalogItem[] = useAppState((state) => state.data?.notifyCatalog) || [];

  const settingsJson = JSON.stringify(settings);
  const [form, setForm] = useState<SettingsFormState>(() => buildFormState(settings));
  const lastSettingsJson = useRef(settingsJson);
  const [saving, setSaving] = useState(false);
  const [resetEpoch, setResetEpoch] = useState(0);

  const [activeTab, setActiveTab] = useState(() => {
    const saved = storedSettingsTab();
    return SETTINGS_TABS.some((tab) => tab.id === saved) ? saved : SETTINGS_TABS[0].id;
  });

  // 服务端设置变化（保存成功 / 外部更新）时同步表单；/api/state 返回相同内容时不覆盖正在编辑的值
  useEffect(() => {
    if (lastSettingsJson.current === settingsJson) return;
    lastSettingsJson.current = settingsJson;
    setForm(buildFormState(settings));
  }, [settingsJson, settings]);

  const update = (patch: Partial<SettingsFormState>) => {
    setForm((previous) => ({ ...previous, ...patch }));
  };

  const activate = (id: string) => {
    setActiveTab(id);
    storeSettingsTab(id);
  };

  const handleReset = () => {
    const fresh = getState().data?.settings ?? {};
    lastSettingsJson.current = JSON.stringify(fresh);
    setForm(buildFormState(fresh));
    setResetEpoch((value) => value + 1);
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const result = validateAndBuildPayload(form);
    if (result.error) {
      toast(result.error, { kind: "error" });
      return;
    }
    setSaving(true);
    try {
      await saveSettings(result.body || {});
      const fresh = getState().data?.settings ?? {};
      lastSettingsJson.current = JSON.stringify(fresh);
      setForm(buildFormState(fresh));
      // 旧版保存后会整页重绘，测试通知结果随之清空，避免新配置仍显示旧结果
      setResetEpoch((value) => value + 1);
    } catch (error) {
      toast(error instanceof Error && error.message ? error.message : "保存失败", { kind: "error" });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Tabs value={activeTab} onValueChange={activate} className="page-settings">
      <PageHead eyebrow="系统" title="设置" description="执行时间、消息指令与登录安全。保存后立即生效。" />
      <SlidingTabs
        className="st-tabs"
        indicatorClassName="st-tab-indicator"
        itemClassName="st-tab"
        activeItemClassName="is-active"
        role="tablist"
        ariaLabel="设置分组"
        activeKey={activeTab}
        items={SETTINGS_TABS.map((tab) => ({
          key: tab.id,
          id: `settings-tab-${tab.id}`,
          label: tab.title,
          icon: <Icon name={SETTINGS_TAB_ICONS[tab.id] || "info"} size={15} />,
        }))}
        onChange={activate}
      />
      <div className="card st-card">
        <form className="settings-form" id="settings-form" noValidate onSubmit={handleSubmit}>
          <div className="settings-panels">
            <SettingsPanel id="schedule" active={activeTab === "schedule"}>
              <SchedulePanel form={form} update={update} />
            </SettingsPanel>
            <SettingsPanel id="trigger" active={activeTab === "trigger"}>
              <TriggerPanel form={form} update={update} account={account} settings={settings} />
            </SettingsPanel>
            <SettingsPanel id="security" active={activeTab === "security"}>
              <SecurityPanel
                key={`security-${resetEpoch}`}
                form={form}
                update={update}
                settings={settings}
                catalog={catalog}
              />
            </SettingsPanel>
            <SettingsPanel id="hooks" active={activeTab === "hooks"}>
              <HookPanel />
            </SettingsPanel>
            <SettingsPanel id="about" active={activeTab === "about"}>
              <AboutPanel />
            </SettingsPanel>
          </div>
          <div className="st-actions" hidden={activeTab === "hooks"}>
            <Button type="button" onClick={handleReset}>
              <Icon name="refresh" size={15} />
              <span>撤销更改</span>
            </Button>
            <Button variant="primary" type="submit" loading={saving}>
              <Icon name="check" size={15} />
              <span>保存设置</span>
            </Button>
          </div>
        </form>
      </div>
    </Tabs>
  );
}
