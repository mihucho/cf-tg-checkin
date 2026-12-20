import { toast } from "@/app/feedback";
/** Cloudflare 网关超时（524/504）：任务可能仍在后台执行。 */
export function isGatewayTimeout(error: unknown): boolean {
  const status = (error as { status?: number } | null)?.status;
  return status === 524 || status === 504;
}

export function toastGatewayTimeout(): void {
  toast("请求超过网关等待时间，任务可能还在后台执行；稍后到「日志」页确认结果。", { kind: "info" });
}
