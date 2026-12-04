// Electron driver: one sandboxed WebContentsView per account partition, Chrome-consistent
// fingerprint, passive capture over CDP (Network + Emulation only). Hands out raw responses only.
import { app, session, WebContentsView, type WebContents } from 'electron';
import { EventEmitter } from 'node:events';
import { execSync } from 'node:child_process';
import { chromeProfile, type UAProfile } from './ua.js';
import { classifyLanding, type Capture, type Driver, type FilterDiag } from '../core/driver-api.js';
import fs from 'node:fs';
import path from 'node:path';
import { httpsUpgrade, INSECURE_SITE_PATTERNS } from '../core/parse.js';
import { NavigationDiagnostic, pageCategory, phaseDurations, sameRequestUrl } from './navigation-diagnostics.js';

export type { Capture } from '../core/driver-api.js';

const API_HOSTS = /^https:\/\/(edith|so)\.xiaohongshu\.com\/api\/sns\/web\//;
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
/** Isolated world for read-only DOM lookups (any id above Electron's reserved ones). */
const ISOLATED_WORLD_ID = 1999;

/** Path of an API URL: the query carries keywords and tokens, so it is never kept. */
function apiPath(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return 'invalid';
  }
}
const DOC_HOST = /^https:\/\/www\.xiaohongshu\.com\//;
const MEDIA_HOSTS = /(^|\.)xhscdn\.com$/;
const MEDIA_MAX_BYTES = 1024 * 1024 * 1024;
const MEDIA_MAX_REDIRECTS = 5;

/** A redirect tried to leave the media allowlist; the caller must not fall back to following it. */
class MediaHostError extends Error {}
const MEDIA_TIMEOUT_MS = 10 * 60_000;

function macVersion() {
  try {
    return execSync('sw_vers -productVersion').toString().trim();
  } catch {
    return '15.0.0';
  }
}

/**
 * Must be called after app ready. Worker navigator.languages follows the process locale plus the
 * OS language list and ignores CDP overrides, so page, worker and Accept-Language all use that list.
 */
export function uaProfile(): UAProfile {
  const langs = [...new Set([app.getLocale(), ...app.getPreferredSystemLanguages()])].join(',');
  return { ...chromeProfile(process.versions.chrome, macVersion()), acceptLanguage: langs };
}

const SW_WARM_TIMEOUT_MS = 5_000;

export class ElectronDriver extends EventEmitter implements Driver {
  readonly view: WebContentsView;
  private attaching: Promise<void> | null = null;
  private pending = new Map<string, { url: string; status: number; kind: Capture['kind'] }>();
  private documentRequests = new Set<string>();
  /** API request id -> path and CDP send time (s), so a failure (which carries no URL) can be named and timed. Bounded. */
  private apiRequests = new Map<string, { path: string; sentAt: number | null }>();
  /** Latest Document capture per path (e.g. /explore/<id>), bounded. */
  private documents = new Map<string, Capture>();
  /** Held once: after the view is destroyed `view.webContents` is undefined, but late CDP events still arrive. */
  private readonly dbg: Electron.Debugger;

