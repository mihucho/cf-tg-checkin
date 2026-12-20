import { Icon } from "@/app/icons";
import { formatRelative } from "@/app/format";
import type { AccountInfo } from "@/app/types";
import { Button } from "@/components/ui/button";
import { logoutAccount } from "./actions";

/** 已登录账号：身份与连接状态 + 账号信息 + 退出入口 */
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
    <section className="card ac-profile">
      <div className="ac-top">
        <span className="ac-avatar" aria-hidden="true">
          {initial}
        </span>
        <div className="ac-id">
          <h2 className="ac-name">{me.firstName || me.username || `id ${me.id}`}</h2>
          <p className="ac-handle">{me.username ? `@${me.username}` : "未设置 username"}</p>
          <span className={`ac-presence ${online ? "is-online" : "is-idle"}`}>
            <span className={`dot ${online ? "ok" : "idle"}`} />
            {online ? "已连接" : "空闲"}
          </span>
        </div>
      </div>

      <p className="ac-note">{statusNote}</p>

      <dl className="ac-facts">
        <div className="ac-fact">
          <dt>用户 ID</dt>
          <dd>{String(me.id ?? "—")}</dd>
        </div>
        <div className="ac-fact">
          <dt>手机号</dt>
          <dd>{account.phone || "—"}</dd>
        </div>
        <div className="ac-fact">
          <dt>应用 ID</dt>
          <dd>{account.apiId ? String(account.apiId) : "—"}</dd>
        </div>
      </dl>

      <div className="ac-foot">
        <p>退出后，定时任务在重新登录前不会执行。</p>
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
  );
}
