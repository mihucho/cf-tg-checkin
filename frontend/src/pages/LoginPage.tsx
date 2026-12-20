import { useEffect, useRef, useState } from "react";
import {
  detachTurnstile,
  loginWithPassword,
  needsTurnstile,
  setupTurnstile,
} from "@/app/actions";
import { formatBuild } from "@/app/format";
import { Icon } from "@/app/icons";
import { setState, useAppState } from "@/app/store";
import { Brand } from "@/components/Brand";
import { Banner } from "@/components/PagePrimitives";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

export function LoginPage() {
  const build = useAppState((state) => state.build);
  const loginError = useAppState((state) => state.loginError);
  const needsSetup = useAppState((state) => state.needsSetup);
  const turnstileToken = useAppState((state) => state.turnstileToken);
  const turnstileVisible = useAppState((state) => state.turnstileVisible);
  const session = useAppState((state) => state.session);
  const turnstileSiteKey = useAppState((state) => state.turnstileSiteKey);
  const [password, setPassword] = useState("");
  const passwordRef = useRef<HTMLInputElement>(null);
  const submitRef = useRef<HTMLButtonElement>(null);
  const turnstileSlotRef = useRef<HTMLDivElement>(null);

  const turnstileRequired = Boolean(turnstileSiteKey || session?.turnstileSiteKey);
  const disabled = (turnstileRequired || needsTurnstile()) && !turnstileToken;

  useEffect(() => {
    const focusTimer = window.setTimeout(() => passwordRef.current?.focus(), 30);
    void setupTurnstile(turnstileSlotRef.current);
    return () => {
      window.clearTimeout(focusTimer);
      detachTurnstile();
    };
  }, []);

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setState({ loginError: "" });
    if (!password) {
      setState({ loginError: "请输入管理密码" });
      passwordRef.current?.focus();
      return;
    }
    if (needsTurnstile() && !turnstileToken) {
      setState({ loginError: "请先完成人机验证" });
      return;
    }
    const ok = await loginWithPassword(password, submitRef.current);
    if (ok) {
      setPassword("");
      return;
    }
    passwordRef.current?.focus();
    passwordRef.current?.select();
  };

  return (
    <section id="login-view" className="login" aria-labelledby="login-title">
      <div className="login-card">
        <Brand asLink={false} />
        <h1 className="login-title" id="login-title">管理员登录</h1>
        <p className="login-desc">输入管理密码，进入签到控制台。</p>

        <form id="login-form" className="login-form" noValidate onSubmit={(event) => void handleSubmit(event)}>
          <div className="field">
            <Label htmlFor="login-password">管理密码</Label>
            <Input
              ref={passwordRef}
              id="login-password"
              name="password"
              type="password"
              autoComplete="current-password"
              placeholder="密码"
              required
              value={password}
              onChange={(event) => setPassword(event.currentTarget.value)}
            />
          </div>
          <div ref={turnstileSlotRef} className="turnstile-slot" id="turnstile-slot" hidden={!turnstileVisible} />
          <Button
            ref={submitRef}
            variant="primary"
            className="btn-block"
            type="submit"
            id="login-submit"
            disabled={disabled}
            aria-disabled={disabled}
          >
            <Icon name="arrowRight" size={16} />
            <span>登录</span>
          </Button>
          <p className="form-error" id="login-error" role="alert" hidden={!loginError}>{loginError}</p>
        </form>

        <p className="login-build" id="login-build" hidden={!build}>
          {build ? `版本 ${formatBuild(build)}` : ""}
        </p>

        <Banner kind="warn" id="login-setup" hidden={!needsSetup}>
          <strong>还没有设置管理密码。</strong>
          <p>
            在 Cloudflare 控制台给这个 Worker 添加一个名为
            <code className="code">ADMIN_PASSWORD</code>
            的密钥（Settings → Variables and Secrets），保存后刷新本页即可。
          </p>
        </Banner>
      </div>
    </section>
  );
}
