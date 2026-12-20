import { api } from "@/app/api";
import { refreshState } from "@/app/actions";
import { confirmDialog, toast } from "@/app/feedback";
import { setState } from "@/app/store";

interface SignInResult {
  stage?: string;
  me?: {
    id?: string | number;
    username?: string | null;
    firstName?: string | null;
  } | null;
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

/** 继续上次未完成的登录（两步验证密码 → 第 3 步，否则验证码 → 第 2 步） */
export function continueLogin(stage: unknown): void {
  setState({ accountStep: stage === "password" ? 3 : 2 });
}

/** 返回第一步，清掉验证码提示 */
export function resetWizard(): void {
  setState({ accountStep: 1, accountHint: "" });
}

/** 登录成功后的收尾：重置向导、提示、刷新状态 */
export async function afterSignIn(res: SignInResult | null | undefined): Promise<void> {
  const me = res?.me;
  toast(me ? `已登录：${me.firstName || me.username || me.id}` : "Telegram 账号已登录", { kind: "ok" });
  await refreshState({ silent: true });
  setState({ accountStep: 1, accountHint: "" });
}

/** 第一步：提交应用信息并请求验证码 */
export async function sendCode(payload: { apiId: number; apiHash: string; phone: string }): Promise<void> {
  const res = await api<{ stage?: string; hint?: string }>("/api/account/send-code", {
    method: "POST",
    body: payload,
  });
  setState({ accountHint: res?.hint || "", accountPhone: payload.phone });
  if (res?.stage === "password") {
    setState({ accountStep: 3 });
    toast("该账号需要两步验证密码", { kind: "ok" });
  } else {
    setState({ accountStep: 2 });
    toast("验证码已发送，请在 Telegram 查看", { kind: "ok" });
  }
  await refreshState({ silent: true });
}

/** 第二步：提交登录验证码 */
export async function signInWithCode(code: string): Promise<void> {
  const res = await api<SignInResult>("/api/account/sign-in", { method: "POST", body: { code } });
  if (res?.stage === "password") {
    setState({ accountStep: 3 });
    toast("该账号开启了两步验证，请继续输入密码", { kind: "ok" });
    return;
  }
  await afterSignIn(res);
}

/** 第三步：提交两步验证密码 */
export async function signInWithPassword(password: string): Promise<void> {
  const res = await api<SignInResult>("/api/account/sign-in", { method: "POST", body: { password } });
  if (res?.stage === "password") {
    throw new Error("密码不正确，请再试一次");
  }
  await afterSignIn(res);
}

/** 退出 Telegram 账号（先确认） */
export async function logoutAccount(): Promise<void> {
  const ok = await confirmDialog({
    title: "退出 Telegram 账号",
    message: "退出后会清除登录状态，定时任务在重新登录前不会执行。",
    confirmLabel: "退出账号",
    danger: true,
  });
  if (!ok) return;
  try {
    await api("/api/account/logout", { method: "POST" });
    setState({ accountStep: 1, accountHint: "" });
    toast("Telegram 账号已退出", { kind: "ok" });
    await refreshState({ silent: true });
  } catch (error) {
    toast(errorMessage(error, "退出失败"), { kind: "error" });
  }
}
