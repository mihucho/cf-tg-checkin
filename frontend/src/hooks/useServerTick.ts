import { useEffect, useState } from "react";
import { serverNow } from "@/app/format";

export function useServerTick(interval = 1000): number {
  const [now, setNow] = useState(() => serverNow());
  useEffect(() => {
    setNow(serverNow());
    const timer = window.setInterval(() => setNow(serverNow()), interval);
    return () => window.clearInterval(timer);
  }, [interval]);
  return now;
}
