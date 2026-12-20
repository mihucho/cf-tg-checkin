import { Brand } from "@/components/Brand";

export function BootPage() {
  return (
    <div id="boot" className="boot" role="status" aria-live="polite">
      <Brand className="boot-brand" asLink={false} />
      <div className="boot-lines" aria-hidden="true">
        <span className="skeleton" style={{ width: "42%" }} />
        <span className="skeleton" style={{ width: "68%" }} />
        <span className="skeleton" style={{ width: "54%" }} />
      </div>
      <p className="boot-text">正在读取服务端状态…</p>
    </div>
  );
}
