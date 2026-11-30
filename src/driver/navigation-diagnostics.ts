// Only fixed categories and validated numeric/error codes are retained; never URLs or error text.
const ERROR_NAMES = new Set(['ERR_ABORTED', 'ERR_NAME_NOT_RESOLVED', 'ERR_INTERNET_DISCONNECTED', 'ERR_CONNECTION_TIMED_OUT', 'ERR_TIMED_OUT', 'ERR_CONNECTION_CLOSED', 'ERR_CONNECTION_RESET', 'ERR_CONNECTION_REFUSED', 'ERR_CONNECTION_FAILED', 'ERR_NETWORK_CHANGED', 'ERR_ADDRESS_UNREACHABLE', 'ERR_SSL_PROTOCOL_ERROR', 'ERR_CERT_AUTHORITY_INVALID', 'ERR_CERT_DATE_INVALID', 'ERR_CERT_COMMON_NAME_INVALID', 'ERR_FAILED', 'ERR_TUNNEL_CONNECTION_FAILED', 'ERR_PROXY_CONNECTION_FAILED', 'ERR_PROXY_AUTH_UNSUPPORTED', 'ERR_PROXY_AUTH_REQUESTED', 'ERR_SOCKS_CONNECTION_FAILED', 'ERR_SOCKS_CONNECTION_HOST_UNREACHABLE', 'ERR_MANDATORY_PROXY_CONFIGURATION_FAILED']);
function safeErrorName(message: unknown): string | null {
  if (typeof message !== 'string') return null;
  const name = /\bERR_[A-Z_]+\b/.exec(message)?.[0];
  return name ? (ERROR_NAMES.has(name) ? name : 'other') : null;
}
export function phaseDurations(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== 'object') return {};
  const timing = raw as Record<string, unknown>;
  const result: Record<string, number> = {};
  for (const [name, start, end] of [['proxy', 'proxyStart', 'proxyEnd'], ['dns', 'dnsStart', 'dnsEnd'], ['connect', 'connectStart', 'connectEnd'], ['tls', 'sslStart', 'sslEnd'], ['send', 'sendStart', 'sendEnd'], ['wait', 'sendEnd', 'receiveHeadersEnd']] as const) {
    const a = timing[start], b = timing[end];
    if (typeof a === 'number' && typeof b === 'number' && Number.isFinite(a) && Number.isFinite(b) && a >= 0 && b >= a && b - a <= 600_000) result[name] = Math.round(b - a);
  }
  return result;
}
/** Fragments are never sent in HTTP requests; default ports are normalized by URL. */
export function sameRequestUrl(a: string, b: string): boolean {
  try {
    const left = new URL(a), right = new URL(b);
    left.hash = ''; right.hash = '';
    return left.href === right.href;
  } catch { return false; }
}
export function pageCategory(raw: string): string {
  try {
    const u = new URL(raw);
    if (u.protocol === 'data:') return 'placeholder';
    if (u.hostname !== 'www.xiaohongshu.com') return 'other_host';
    if (/captcha|verify/i.test(u.pathname)) return 'verification';
    if (/^\/(login|website-login)/.test(u.pathname)) return 'login';
    if (u.pathname.startsWith('/404')) return 'blocked';
    if (u.pathname.startsWith('/search_result')) return 'search';
    if (u.pathname.startsWith('/user/profile/')) return 'creator';
    if (u.pathname.startsWith('/explore/')) return 'detail';
    return 'other_xhs';
  } catch { return 'unknown'; }
}

export class NavigationDiagnostic {
  responseCount = 0;
  documentFinishedCount = 0;
  captureStartedCount = 0;
  lastStatus: number | null = null;
  lastResponsePage = 'none';
  captureFailures = 0;
  navigationStarted = false;
  documentRequests = 0;
  requestFailures = 0;
  requestErrorName: string | null = null;
  loadErrorCode: number | null = null;
  loadErrorName: string | null = null;

  response(url: string, status: unknown) {
    this.responseCount++;
    this.lastResponsePage = pageCategory(url);
    if (typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599) this.lastStatus = status;
  }
  failure(code: unknown, message: unknown) {
    if (typeof code === 'number' && Number.isInteger(code) && code <= 0 && code >= -99999) this.loadErrorCode = code;
    if (typeof message === 'string') {
      this.loadErrorName = safeErrorName(message);
    }
  }
  requestFailure(message: unknown) {
    this.requestFailures++;
    if (typeof message === 'string') {
      this.requestErrorName = safeErrorName(message);
    }
  }
  snapshot(target: string, current: string, elapsedMs: number, loadingMainFrame = false, waitingForResponse = false) {
    return { targetPage: pageCategory(target), currentPage: pageCategory(current), elapsedMs: Math.max(0, Math.round(elapsedMs)), navigationStarted: this.navigationStarted, loadingMainFrame, waitingForResponse, documentRequests: this.documentRequests, requestFailures: this.requestFailures, requestErrorName: this.requestErrorName, responseCount: this.responseCount, documentFinishedCount: this.documentFinishedCount, captureStartedCount: this.captureStartedCount, lastStatus: this.lastStatus, lastResponsePage: this.lastResponsePage, captureFailures: this.captureFailures, loadErrorCode: this.loadErrorCode, loadErrorName: this.loadErrorName };
  }
}
