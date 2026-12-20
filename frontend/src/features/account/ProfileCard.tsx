import type { ReactNode } from "react";
import { Icon } from "@/app/icons";
import { formatRelative } from "@/app/format";
import type { AccountInfo } from "@/app/types";
import { SectionCard } from "@/components/PagePrimitives";
import { Button } from "@/components/ui/button";
import { logoutAccount } from "./actions";

function MetaRow({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="meta-row">
      <span className="meta-label">{label}</span>
      <span className="meta-value">{value}</span>
    </div>
  );
}

/** 已登录账号的资料卡：头像首字母、账号信息、连接状态与退出按钮 */
export function ProfileCard({ account }: { account: AccountInfo }) {
  const me = account.me || { id: "" };
  const initial = String(me.firstName || me.username || "T").trim().slice(0, 1).toUpperCase();
  const connection = account.connected
    ? "已连接（正在和 Telegram 通信）"
    : account.lastConnectedAt
      ? `空闲（按需连接，上次成功连接 ${formatRelative(account.lastConnectedAt)}）`
      : "空闲（需要时自动连接，比如下次执行任务）";

  return (
    <SectionCard
      title="当前账号"
      actions={[
        <Button
          key="logout"
          variant="ghost"
          className="is-danger"
          onClick={() => void logoutAccount()}
        >
          <Icon name="logout" size={15} />
          <span>退出登录</span>
        </Button>,
      ]}
    >
      <div className="profile">
        <div className="avatar" aria-hidden="true">
          {initial}
        </div>
        <div className="profile-main">
          <div className="profile-name">
            {me.firstName || me.username || `id ${me.id}`}
          </div>
          <div className="profile-sub">
            {me.username ? `@${me.username}` : "未设置 username"}
          </div>
          <div className="meta-list">
            <MetaRow label="连接状态" value={connection} />
            <MetaRow label="用户 id" value={String(me.id ?? "—")} />
            <MetaRow label="手机号" value={account.phone || "—"} />
            <MetaRow label="应用 ID" value={account.apiId ? String(account.apiId) : "—"} />
          </div>
        </div>
      </div>
    </SectionCard>
  );
}
