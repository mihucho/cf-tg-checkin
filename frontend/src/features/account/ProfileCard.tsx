import type { ReactNode } from "react";
import { Icon } from "@/app/icons";
import { formatRelative } from "@/app/format";
import type { AccountInfo } from "@/app/types";
import { Button } from "@/components/ui/button";
import { logoutAccount } from "./actions";

function InfoRow({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="account-info-row">
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

/** 已登录账号：身份与连接状态卡 + 账号信息分组列表 */
export function ProfileCard({ account }: { account: AccountInfo }) {
  const me = account.me || { id: "" };
  const initial = String(me.firstName || me.username || "T").trim().slice(0, 1).toUpperCase();
  const online = Boolean(account.connected);
  const statusNote = online
    ? "正在与 Telegram 通信"
    : account.lastConnectedAt
      ? `按需连接，上次成功连接 ${formatRelative(account.lastConnectedAt)}`
      : "需要时自动连接，比如下次执行任务";

  return (
    <div className="account-layout account-profile-layout">
      <section className="card account-profile-card">
        <div className="account-profile-main">
          <div className="profile-avatar" aria-hidden="true">
            {initial}
          </div>
          <div className="profile-details">
            <div className="profile-title-row">
              <h2 className="profile-name">
                {me.firstName || me.username || `id ${me.id}`}
              </h2>
              <span className={`account-presence${online ? " is-online" : " is-idle"}`}>
                <span className={`dot ${online ? "ok" : "idle"}`} />
                {online ? "已连接" : "空闲"}
              </span>
            </div>
            <p className="profile-handle">
              {me.username ? `@${me.username}` : "未设置 username"}
            </p>
            <p className="profile-status-note">{statusNote}</p>
          </div>
        </div>
        <div className="account-profile-foot">
          <p className="account-profile-note">退出后，定时任务在重新登录前不会执行。</p>
          <Button
            variant="ghost"
            className="is-danger"
            type="button"
            onClick={() => void logoutAccount()}
          >
            <Icon name="logout" size={15} />
            <span>退出登录</span>
          </Button>
        </div>
      </section>

      <section className="card account-info-card">
        <header className="card-head">
          <div className="card-head-text">
            <h2 className="card-title">账号信息</h2>
            <p className="card-desc">当前登录账号的基础信息。</p>
          </div>
        </header>
        <div className="card-body">
          <dl className="account-info-list">
            <InfoRow label="用户 ID" value={String(me.id ?? "—")} />
            <InfoRow label="手机号" value={account.phone || "—"} />
            <InfoRow label="应用 ID" value={account.apiId ? String(account.apiId) : "—"} />
          </dl>
        </div>
      </section>
    </div>
  );
}
