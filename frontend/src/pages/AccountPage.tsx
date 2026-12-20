import { useAppState } from "@/app/store";
import type { AccountInfo } from "@/app/types";
import { Banner, PageHead } from "@/components/PagePrimitives";
import { Button } from "@/components/ui/button";
import { AccountWizard } from "@/features/account/AccountWizard";
import { ProfileCard } from "@/features/account/ProfileCard";
import { continueLogin } from "@/features/account/actions";

export function AccountPage() {
  const account: AccountInfo = useAppState((state) => state.data?.account) || {};
  const accountStep = useAppState((state) => state.accountStep);
  const accountHint = useAppState((state) => state.accountHint);
  const accountPhone = useAppState((state) => state.accountPhone);

  const header = (
    <PageHead title="账号" description="这两个值只在服务端保存，网页不会再显示。" />
  );
  const lastErrorBanner = account.lastError ? (
    <Banner kind="warn">{account.lastError}</Banner>
  ) : null;

  if (account.signedIn && account.me) {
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
      <AccountWizard
        account={account}
        step={accountStep}
        hint={accountHint}
        phone={accountPhone}
      />
    </div>
  );
}
