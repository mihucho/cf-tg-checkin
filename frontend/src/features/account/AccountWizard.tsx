import { useState, type FormEvent, type ReactNode } from "react";
import { Icon } from "@/app/icons";
import type { AccountInfo } from "@/app/types";
import { Banner, SectionCard } from "@/components/PagePrimitives";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  resetWizard,
  sendCode,
  signInWithCode,
  signInWithPassword,
} from "./actions";

const STEP_LABELS = ["应用信息", "验证码", "两步验证"];

function Field({
  id,
  label,
  hint,
  children,
}: {
  id: string;
  label: string;
  hint: string;
  children: ReactNode;
}) {
  return (
    <div className="field">
      <Label htmlFor={id}>{label}</Label>
      {children}
      <p className="field-hint">{hint}</p>
    </div>
  );
}

function FormNote({ children }: { children: ReactNode }) {
  return (
    <div className="account-callout">
      <Icon name="info" size={16} />
      <div className="account-callout-text">{children}</div>
    </div>
  );
}

function FormError({ message }: { message: string }) {
  return (
    <p className="form-error" role="alert" hidden={!message}>
      {message}
    </p>
  );
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function Stepper({ step }: { step: number }) {
  return (
    <ol className="stepper">
      {STEP_LABELS.map((label, index) => {
        const n = index + 1;
        const classes = ["stepper-item"];
        if (n === step) classes.push("is-current");
        if (n < step) classes.push("is-done");
        return (
          <li
            key={label}
            className={classes.join(" ")}
            aria-current={n === step ? "step" : undefined}
          >
            <span className="stepper-index">
              {n < step ? <Icon name="check" size={12} /> : String(n)}
            </span>
            <span className="stepper-label">{label}</span>
          </li>
        );
      })}
    </ol>
  );
}

function StepCredentials({ account, pending }: { account: AccountInfo; pending: NonNullable<AccountInfo["pendingLogin"]> }) {
  const [apiId, setApiId] = useState(() =>
    account.apiId && !String(account.apiId).includes("*") ? String(account.apiId) : "",
  );
  const [apiHash, setApiHash] = useState("");
  const [phone, setPhone] = useState(() => pending.phone || account.phone || "");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const numericId = Number(apiId.trim());
    const hash = apiHash.trim();
    const trimmedPhone = phone.trim();
    if (!Number.isFinite(numericId) || numericId <= 0) {
      setError("应用 ID 需要是数字");
      return;
    }
    if (!hash) {
      setError("请填写应用密钥");
      return;
    }
    if (!/^\+?\d{6,}$/.test(trimmedPhone)) {
      setError("手机号需要国际格式，例如 +8613800000000");
      return;
    }
    setError("");
    setLoading(true);
    try {
      await sendCode({ apiId: numericId, apiHash: hash, phone: trimmedPhone });
    } catch (err) {
      setError(errorMessage(err, "发送验证码失败"));
    } finally {
      setLoading(false);
    }
  };

  return (
    <form className="form-grid" noValidate onSubmit={handleSubmit}>
      <FormNote>
        在{" "}
        <a
          className="link"
          href="https://my.telegram.org"
          target="_blank"
          rel="noopener noreferrer"
        >
          my.telegram.org
        </a>{" "}
        的 API development tools 里创建一个应用，就能看到这两个值。它们只会发给服务端。
      </FormNote>
      <Field id="account-api-id" label="应用 ID" hint="纯数字。my.telegram.org 里叫 api_id。">
        <Input
          id="account-api-id"
          name="apiId"
          inputMode="numeric"
          autoComplete="off"
          placeholder="123456"
          value={apiId}
          onChange={(event) => setApiId(event.target.value)}
          required
        />
      </Field>
      <Field
        id="account-api-hash"
        label="应用密钥"
        hint="只在服务端保存；重新登录时需要再填一次。"
      >
        <Input
          id="account-api-hash"
          name="apiHash"
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder="32 位字符串"
          value={apiHash}
          onChange={(event) => setApiHash(event.target.value)}
          required
        />
      </Field>
      <Field
        id="account-phone"
        label="手机号"
        hint="国际格式，含国家码，例如 +8613800000000。"
      >
        <Input
          id="account-phone"
          name="phone"
          type="tel"
          inputMode="tel"
          autoComplete="tel"
          placeholder="+8613800000000"
          value={phone}
          onChange={(event) => setPhone(event.target.value)}
          required
        />
      </Field>
      <FormError message={error} />
      <div className="form-actions">
        <Button variant="primary" type="submit" loading={loading}>
          <Icon name="arrowRight" size={15} />
          <span>发送验证码</span>
        </Button>
      </div>
    </form>
  );
}

