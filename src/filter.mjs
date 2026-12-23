import { DEFAULT_PRIVACY } from './config.mjs';

const SENSITIVE_KEYWORDS = /验证[码代碼]|校验码|認證碼|驗證碼|动态(?:码|口令|密码)|安全码|登录码|登陆码|授权码|交易码|确认码|激活码|一次性(?:密码|口令|验证码)|密码|口令|勿泄露|切勿告知|请勿告知|请勿转告|重置链接|免密|\b(?:otp|2fa|mfa|totp|passcode|password|verification\s+code|security\s+code|login\s+code|auth(?:entication)?\s+code|one[- ]time\s+(?:code|password|pin)|sign[- ]?in\s+link|reset\s+link)\b/iu;
const CONTEXTUAL_CODE = /\b(?:code|pin)\b\s*[:：#\-]?\s*(?:is\s+)?(?:\d[ -]?){3,7}\d\b/iu;
const STANDALONE_NUMERIC_CODE = /^(?:\d[ -]?){3,7}\d$/u;

export function normalizeText(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .replace(/[\u200B-\u200F\u2060\uFEFF]/g, '')
    .trim();
}

export function isSensitiveSms(text) {
  const normalized = normalizeText(text);
  if (!normalized) return false;
  return SENSITIVE_KEYWORDS.test(normalized)
    || CONTEXTUAL_CODE.test(normalized)
    || STANDALONE_NUMERIC_CODE.test(normalized);
}

export function formatNotification({ phone = '', text = '' }, { privacyMode = DEFAULT_PRIVACY, barkArchive = false } = {}) {
  const base = {
    group: 'CPE 短信',
    level: 'active',
    isArchive: barkArchive ? '1' : '0',
    title: '路由器收到新短信',
  };
  // Explicit private mode and unrecognised values fail closed.
  if (privacyMode !== 'redact' && privacyMode !== 'full') {
    return { ...base, body: '请在路由器管理页查看。' };
  }
  const safeText = typeof text === 'string' ? text : '';
  if (privacyMode === 'redact' && isSensitiveSms(safeText)) {
    return { ...base, body: '可能含敏感信息，正文已隐藏，请在管理页查看。' };
  }
  const safePhone = typeof phone === 'string' ? phone : '';
  const suffix = /\d{5,}$/.test(safePhone) ? ` · 尾号 ${safePhone.slice(-4)}` : '';
  const chars = Array.from(safeText.trim());
  const body = chars.slice(0, 650).join('') + (chars.length > 650 ? '…（请到管理页看完整短信）' : '') || '（无文字内容）';
  return { ...base, title: base.title + suffix, body };
}
