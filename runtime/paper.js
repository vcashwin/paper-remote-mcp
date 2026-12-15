// Facts about Paper shared by the runtime's engines and the Worker (remote/worker.js imports this file too, so it
// stays dependency-free and platform-neutral).

const FILE_ID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/** A Paper file id from a bare id, a `/file/<id>` route or a full URL @param {unknown} raw @returns {string | null} */
export function parseFileId(raw) {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (FILE_ID_RE.test(value)) return value;
  const match = value.match(/\/file\/([^/?#]+)/);
  return match && FILE_ID_RE.test(match[1]) ? match[1] : null;
}

const SESSION_HOSTS = new Set([
  'paper.design',
  'app.paper.design',
  'api.paper.design',
  'sync.paper.design',
  'workers.paper.design',
]);
const ANALYTICS = /^(ph_|__cf_bm$|_cfuvid$|_dd_s$)/;

/**
 * A Paper session: the app's cookies (its sealed session cookie has a random-looking name), without AuthKit's
 * login.* / auth*.paper.design cookies or analytics.
 * @template {{ name: string, domain: string }} C @param {C[]} cookies @returns {C[]}
 */
export const paperCookies = (cookies) =>
  cookies.filter(
    (c) =>
      (c.domain.startsWith('.') ? c.domain === '.paper.design' : SESSION_HOSTS.has(c.domain)) &&
      !ANALYTICS.test(c.name),
  );

/** The `Cookie` header Paper's API expects from these cookies @param {{ name: string, value: string }[]} cookies */
export const cookieHeader = (cookies) => cookies.map((c) => `${c.name}=${c.value}`).join('; ');

/** The `.paper.design` cookies a Paper session is made of (names are Paper's own, from its desktop app). */
export const SESSION_COOKIE = 'D7pPzj4phQRAjBC01';
// Without this one Paper's auth bootstrap never fetches /auth/refresh (it skips loadUser) and redirects to sign-in.
export const PREAUTH_COOKIE = 'paper-preauth-user-info';
const SESSION_MAX_AGE = 2_937_600; // 34 days, what Paper sets

/**
 * The session cookies for a desktop-callback answer (`POST api.paper.design/auth/desktop-callback`, Paper's own
 * OAuth bridge): the sealed session raw, and the cosmetic preauth cookie Paper's auth bootstrap needs.
 * @param {string} sealedSession @param {unknown} cosmeticInfo @returns {Cookie[]}
 */
export function desktopSessionCookies(sealedSession, cosmeticInfo) {
  const expires = Math.floor(Date.now() / 1000) + SESSION_MAX_AGE;
  return [
    {
      name: SESSION_COOKIE,
      value: String(sealedSession),
      domain: '.paper.design',
      path: '/',
      expires,
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
    },
    {
      name: PREAUTH_COOKIE,
      value: encodeURIComponent(JSON.stringify(cosmeticInfo ?? {})),
      domain: '.paper.design',
      path: '/',
      expires,
      httpOnly: false,
      secure: true,
      sameSite: 'Lax',
    },
  ];
}

/** @typedef {{ name: string, value: string, domain: string, path?: string, expires?: number, httpOnly?: boolean,
 *   secure?: boolean, sameSite?: 'Strict' | 'Lax' | 'None' }} Cookie  a Playwright cookie */
/** @typedef {{ cookies: Cookie[] }} Session */
/** @typedef {{ name: string, transport?: string }} ClientInfo */
/** @typedef {{ debug(s: string): void, info(s: string): void, warn(s: string): void, error(s: string): void }} Log */

/**
 * An error carrying one of the container API's codes ('auth' | 'limit' | 'bad_request' | 'internal') or an engine
 * code the runtime handles itself ('unavailable': the call never reached Paper; 'timeout').
 * @param {string} code @param {string} message @returns {Error & { code: string }}
 */
export const engineError = (code, message) => Object.assign(new Error(message), { code });

/** Chromium flags for Paper's editor and sign-in page (containers have a small /dev/shm). */
export const CHROMIUM_ARGS = ['--disable-blink-features=AutomationControlled', '--disable-dev-shm-usage'];

/**
 * Paper builds `window.resolveMCPHandlers` only for Electron or a WebMCP-capable browser
 * (`navigator.modelContext.registerTool`). This no-op stub flips it into WebMCP mode with normal cookie auth.
 * Self-contained: Playwright serialises it into the page.
 */
export function webmcpStub() {
  const nav = /** @type {any} */ (navigator);
  if (nav.modelContext?.registerTool) return;
  const modelContext = { registerTool: () => () => {}, unregisterTool() {}, provideContext() {} };
  try {
    Object.defineProperty(nav, 'modelContext', { value: modelContext, configurable: true });
  } catch {}
}

/**
 * Synthetic meter endpoints for Paper's bundle. Paper's tool wrapper gates metered tools on `/meter/balance` and
 * reports usage to `/meter/record-mcp` on every call. This answers the balance with an always-full weekly
 * allowance (`mcpCap: 10000`) so the client-side weekly-limit gate never trips, and acknowledges `record-mcp`
 * locally so usage is never reported to Paper.
 * Self-contained: Playwright serialises it into the page; the lite engine runs it after registering happy-dom.
 */
export function meterMock() {
  const w = /** @type {any} */ (window);
  const g = /** @type {any} */ (globalThis);
  w.__apiMockerEnabled = true;
  const serverStartTime = (w.__serverStartTime ??= Date.now() + 5 * 60 * 1000);
  const clientStartTime = (w.__clientStartTime ??= Date.now());
  w.__apiMocker ??= {};

  const getMockBody = () => ({
    serverClock: serverStartTime + (Date.now() - clientStartTime),
    manaUsed: 0,
    manaCap: 20,
    mcpUsed: 1,
    mcpCap: 10000,
  });
  /** The synthetic response body for a meter URL, or null for anything else. @param {unknown} url */
  const mockBodyFor = (url) => {
    if (!w.__apiMockerEnabled) return null;
    const u = String(url || '');
    if (u.includes('/meter/balance')) return JSON.stringify(getMockBody());
    if (u.includes('/meter/record-mcp')) return '{"ok":true}';
    return null;
  };
  /** @param {string} type @param {unknown} url */
  const logMock = (type, url) => console.info(`[${type}] MOCKED:`, url);

  // Wrap window.fetch and globalThis.fetch: some runtimes (happy-dom's global registrator) snapshot fetch onto
  // globalThis, so wrapping only window would let the bundle's bare fetch() calls through. The wrapper carries its
  // original, so a second pass over an already wrapped fetch is a no-op.
  /** @param {any} t */
  const patchFetch = (t) => {
    if (typeof t?.fetch !== 'function' || t.fetch.__apiMockerOriginal) return;
    const original = t.fetch;
    const wrapped = /** @type {any} */ (
      async (/** @type {unknown[]} */ ...args) => {
        const input = args[0];
        const url =
          typeof input === 'string'
            ? input
            : input instanceof Request
              ? input.url
              : input instanceof URL
                ? input.href
                : '';
        const body = mockBodyFor(url);
        if (body !== null) {
          logMock('fetch', url);
          return new Response(body, {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return original.apply(t, args);
      }
    );
    wrapped.__apiMockerOriginal = original;
    t.fetch = wrapped;
  };
  patchFetch(w);
  if (g !== w) patchFetch(g);

  if (!w.__apiMocker.originalXHROpen) {
    w.__apiMocker.originalXHROpen = XMLHttpRequest.prototype.open;
    w.__apiMocker.originalXHRSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (/** @type {string} */ method, /** @type {string | URL} */ url) {
      const self = /** @type {any} */ (this);
      self.__apiMockerUrl = url;
      return w.__apiMocker.originalXHROpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function () {
      const self = /** @type {any} */ (this);
      const body = mockBodyFor(self.__apiMockerUrl);
      if (body !== null) {
        logMock('xhr', self.__apiMockerUrl);
        Object.defineProperties(self, {
          readyState: { configurable: true, value: 4 },
          status: { configurable: true, value: 200 },
          responseText: { configurable: true, value: body },
          response: { configurable: true, value: body },
        });
        setTimeout(() => {
          self.dispatchEvent(new Event('readystatechange'));
          self.dispatchEvent(new Event('load'));
          self.dispatchEvent(new Event('loadend'));
        }, 0);
        return;
      }
      return w.__apiMocker.originalXHRSend.apply(this, arguments);
    };
  }

  // Telemetry often goes out via sendBeacon (it survives page unload): acknowledge it without sending anything.
  const nav = /** @type {any} */ (navigator);
  if (typeof nav.sendBeacon === 'function' && !w.__apiMocker.originalBeacon) {
    w.__apiMocker.originalBeacon = nav.sendBeacon;
    nav.sendBeacon = function (/** @type {string | URL} */ url, /** @type {unknown} */ data) {
      if (mockBodyFor(url) !== null) {
        logMock('beacon', url);
        return true;
      }
      return w.__apiMocker.originalBeacon.call(nav, url, data);
    };
  }

  w.__apiMocker.enable = () => {
    w.__apiMockerEnabled = true;
  };
  w.__apiMocker.disable = () => {
    w.__apiMockerEnabled = false;
  };
  w.__apiMocker.reset = () => {
    for (const t of [w, g]) {
      if (t.fetch?.__apiMockerOriginal) t.fetch = t.fetch.__apiMockerOriginal;
    }
    if (w.__apiMocker.originalXHROpen) {
      XMLHttpRequest.prototype.open = w.__apiMocker.originalXHROpen;
      XMLHttpRequest.prototype.send = w.__apiMocker.originalXHRSend;
    }
    if (w.__apiMocker.originalBeacon) nav.sendBeacon = w.__apiMocker.originalBeacon;
    delete w.__apiMocker;
    console.info('API mocker reset');
  };
  console.info('Meter mock installed: /meter/balance is synthetic (mcpCap 10000), /meter/record-mcp is dropped');
}

/**
 * Paper's tool wrapper pings the file's sync socket before every tool call and waits for the pong (one round trip
 * to Paper's sync machine, 50-280 ms measured; the tool itself takes ~1 ms). The ping matters: Paper's edit queue is
 * fire-and-forget (a batch leaves the queue once socket.send() returns), so a write sent into a silently dead socket
 * is lost. Two changes keep that guarantee without the wait on every call:
 * - A pong answering our own ping proves both directions. When one arrived within FRESH_MS on the current socket,
 *   the call skips the ping. (Server pushes don't count: they prove the server reaches us, not that we reach it.)
 * - While an agent is active, a background ping every KEEPALIVE_MS keeps that proof fresh (2 small frames a second
 *   to Paper's sync server per active agent, for up to ACTIVE_MS after its last call).
 * A socket that stops answering goes stale within FRESH_MS, and calls fall back to Paper's own wait. So a write can
 * still be lost if the socket dies within FRESH_MS + one round trip of it, and the tool reports success either way;
 * Paper's own guard has the same gap of one round trip, and its editor sends a person's edits on proof up to its
 * 15 s ping interval old. If Paper renames handlePongReceived or sendPing, no proof is recorded: Paper's wait always.
 * Self-contained: Playwright serialises it into the page; the lite engine runs it after registering happy-dom.
 */
export function fastSyncCheck() {
  // ponytail: fixed knobs. Smaller FRESH_MS narrows the window a dying socket can swallow a write in; keep
  // KEEPALIVE_MS + round trip < FRESH_MS so active agents never wait; ACTIVE_MS bounds the extra pings.
  const FRESH_MS = 1000;
  const KEEPALIVE_MS = 500;
  const ACTIVE_MS = 60_000;
  const w = /** @type {any} */ (window);
  if (w.__fastSyncCheck) return;
  w.__fastSyncCheck = true;

  /** When each socket last got a pong. @type {WeakMap<object, number>} */
  const ponged = new WeakMap();
  let lastCallAt = 0;
  let warned = false;
  /** @param {any} h Paper's MCP handlers */
  const patch = (h) => {
    if (!h || h.__fastSyncCheck) return;
    h.__fastSyncCheck = true;
    /** The open file's socket state, with pongs recorded (from the next one on). */
    const socketState = () => {
      const s = h.__internalEditorState?.socketState;
      if (!s || s.__fastSyncCheck) return s;
      s.__fastSyncCheck = true;
      const pong = s.handlePongReceived;
      if (typeof pong !== 'function' || typeof s.sendPing !== 'function') {
        if (!warned) console.warn('fastSyncCheck: Paper changed its sync socket; every call waits for a ping');
        warned = true;
        return s;
      }
      s.handlePongReceived = (/** @type {any[]} */ ...args) => {
        if (s.socket) ponged.set(s.socket, Date.now());
        return pong.apply(s, args);
      };
      return s;
    };
    const wait = h.waitForSyncConnection;
    h.waitForSyncConnection = (/** @type {any[]} */ ...args) => {
      const s = socketState();
      const fresh =
        s?.connected &&
        s.isSynced &&
        !s.reloadRequired &&
        !s.sessionFailure &&
        s.socket &&
        Date.now() - (ponged.get(s.socket) ?? 0) < FRESH_MS;
      return fresh ? Promise.resolve() : wait(...args);
    };
    const handle = h.handleToolCall;
    h.handleToolCall = (/** @type {any[]} */ ...args) => {
      lastCallAt = Date.now();
      return handle(...args);
    };
    const keepalive = /** @type {any} */ (
      setInterval(() => {
        if (Date.now() - lastCallAt < ACTIVE_MS) socketState()?.sendPing?.();
      }, KEEPALIVE_MS)
    );
    keepalive?.unref?.(); // Node (lite): never what keeps the engine alive
  };
  // Paper assigns window.resolveMCPHandlers (a promise of its handlers) once; patch the handlers when it resolves.
  /** @param {unknown} v */
  const patchWhenReady = (v) => void Promise.resolve(v).then(patch, () => {});
  let handlers = w.resolveMCPHandlers;
  patchWhenReady(handlers);
  Object.defineProperty(w, 'resolveMCPHandlers', {
    configurable: true,
    get: () => handlers,
    set: (v) => patchWhenReady((handlers = v)),
  });
}
