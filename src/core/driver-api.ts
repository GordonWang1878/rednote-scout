// The only surface the core needs from a browser driver. Electron implements it; tests replay fixtures.

export interface Capture {
  url: string;
  status: number;
  kind: 'document' | 'api';
  body: string;
  ts: number;
}

export interface Driver {
  /**
   * Navigates and resolves with the Document for `expectPath` (default: the URL's path) or a
   * risk/blocked redirect target captured afterwards; null on timeout.
   */
  navigate(url: string, expectPath?: string, timeoutMs?: number): Promise<Capture | null>;
  /** One wheel step downwards, at a point given as fractions of the view (default centre). */
  scroll(deltaY?: number, at?: { x: number; y: number }): Promise<void>;
  /**
   * On a search result page: opens the 筛选 panel by hovering and clicks each option label with real
   * mouse events, calling `beforeClick` right before each click. Resolves with the labels the panel
   * then shows as active and those it could not find or activate.
   */
  applySearchFilters(labels: string[], beforeClick?: (label: string) => void): Promise<{ active: string[]; missing: string[]; diag?: FilterDiag }>;
  /** Chromium error name of the last navigation that returned null (e.g. ERR_CONNECTION_CLOSED), else null. */
  lastNavigationError?: string | null;
  /** Document captured for a path in this session (direct loads only). */
  documentFor(pathname: string): Capture | undefined;
  currentUrl(): string;
  fetchMedia(url: string): Promise<Buffer>;
  on(event: 'capture', fn: (c: Capture) => void): unknown;
  off(event: 'capture', fn: (c: Capture) => void): unknown;
  /** Every API request the page sends, and every one that ends without a usable 2xx response. Path only, no query. */
  on(event: 'api-request', fn: (e: ApiRequest) => void): unknown;
  off(event: 'api-request', fn: (e: ApiRequest) => void): unknown;
  on(event: 'api-failure', fn: (e: ApiFailure) => void): unknown;
  off(event: 'api-failure', fn: (e: ApiFailure) => void): unknown;
}

/** What the page looked like when filters did not take effect (no keyword, no URL). */
export interface FilterDiag {
  button: string | null;
  panelOpened: boolean;
  hoverTries: number;
  shownActive: string[];
  screenshot?: string;
}

export interface ApiRequest {
  path: string;
}

/** An API request the site did not answer usefully: a network error (status null) or a non-2xx status. */
export interface ApiFailure {
  path: string;
  status: number | null;
  error: string | null;
  /** Time from the request being sent to its failure, when known: a long wait points to a client-side timeout, a few ms to a cancel. */
  ms?: number | null;
}

/** Classifies where a navigation landed. xhs sends blocked notes to /404/sec_* with error_code, risk checks to captcha/login pages. */
export function classifyLanding(url: string): { kind: 'ok' | 'login' | 'captcha' | 'blocked'; errorCode?: string } {
  try {
    const u = new URL(url);
    const all = decodeURIComponent(u.pathname + u.search);
    const errorCode = /error_code=(\d+)/.exec(all)?.[1];
    if (/captcha|verify/i.test(u.pathname)) return { kind: 'captcha', errorCode };
    if (u.pathname.startsWith('/login') || u.pathname.startsWith('/website-login')) return { kind: 'login', errorCode };
    if (u.pathname.startsWith('/404')) return { kind: 'blocked', errorCode };
    return { kind: 'ok' };
  } catch {
    return { kind: 'ok' };
  }
}

/**
 * Whether a failed navigation was the network (connection, DNS, TLS, proxy) rather than a slow page.
 * Names only, as Chromium reports them; anything else (or none) counts as a plain timeout.
 */
export function isNetworkError(name: string | null | undefined): boolean {
  return Boolean(name && /^(net::)?ERR_(CONNECTION_|NAME_|INTERNET_|NETWORK_|ADDRESS_|SSL_|CERT_|PROXY_|TUNNEL_|EMPTY_RESPONSE|TIMED_OUT|SOCKET_)/.test(name));
}
