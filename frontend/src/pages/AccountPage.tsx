import { useAppState } from "@/app/store";
import type { AccountInfo } from "@/app/types";
import { Icon } from "@/app/icons";
import { Banner, PageHead } from "@/components/PagePrimitives";
import { Button } from "@/components/ui/button";
import { AccountWizard } from "@/features/account/AccountWizard";
import { ProfileCard } from "@/features/account/ProfileCard";
import { continueLogin } from "@/features/account/actions";

function AccountHelpCard() {
  return (
    <aside className="card account-help-card">
      <header className="card-head">
        <div className="card-head-text">
          <h2 className="card-title">登录前准备</h2>
          <p className="card-desc">只需要一个 Telegram 账号和 my.telegram.org 应用。</p>
        </div>
      </header>
      <div className="card-body account-help-body">
        <ol className="account-help-list">
          <li>
            <span className="account-help-index num">1</span>
            <div>
              <p className="account-help-title">创建应用</p>
              <p className="account-help-text">
                打开 my.telegram.org，进入 API development tools 创建一个应用。
              </p>
            </div>
          </li>
          <li>
            <span className="account-help-index num">2</span>
            <div>
              <p className="account-help-title">填写应用信息</p>
              <p className="account-help-text">把应用 ID、应用密钥和手机号填到左侧，接收验证码。</p>
            </div>
          </li>
          <li>
            <span className="account-help-index num">3</span>
            <div>
              <p className="account-help-title">完成验证</p>
              <p className="account-help-text">输入 Telegram 里收到的验证码；开启两步验证时再输入密码。</p>
            </div>
          </li>
        </ol>
        <Button variant="ghost" size="sm" asChild>
          <a href="https://my.telegram.org" target="_blank" rel="noopener noreferrer">
            <span>打开 my.telegram.org</span>
            <Icon name="arrowRight" size={14} />
          </a>
        </Button>
        <p className="account-help-note">
          应用信息只保存在服务端，网页不会再次显示应用密钥。
        </p>
      </div>
    </aside>
  );
}

export function AccountPage() {
  const account: AccountInfo = useAppState((state) => state.data?.account) || {};
  const accountStep = useAppState((state) => state.accountStep);
  const accountHint = useAppState((state) => state.accountHint);
  const accountPhone = useAppState((state) => state.accountPhone);

  const signedIn = Boolean(account.signedIn && account.me);
  const header = (
    <PageHead
      title="账号"
      description={
        signedIn
          ? "查看当前登录的 Telegram 账号与连接状态。"
          : "使用 my.telegram.org 的应用信息登录 Telegram。"
      }
    />
  );
  const lastErrorBanner = account.lastError ? (
    <Banner kind="warn">{account.lastError}</Banner>
  ) : null;

  if (signedIn) {
    return (
      <div className="page-narrow page-account">
        {header}
        {lastErrorBanner}
        <ProfileCard account={account} />
      </div>
    );
  }

  const pending = account.pendingLogin;
  const pendingBanner =
    pending && accountStep === 1 ? (
      <Banner kind="info">
        <span>{`上次登录未完成（${pending.stage === "password" ? "等待两步验证密码" : "等待验证码"}）。`}</span>
        <Button
          size="sm"
          variant="ghost"
          type="button"
          onClick={() => continueLogin(pending.stage)}
        >
          继续登录
        </Button>
      </Banner>
    ) : null;

  return (
    <div className="page-narrow page-account">
      {header}
      {lastErrorBanner}
      {pendingBanner}
      <div className="account-layout account-auth-layout">
        <AccountWizard
          account={account}
          step={accountStep}
          hint={accountHint}
          phone={accountPhone}
        />
        <AccountHelpCard />
      </div>
    </div>
  );
}
