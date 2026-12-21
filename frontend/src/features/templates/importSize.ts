/**
 * 模板导入文本的紧凑 JSON 体积校验。
 *
 * 与服务端 previewTemplateImport 口径一致：按 JSON.stringify(JSON.parse(text)) 的 UTF-8
 * 字节数判断是否超过 64 KB，而不是按格式化/空白后的原文长度；无效 JSON 返回 null，
 * 由后续预览接口返回具体的解析错误。
 */
export const MAX_TEMPLATE_IMPORT_BYTES = 64 * 1024;

export function compactJsonByteSize(text: string): number | null {
  try {
    return new TextEncoder().encode(JSON.stringify(JSON.parse(text))).byteLength;
  } catch {
    return null;
  }
}
