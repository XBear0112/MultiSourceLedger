/**
 * 跨端加密工具：一律使用标准全局 crypto（Workers / Node / 浏览器通用），
 * 严禁使用 globalThis.crypto。
 */

/** 计算 SHA-256 十六进制杂凑（用于 Session / Webhook Token 的服务端存储） */
export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** 生成密码学安全的随机十六进制 token（默认 32 bytes） */
export function generateRandomToken(byteLength = 32): string {
  const buffer = new Uint8Array(byteLength);
  crypto.getRandomValues(buffer);
  return Array.from(buffer, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** 恒定时间字符串比较，避免时序侧信道 */
export function constantTimeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  if (left.length !== right.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return diff === 0;
}