  /**
   * Offscreen: the page renders on its own frame timer instead of the display's. A normal view gets
   * no frames while the display is asleep, so it ignores scrolling and a night run reads only the
   * first list screen (reproduced offline 10/10 with the display off). Its pixels never reach a
   * window, so anything a person must see needs a separate, normal view.
   */
  constructor(readonly partition: string, private ua: UAProfile = uaProfile(), readonly offscreen = false) {
    super();
    app.userAgentFallback = ua.userAgent;
    const ses = session.fromPartition(partition);
    ses.setUserAgent(ua.userAgent, ua.acceptLanguage);
    // Chrome prompts for these; an unattended browser should never grant them.
    ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
    ses.setPermissionCheckHandler(() => false);
    // Upgrade, never send: a downgrading redirect would otherwise carry the account's cookies in clear.
    ses.webRequest.onBeforeRequest({ urls: INSECURE_SITE_PATTERNS }, (details, cb) => {
      const upgraded = httpsUpgrade(details.url);
      if (upgraded) this.emit('insecure-request-upgraded', details.resourceType);
      cb(upgraded ? { redirectURL: upgraded } : {});
    });
    this.view = new WebContentsView({
      webPreferences: { partition, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, offscreen },
    });
    if (offscreen) this.view.webContents.setFrameRate(30);
    // Listeners are registered once; re-attaching after a detach must not duplicate captures.
    const dbg = (this.dbg = this.wc.debugger);
    dbg.on('detach', (_e, reason) => {
      this.attaching = null;
      this.pending.clear();
      this.documentRequests.clear();
      this.emit('detached', reason);
    });
    dbg.on('message', (_e, method, params) => void this.onMessage(method, params));
  }

  get wc(): WebContents {
    return this.view.webContents;
  }

  private async onMessage(method: string, params: any) {
    const dbg = this.dbg;
    if (method === 'Network.requestWillBeSent' && (params.type === 'XHR' || params.type === 'Fetch') && API_HOSTS.test(params.request?.url ?? '')) {
      const path = apiPath(params.request.url);
      if (this.apiRequests.size >= 1000) this.apiRequests.clear();
      this.apiRequests.set(params.requestId, { path, sentAt: typeof params.timestamp === 'number' ? params.timestamp : null });
      this.emit('api-request', { path });
    }
    if (method === 'Network.requestWillBeSent' && params.type === 'Document' && DOC_HOST.test(params.request?.url ?? '')) {
      if (this.documentRequests.size >= 1000) this.documentRequests.clear();
      this.documentRequests.add(params.requestId);
      this.emit('diagnostic-document-request', params.requestId, params.request.url);
    } else if (method === 'Network.responseReceived') {
      const { requestId, type, response } = params;
      const url: string = response.url;
      if (type === 'Document') {
        if (DOC_HOST.test(url)) this.pending.set(requestId, { url, status: response.status, kind: 'document' });
        // CDP keeps the request ID across redirects; retain only a category in diagnostic output.
        if (DOC_HOST.test(url) || this.documentRequests.has(requestId)) this.emit('diagnostic-document-response', url, response.status, requestId, response.timing);
      } else if ((type === 'XHR' || type === 'Fetch') && API_HOSTS.test(url)) {
        this.pending.set(requestId, { url, status: response.status, kind: 'api' });
        if (response.status < 200 || response.status >= 300) this.emit('api-failure', { path: apiPath(url), status: response.status, error: null, ms: this.elapsedMs(requestId, params.timestamp) });
      }
    } else if (method === 'Network.loadingFinished') {
      this.apiRequests.delete(params.requestId);
      if (this.documentRequests.delete(params.requestId)) this.emit('diagnostic-document-finished', params.requestId);
      const meta = this.pending.get(params.requestId);
      if (!meta) return;
      this.pending.delete(params.requestId);
      if (meta.kind === 'document') this.emit('diagnostic-document-capture-started', params.requestId);
      try {
        const r = await dbg.sendCommand('Network.getResponseBody', { requestId: params.requestId });
        const body = r.base64Encoded ? Buffer.from(r.body, 'base64').toString('utf8') : r.body;
        const cap: Capture = { ...meta, body, ts: Date.now() };
        if (cap.kind === 'document') {
          this.documents.set(new URL(cap.url).pathname, cap);
          if (this.documents.size > 50) this.documents.delete(this.documents.keys().next().value!);
        }
        this.emit('capture', cap);
      } catch (err) {
        if (meta.kind === 'document') this.emit('diagnostic-document-capture-failed', params.requestId);
        this.emit('capture-error', meta.url, err);
      }
    } else if (method === 'Network.loadingFailed') {
      if (this.documentRequests.delete(params.requestId)) this.emit('diagnostic-document-request-failed', params.errorText, params.requestId);
      this.pending.delete(params.requestId);
      const req = this.apiRequests.get(params.requestId);
      if (req !== undefined) {
        const ms = this.elapsedMs(params.requestId, params.timestamp);
        this.apiRequests.delete(params.requestId);
        // Only the error name (e.g. net::ERR_CONNECTION_RESET): never a URL.
        const error = /^net::[A-Z_]+$/.test(params.errorText ?? '') ? params.errorText : params.canceled ? 'canceled' : 'other';
        this.emit('api-failure', { path: req.path, status: null, error, ms });
      }
    }
  }