function StepCode({
  account,
  pending,
  hint,
  phone,
}: {
  account: AccountInfo;
  pending: NonNullable<AccountInfo["pendingLogin"]>;
  hint: string;
  phone: string;
}) {
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const destination = pending.phone || phone || account.phone || "确认账号";

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = code.trim();
    if (!/^\d{3,8}$/.test(trimmed)) {
      setError("验证码应为 3–8 位数字");
      return;
    }
    setError("");
    setLoading(true);
    try {
      await signInWithCode(trimmed);
    } catch (err) {
      setError(errorMessage(err, "登录失败"));
    } finally {
      setLoading(false);
    }
  };

  return (
    <form className="form-grid" noValidate onSubmit={handleSubmit}>
      <FormNote>
        {`验证码已发送到 ${destination}，在 Telegram 的「Telegram 服务通知」里查看。`}
      </FormNote>
      {hint ? <Banner kind="info">{hint}</Banner> : null}
      <Field
        id="account-code"
        label="验证码"
        hint="5 位左右数字；如果没收到，可以返回上一步重新发送。"
      >
        <Input
          id="account-code"
          name="code"
          inputMode="numeric"
          autoComplete="one-time-code"
          placeholder="12345"
          value={code}
          onChange={(event) => setCode(event.target.value)}
          required
          data-autofocus=""
        />
      </Field>
      <FormError message={error} />
      <div className="form-actions">
        <Button type="button" onClick={resetWizard}>
          <Icon name="arrowLeft" size={15} />
          <span>返回</span>
        </Button>
        <Button variant="primary" type="submit" loading={loading}>
          <Icon name="arrowRight" size={15} />
          <span>登录</span>
        </Button>
      </div>
    </form>
  );
}

function StepPassword() {
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!password) {
      setError("请输入两步验证密码");
      return;
    }
    setError("");
    setLoading(true);
    try {
      await signInWithPassword(password);
    } catch (err) {
      setError(errorMessage(err, "登录失败"));
    } finally {
      setLoading(false);
    }
  };

  return (
    <form className="form-grid" noValidate onSubmit={handleSubmit}>
      <FormNote>该账号开启了两步验证，请输入两步验证密码完成登录。</FormNote>
      <Field id="account-password" label="两步验证密码" hint="只用于本次登录，不会存进日志。">
        <Input
          id="account-password"
          name="password"
          type="password"
          autoComplete="current-password"
          placeholder="••••••••"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          required
          data-autofocus=""
        />
      </Field>
      <FormError message={error} />
      <div className="form-actions">
        <Button type="button" onClick={resetWizard}>
          <Icon name="arrowLeft" size={15} />
          <span>返回</span>
        </Button>
        <Button variant="primary" type="submit" loading={loading}>
          <Icon name="check" size={15} />
          <span>完成登录</span>
        </Button>
      </div>
    </form>
  );
}

export function AccountWizard({
  account,
  step,
  hint,
  phone,
}: {
  account: AccountInfo;
  step: number;
  hint: string;
  phone: string;
}) {
  const pending = account.pendingLogin || {};
  return (
    <SectionCard
      className="account-auth-card"
      title="登录 Telegram 账号"
      description="用你在 my.telegram.org 申请的应用登录，按步骤完成。"
    >
      <div className="wizard">
        <Stepper step={step} />
        {step === 1 ? (
          <StepCredentials account={account} pending={pending} />
        ) : step === 2 ? (
          <StepCode account={account} pending={pending} hint={hint} phone={phone} />
        ) : (
          <StepPassword />
        )}
      </div>
    </SectionCard>
  );
}
