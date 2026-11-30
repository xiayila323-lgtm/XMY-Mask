export function redact(text) {
  return text
    .replace(/-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?-----END [^-\r\n]*PRIVATE KEY-----/gi, '[私钥已隐藏]')
    .replace(/\bBearer\s+[\w.+/=~-]+/gi, 'Bearer [已隐藏]')
    .replace(/\b(api[_-]?key|access[_-]?token|password|secret|authorization)\b["']?\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;}]+)/gi, '$1=[已隐藏]')
    .replace(/\b(?:sk-[a-z\d_-]{12,}|gh[pousr]_[a-z\d]{15,})\b/gi, '[密钥已隐藏]')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[邮箱已隐藏]')
    .replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, '[手机号已隐藏]');
}
