/**
 * 监控关键词输入/展示的拆分与序列化。
 *
 * 普通关键词允许用逗号或换行分隔；正则模式（useRegex）只能每行一条，
 * 不能再按逗号拆分（否则会破坏 `{1,3}` 量词或字面逗号）。
 */
export function splitMonitorKeywords(value: string, useRegex: boolean): string[] {
  const raw = String(value ?? "");
  const parts = useRegex ? raw.split(/\r?\n/) : raw.split(/[\n,，、]/);
  return parts
    .map((item) => item.trim())
    .filter(Boolean);
}

export function joinMonitorKeywords(list: string[] | null | undefined, useRegex: boolean): string {
  return (Array.isArray(list) ? list : []).join(useRegex ? "\n" : ", ");
}