  /** Milliseconds between an API request being sent and `timestamp` (CDP monotonic seconds), or null. */
  private elapsedMs(requestId: string, timestamp: unknown): number | null {
    const sentAt = this.apiRequests.get(requestId)?.sentAt;
    return typeof sentAt === 'number' && typeof timestamp === 'number' ? Math.round((timestamp - sentAt) * 1000) : null;
  }

  private attach(): Promise<void> {
    // Concurrent callers share one in-flight attach.
    this.attaching ??= (async () => {
      // Network.enable hangs on a webContents that has never loaded anything.
      if (!this.wc.getURL()) await this.wc.loadURL('data:text/html,<title>Rednote Scout</title>');
      const dbg = this.wc.debugger;
      if (!dbg.isAttached()) dbg.attach('1.3');
      await dbg.sendCommand('Network.enable', { maxTotalBufferSize: 200 * 1024 * 1024, maxResourceBufferSize: 50 * 1024 * 1024 });
      await dbg.sendCommand('Emulation.setUserAgentOverride', {
        userAgent: this.ua.userAgent,
        acceptLanguage: this.ua.acceptLanguage,
        platform: this.ua.platform,
        userAgentMetadata: this.ua.userAgentMetadata,
      });
    })().catch(e => {
      this.attaching = null;
      throw e;
    });
    return this.attaching;
  }

  /**
   * Starts the site's Service Worker before navigating. Root cause of the nightly list-page timeouts
   * (reproduced offline, Electron 44): when a navigation itself has to start a worker whose fetch
   * handler falls back to the network, a redirect or a network error on that fallback is never
   * delivered — the navigation hangs with no response and no failure. Once the worker is running
   * the same responses are handled normally. The worker is not bypassed; it is only started earlier,
   * which sends nothing to the site. Never blocks a navigation: no registration rejects, and a slow
   * start is capped.
   */
  private async warmServiceWorkers(url: string) {
    const scopes = new Set(['https://www.xiaohongshu.com/']);
    try {
      const u = new URL(url);
      if (u.protocol === 'https:') scopes.add(`${u.origin}/`);
    } catch {}
    // A workaround for an Electron defect (cold worker + connection reset hangs the navigation; still
    // there in 45.3.2, see docs/research/2026-11-10-sw-repro). It must stay harmless once Electron fixes
    // the defect or drops the API: anything other than a working startWorkerForScope just skips the
    // warm-up and the navigation goes ahead. Never let the warm-up fail a navigation.
    const start = this.startWorkerFn();
    if (!start) {
      this.reportWarmUnavailable('startWorkerForScope is not available');
      return;
    }
    await Promise.all(
      [...scopes].map(async scope => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const capped = new Promise<'timeout'>(resolve => {
          timer = setTimeout(() => resolve('timeout'), SW_WARM_TIMEOUT_MS);
        });
        let run: Promise<'running' | 'none'>;
        try {
          run = Promise.resolve(start(scope)).then(
            () => 'running' as const,
            () => 'none' as const,
          );
        } catch (e) {
          this.reportWarmUnavailable(String((e as Error)?.message ?? e).slice(0, 120));
          return;
        }
        const outcome = await Promise.race([run, capped]);
        clearTimeout(timer);
        if (outcome === 'timeout') this.emit('navigation-sw-warm-timeout');
      }),
    );
  }

  /** startWorkerForScope bound to this session, or null when this Electron does not offer it. */
  private startWorkerFn(): ((scope: string) => Promise<unknown>) | null {
    try {
      const sw = this.wc.session?.serviceWorkers as { startWorkerForScope?: (scope: string) => Promise<unknown> } | undefined;
      return typeof sw?.startWorkerForScope === 'function' ? sw.startWorkerForScope.bind(sw) : null;
    } catch {
      return null;
    }
  }

  private warmUnavailableReported = false;
  /** Logged once per process: the warm-up is skipped, navigation is unaffected. */
  private reportWarmUnavailable(reason: string) {
    if (this.warmUnavailableReported) return;
    this.warmUnavailableReported = true;
    this.emit('navigation-sw-warm-unavailable', reason);
  }

  /**
   * Navigates and resolves with the Document for `expectPath` (default: the URL's path), or a
   * login/captcha/blocked redirect target, captured after the call. loadURL's own promise is not
   * a reliable "page ready" signal: it was observed resolving ~20ms in, before the new Document.
   */
  async navigate(url: string, expectPath?: string, timeoutMs = 20_000): Promise<Capture | null> {
    await this.attach();
    await this.warmServiceWorkers(url);
    // Trailing slash is not significant for page identity: /search_result and /search_result/ are one page.
    const want = (expectPath ?? new URL(url).pathname).replace(/(.)\/$/, '$1');
    const since = Date.now();
    const diagnostic = new NavigationDiagnostic();
    let finished = false;
    const got = new Promise<Capture | null>(resolve => {
      const requestIds = new Set<string>();
      let responsePage = 'none';
      let listResponse: { elapsedMs: number; status: number | null; phases: Record<string, number>; responsePage: string } | null = null;
      const onResponse = (responseUrl: string, status: number, id: string, timing: unknown) => {
        diagnostic.response(responseUrl, status);
        if (requestIds.has(id)) {
          responsePage = pageCategory(responseUrl);
          listResponse = { elapsedMs: Date.now() - since, status: Number.isInteger(status) && status >= 100 && status <= 599 ? status : null, phases: phaseDurations(timing), responsePage };
        }
      };
      const onCaptureFailure = (id: string) => { if (requestIds.has(id)) diagnostic.captureFailures++; };
      const onDocumentFinished = (id: string) => { if (requestIds.has(id)) diagnostic.documentFinishedCount++; };
      const onCaptureStarted = (id: string) => { if (requestIds.has(id)) diagnostic.captureStartedCount++; };
      const onRequest = (id: string, requestUrl: string) => {
        diagnostic.documentRequests++;
        if (sameRequestUrl(requestUrl, url) && requestIds.size === 0) requestIds.add(id);
      };
      const onRequestFailure = (message: string) => diagnostic.requestFailure(message);
      const onNavigationStart = (_event: unknown, _url: string, _inPlace: boolean, isMainFrame: boolean) => {
        if (isMainFrame) diagnostic.navigationStarted = true;
      };
      const onLoadFailure = (_event: unknown, code: number, description: string, _url: string, isMainFrame: boolean) => {
        if (!isMainFrame) return;
        diagnostic.failure(code, description);
        // A definite failure (connection closed or reset, DNS, TLS...) will not turn into a page: answer
        // now instead of waiting out the 20 s (seen on 11-11 and 11-21: ERR_CONNECTION_CLOSED at once).
        // -3 ERR_ABORTED is a navigation replaced by another (redirects, a newer load): keep waiting.
        if (code === -3 || finished) return;
        clearTimeout(timer);
        cleanup();
        const snap = diagnostic.snapshot(url, this.wc.getURL(), Date.now() - since, this.wc.isLoadingMainFrame(), this.wc.isWaitingForResponse());
        this.lastNavigationError = snap.loadErrorName ?? snap.requestErrorName ?? null;
        this.emit('navigation-timeout-diagnostic', { ...snap, failedFast: true });
        resolve(null);
      };
      const cleanup = () => {
        finished = true;
        this.off('capture', onCap);
        this.off('diagnostic-document-response', onResponse);
        this.off('diagnostic-document-capture-failed', onCaptureFailure);
        this.off('diagnostic-document-finished', onDocumentFinished);
        this.off('diagnostic-document-capture-started', onCaptureStarted);
        this.off('diagnostic-document-request', onRequest);
        this.off('diagnostic-document-request-failed', onRequestFailure);
        this.wc.removeListener('did-start-navigation', onNavigationStart);
        this.wc.removeListener('did-fail-load', onLoadFailure);
      };
      const onCap = (c: Capture) => {
        if (c.kind !== 'document' || c.ts < since) return;
        const p = new URL(c.url).pathname.replace(/(.)\/$/, '$1');
        if (p !== want && classifyLanding(c.url).kind === 'ok') return;
        clearTimeout(timer);
        cleanup();
        this.lastNavigationError = null;
        const targetPage = pageCategory(url);
        if (listResponse && (targetPage === 'search' || targetPage === 'creator')) this.emit('navigation-list-diagnostic', { targetPage, ...listResponse });
        resolve(c);
      };
      const timer = setTimeout(() => {
        cleanup();
        const snap = diagnostic.snapshot(url, this.wc.getURL(), Date.now() - since, this.wc.isLoadingMainFrame(), this.wc.isWaitingForResponse());
        this.lastNavigationError = snap.loadErrorName ?? snap.requestErrorName ?? null;
        this.emit('navigation-timeout-diagnostic', snap);
        resolve(null);
      }, timeoutMs);
      this.on('capture', onCap);
      this.on('diagnostic-document-response', onResponse);
      this.on('diagnostic-document-capture-failed', onCaptureFailure);
      this.on('diagnostic-document-finished', onDocumentFinished);
      this.on('diagnostic-document-capture-started', onCaptureStarted);
      this.on('diagnostic-document-request', onRequest);
      this.on('diagnostic-document-request-failed', onRequestFailure);
      this.wc.on('did-start-navigation', onNavigationStart);
      this.wc.on('did-fail-load', onLoadFailure);
    });
    this.wc.loadURL(url).catch(err => {
      if (!finished) diagnostic.failure(err?.errno, err?.message);
    });
    return got;
  }

  /** The Document captured for a path in this session, if the page was loaded directly. */
  documentFor(pathname: string): Capture | undefined {
    return this.documents.get(pathname);
  }

  currentUrl(): string {
    return this.wc.getURL();
  }

  async scroll(deltaY = 500, at = { x: 0.5, y: 0.5 }) {
    const { width, height } = this.view.getBounds();
    const w = width || 1000;
    const h = height || 800;
    this.wc.sendInputEvent({ type: 'mouseWheel', x: Math.floor(w * at.x), y: Math.floor(h * at.y), deltaX: 0, deltaY: -Math.abs(deltaY), canScroll: true } as Electron.MouseWheelInputEvent);
  }

  /**
   * Runs read-only DOM code in an isolated world (like an extension's content script: the page's own
   * scripts cannot see it) and returns its value, or `fallback` after `timeoutMs`. Never the page's main
   * world (spec §2), and never unbounded: while a page is still loading, Electron holds the call until
   * the load ends, and one hung subresource held it for 18 minutes (FDE #44, 2026-11-24).
   */
  async evaluate<T>(code: string, fallback: T, timeoutMs = 5000): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const run = this.wc.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD_ID, [{ code }]) as Promise<T>;
      const late = new Promise<T>(resolve => {
        timer = setTimeout(() => resolve(fallback), timeoutMs);
      });
      run.catch(() => {}); // a late rejection after the timeout must not go unhandled
      const v = await Promise.race([run, late]);
      return (v ?? fallback) as T;
    } catch {
      return fallback;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Centre of the first visible element whose own text is exactly `text` (optionally with a class), in view coordinates. */
  private async locate(text: string, cls?: string): Promise<{ x: number; y: number } | null> {
    return this.evaluate<{ x: number; y: number } | null>(
        `(() => {
          const want = ${JSON.stringify(text)}, cls = ${JSON.stringify(cls ?? '')};
          for (const el of document.querySelectorAll('body *')) {
            const own = [...el.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent.trim()).join('');
            const full = el.children.length <= 2 ? (el.textContent || '').trim() : '';
            if (own !== want && full !== want) continue;
            if (cls && !String(el.className).split(/\\s+/).includes(cls)) continue;
            const r = el.getBoundingClientRect();
            if (r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden') return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
          }
          return null;
        })()`,
      null,
    );
  }

  /** Option labels the open 筛选 panel marks active ("tags active"). */
  private activeFilterLabels(): Promise<string[]> {
    return this.evaluate<string[]>(`[...document.querySelectorAll('.tags.active')].map(e => (e.textContent || '').trim()).filter(Boolean)`, []);
  }

  private async mouseClick(x: number, y: number) {
    this.wc.sendInputEvent({ type: 'mouseMove', x, y });
    await sleep(250 + Math.random() * 300);
    this.wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
    await sleep(60 + Math.random() * 60);
    this.wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
  }

  lastNavigationError: string | null = null;

  /** Where a failed filter attempt saves its screenshot (the app's log directory); unset = no screenshot. */
  diagDir: string | null = null;

  private async filterDiag(button: string | null, panelOpened: boolean, hoverTries: number): Promise<FilterDiag> {
    const diag: FilterDiag = { button, panelOpened, hoverTries, shownActive: await this.activeFilterLabels() };
    if (this.diagDir) {
      try {
        const file = path.join(this.diagDir, `filter-fail-${new Date().toISOString().replace(/[:.]/g, '-')}.png`);
        fs.writeFileSync(file, (await this.wc.capturePage()).toPNG());
        diag.screenshot = path.basename(file);
      } catch {}
    }
    return diag;
  }

  async applySearchFilters(labels: string[], beforeClick?: (label: string) => void): Promise<{ active: string[]; missing: string[]; diag?: FilterDiag }> {
    if (!labels.length) return { active: [], missing: [] };
    // The 筛选 button arrives with the server-rendered HTML, but hovering it does nothing until the page's
    // scripts have taken over (FDE #38 and #40: the button was there, the panel never opened). So wait for
    // the button, then hover until the panel actually opens, moving away and back between tries.
    const until = Date.now() + 15_000;
    let button: { x: number; y: number } | null = null;
    let buttonText: string | null = null;
    while (!button && Date.now() < until) {
      button = await this.locate('筛选');
      buttonText = button ? '筛选' : null;
      if (!button) {
        button = await this.locate('已筛选');
        buttonText = button ? '已筛选' : null;
      }
      if (!button) await sleep(500);
    }
    if (!button) return { active: [], missing: [...labels], diag: await this.filterDiag(null, false, 0) };
    let open = false;
    let hoverTries = 0;
    while (!open && Date.now() < until) {
      hoverTries++;
      this.wc.sendInputEvent({ type: 'mouseMove', x: button.x - 200, y: button.y + 300 });
      await sleep(300);
      this.wc.sendInputEvent({ type: 'mouseMove', x: button.x - 30, y: button.y + 40 });
      await sleep(200);
      this.wc.sendInputEvent({ type: 'mouseMove', x: button.x, y: button.y });
      await sleep(1200 + Math.random() * 400);
      // Either the panel's 排序依据 heading or one of the wanted options showing means it is open.
      open = Boolean((await this.locate('排序依据')) ?? (await this.locate(labels[0], 'tags')));
    }
    if (!open) return { active: [], missing: [...labels], diag: await this.filterDiag(buttonText, false, hoverTries) };
    for (const label of labels) {
      // The site may remember an earlier choice; clicking an active option again could undo it.
      if ((await this.activeFilterLabels()).includes(label)) continue;
      const at = await this.locate(label, 'tags');
      if (!at) continue;
      beforeClick?.(label);
      await this.mouseClick(at.x, at.y);
      // Let this option's list request start (and the previous one's land) before the next click.
      await sleep(2000 + Math.random() * 800);
    }
    // The page holds two copies of the panel, so defaults (综合/不限) show as active too: report only ours.
    const shown = await this.activeFilterLabels();
    const active = labels.filter(l => shown.includes(l));
    const missing = labels.filter(l => !active.includes(l));
    const diag = missing.length ? await this.filterDiag(buttonText, true, hoverTries) : undefined;
    // Close the panel so it does not sit over the list while scrolling.
    const fold = await this.locate('收起');
    if (fold) await this.mouseClick(fold.x, fold.y);
    else this.wc.sendInputEvent({ type: 'mouseMove', x: 300, y: 500 });
    await sleep(600);
    return { active, missing, ...(diag ? { diag } : {}) };
  }

  /**
   * Downloads a media/subtitle URL with this account's session (https only; http is blocked by
   * Electron). Redirects are followed by hand: the CDN bounces to signed hosts, and each hop has to
   * be re-checked against the allowlist instead of trusting the destination after the fact.
   */
  async fetchMedia(url: string): Promise<Buffer> {
    const ses = session.fromPartition(this.partition);
    const opts = { headers: { Referer: 'https://www.xiaohongshu.com/' }, signal: AbortSignal.timeout(MEDIA_TIMEOUT_MS) };
    let u = new URL(url.replace(/^http:\/\//, 'https://'));
    if (!MEDIA_HOSTS.test(u.hostname)) throw new Error(`media host not allowed: ${u.hostname}`);
    let r: Response;
    try {
      r = await this.followChecked(ses, u, opts);
    } catch (e) {
      if (e instanceof MediaHostError) throw e;
      // This Electron build cannot do manual redirects; one followed request is better than none,
      // and the reported final URL is still checked.
      const followed = await ses.fetch(u.toString(), opts);
      if (followed.url && !MEDIA_HOSTS.test(new URL(followed.url).hostname)) throw new MediaHostError(`media host not allowed after redirect: ${followed.url}`);
      r = followed;
    }
    if (!r.ok) throw new Error(`media fetch ${r.status} ${u.toString().slice(0, 80)}`);
    const len = Number(r.headers.get('content-length') ?? 0);
    if (len > MEDIA_MAX_BYTES) throw new Error(`media too large: ${len} bytes`);
    return Buffer.from(await r.arrayBuffer());
  }

  /** Follows redirects by hand so every hop is re-checked against the media allowlist. */
  private async followChecked(ses: Electron.Session, start: URL, opts: RequestInit): Promise<Response> {
    let u = start;
    for (let hop = 0; hop <= MEDIA_MAX_REDIRECTS; hop++) {
      const r = await ses.fetch(u.toString(), { ...opts, redirect: 'manual' });
      if (r.status < 300 || r.status >= 400) return r;
      const loc = r.headers.get('location');
      if (!loc) throw new Error(`media redirect without location: ${u.toString().slice(0, 80)}`);
      u = new URL(loc, u);
      if (u.protocol !== 'https:' || !MEDIA_HOSTS.test(u.hostname)) throw new MediaHostError(`media host not allowed after redirect: ${u.toString().slice(0, 80)}`);
    }
    throw new Error(`too many redirects: ${start.toString().slice(0, 80)}`);
  }

}
