import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute } from 'node:path';
import { RelayError } from './errors.mjs';

const DEFAULT_ORIGIN = 'http://192.168.8.1';
const DEFAULT_TITLE = '5G CPE 5s';
const SMS_READ = new Set([
  'config',
  'sms-feature-switch',
  'sms-count',
  'sms-count-contact',
  'sms-list-contact',
  'sms-list-phone',
  'splitinfo-sms',
]);
const LOGIN_API_RE = /\/api\/user\/(?:challenge_login|authentication_login|login)(?:[?#]|$)/i;
const SMS_OR_HB_API_RE = /(?:\/api\/sms\/|\/api\/user\/heartbeat(?:[?#]|$))/i;
const LOGIN_ROUTE_RE = /(?:#|\/)(?:login|smalllogin|homenologin|secretlogin)(?:[/?#]|$)/i;
const AUTH_ERROR_CODES = new Set(['108006', '108007']);
const BUSY_ERROR_CODES = new Set(['108005', '108003', '108009', '108010']);

export function allowed(url, method, expectedOrigin = DEFAULT_ORIGIN) {
  let targetOrigin;
  let parsed;
  try {
    targetOrigin = new URL(expectedOrigin).origin;
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password
      || parsed.origin !== targetOrigin || !['GET', 'HEAD', 'POST'].includes(method)) return false;
  const path = parsed.pathname.toLowerCase();
  if (path.startsWith('/api/sms/')) return SMS_READ.has(path.slice('/api/sms/'.length));
  if (method !== 'POST') return true;
  // Never allow automatic updates, privacy acceptance, config writes or SMS mutations.
  return /^\/api\/user\/(?:challenge_login|authentication_login|login|heartbeat|heartbeat-refresh|logout)$/.test(path);
}

export async function probeCheckNotifications(origin = DEFAULT_ORIGIN, { fetchImpl = fetch, timeoutMs = 5_000 } = {}) {
  let res;
  try {
    const target = new URL('/api/monitoring/check-notifications', origin).toString();
    res = await fetchImpl(target, {
      method: 'GET',
      redirect: 'manual',
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new RelayError('OFFLINE');
  }
  if (res.status >= 500) {
    await res.body?.cancel().catch(() => {});
    throw new RelayError('OFFLINE');
  }
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => {});
    return { supported: false };
  }
  let body;
  try {
    body = await res.text();
  } catch {
    throw new RelayError('OFFLINE');
  }
  if (/<error\b/i.test(body)) return { supported: false };
  const unreadMatch = body.match(/<UnreadMessage>\s*(\d+)\s*<\/UnreadMessage>/i);
  if (!unreadMatch) return { supported: false };
  const unread = Number.parseInt(unreadMatch[1], 10);
  if (!Number.isSafeInteger(unread) || unread < 0) return { supported: false };
  const fullMatch = body.match(/<SmsStorageFull>\s*(\d+)\s*<\/SmsStorageFull>/i);
  const storageFull = Boolean(fullMatch && fullMatch[1] !== '0');
  return { supported: true, unread, storageFull };
}

export async function probeRouterReachable(origin = DEFAULT_ORIGIN, timeoutMs = 5_000) {
  try {
    const target = new URL('/', origin).toString();
    const res = await fetch(target, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    await res.body?.cancel().catch(() => {});
    const ok = res.status >= 200 && res.status < 500;
    if (!ok) return { ok: false, status: res.status };
    try {
      const notifications = await probeCheckNotifications(origin, { timeoutMs });
      if (notifications?.supported) return { ok: true, status: res.status, notifications };
    } catch {
      // Keep reachability probe resilient even if check-notifications fails or times out.
    }
    return { ok: true, status: res.status };
  } catch {
    return { ok: false, error: 'OFFLINE' };
  }
}

// Basic entry-point checks, not a substitute for trusting the complete installation.
export function inspectTool(file, executable = true) {
  if (!file || !isAbsolute(file)) throw new RelayError('BROWSER');
  const path = realpathSync(file);
  const st = statSync(path);
  if (!st.isFile() || ![0, process.getuid()].includes(st.uid) || (st.mode & 0o002)) {
    throw new RelayError('BROWSER');
  }
  accessSync(path, executable ? constants.X_OK : constants.R_OK);
  return { path, groupWritable: Boolean(st.mode & 0o020) };
}

export function inspectPlaywright(bin) {
  const cli = inspectTool(bin);
  const entry = inspectTool(createRequire(cli.path).resolve('playwright'), false);
  return { path: entry.path, groupWritable: cli.groupWritable || entry.groupWritable };
}

export async function launch(config = {}) {
  const playwrightBin = config.playwrightBin || process.env.CPE_PLAYWRIGHT_BIN;
  const chromeBin = config.chromeBin || process.env.CPE_CHROME_BIN;
  try {
    const entry = inspectPlaywright(playwrightBin);
    inspectTool(chromeBin);
    const { chromium } = createRequire(import.meta.url)(entry.path);
    return await chromium.launch({
      executablePath: chromeBin,
      chromiumSandbox: true,
      headless: true,
      timeout: 15_000,
      env: { HOME: process.env.HOME, PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'zh_CN.UTF-8' },
      args: ['--no-proxy-server', '--disable-background-networking', '--disable-sync'],
    });
  } catch {
    throw new RelayError('BROWSER');
  }
}

// Executed inside the router's own authenticated Vue UI. These three list methods are
// separate from opening a conversation, which would also call setSmsRead().
async function smsView({ op, phone, page, size }) {
  const root = document.querySelector('#app')?.__vue_app__ ?? document.querySelector('[data-v-app]')?.__vue_app__;
  const gp = root?.config?.globalProperties;
  const router = gp?.$router;
  if (!router) {
    return op === 'open' || op === 'ready' ? false : { ok: false, error: 'EXPIRED' };
  }
  if (op === 'open') {
    const target = router.getRoutes().find(r => /(^|\/)sms\/?$/i.test(r.path) || /^sms$/i.test(r.name ?? ''));
    if (!target) return false;
    await router.push(target.path);
    return true;
  }

  const methods = {};
  let smsParent = null;
  const visited = new Set();

  function captureParent(candidate) {
    if (smsParent || !candidate || typeof candidate !== 'object') return;
    if (typeof candidate.gSmsReadCount === 'number' || typeof candidate.comeInStartTime === 'number') {
      smsParent = candidate;
    }
  }

  function visit(node) {
    if (!node || !['object', 'function'].includes(typeof node) || visited.has(node) || visited.size > 3500) return;
    visited.add(node);
    captureParent(node);
    captureParent(node.proxy);
    captureParent(node.ctx);
    for (const name of ['getApiSmsListContacts', 'getApismsListPhone', 'getApiOneContactSmsCount']) {
      if (typeof node.methods?.[name] === 'function') methods[name] = node.methods[name];
    }
    // A conversation component may be registered but not mounted. Never mount or click it.
    for (const child of Object.values(node.components ?? {})) visit(child);
    for (const k of ['__vccOpts', '__asyncResolved', 'default', 'type', 'subTree', 'component', 'parent']) visit(node[k]);
    if (Array.isArray(node.children)) node.children.forEach(visit);
  }

  for (const record of router.currentRoute.value.matched ?? []) {
    captureParent(record.instances?.default);
    visit(record.components?.default);
    visit(record.instances?.default?.$);
  }
  if (!methods.getApismsListPhone || !methods.getApiSmsListContacts || !methods.getApiOneContactSmsCount) {
    for (const component of Object.values(root._context?.components ?? {})) visit(component);
  }
  visit(root._container?._vnode);

  const store = gp.$store;
  if (op === 'ready') {
    return !!(store && methods.getApiSmsListContacts && methods.getApismsListPhone && methods.getApiOneContactSmsCount);
  }
  if (op === 'logout') {
    try { await store?.dispatch?.('heartBeatStop'); } catch {}
    try { await store?.dispatch?.('commonPost', { name: 'userLogout', data: { Logout: 1 }, message: 'null' }); } catch {}
    return { ok: true };
  }
  if (!store) return { ok: false, error: 'EXPIRED' };

  if (op === 'info') {
    const rawSize = smsParent?.gSmsReadCount ?? store.state?.Api?.smsConfigXml?.config?.pagesize;
    const parsed = Number.parseInt(String(rawSize ?? ''), 10);
    const pageSize = Number.isInteger(parsed) && parsed >= 5 && parsed <= 100 ? parsed : 10;
    return { ok: true, value: pageSize };
  }

  function classifyPayload(res) {
    if (res === 'TOLOGIN') return 'EXPIRED';
    if (res && typeof res === 'object') {
      if (res.ERRORSTATUS !== undefined) return 'OFFLINE';
      const code = String(res.error?.code ?? res.errcode ?? '');
      if (code === '125002' || code === '125003') return 'EXPIRED';
      if (code && code !== '0') return 'READ';
    }
    return null;
  }

  let lastDispatchError = null;
  const wrappedStore = {
    state: store.state,
    getters: store.getters,
    commit: typeof store.commit === 'function' ? (...args) => store.commit(...args) : undefined,
    async dispatch(...args) {
      try {
        const res = await store.dispatch(...args);
        const err = classifyPayload(res);
        if (err && !lastDispatchError) lastDispatchError = err;
        return res;
      } catch (e) {
        if (!lastDispatchError) lastDispatchError = 'OFFLINE';
        throw e;
      }
    },
  };

  const parentProxy = { gSmsReadCount: size };
  const context = {
    $store: wrappedStore,
    $parent: parentProxy,
    apiPhone: phone,
    currentPageIndex: page,
    pageCount: page,
  };

  function touchIdleTimer() {
    if (smsParent && typeof smsParent.comeInStartTime === 'number') {
      smsParent.comeInStartTime = Date.now();
    }
  }

  try {
    if (op === 'count') {
      const res = await wrappedStore.dispatch('commonGet', { name: 'smsCountContact' });
      const err = lastDispatchError || classifyPayload(res);
      if (err) return { ok: false, error: err };
      if (res?.response?.count === undefined || res.response.count === null) {
        return { ok: false, error: 'READ' };
      }
      touchIdleTimer();
      return { ok: true, value: res.response.count };
    }

    if (op === 'threadCount') {
      const count = await methods.getApiOneContactSmsCount.call(context);
      if (lastDispatchError) return { ok: false, error: lastDispatchError };
      if (count === '' || count === undefined || count === null) return { ok: false, error: 'READ' };
      touchIdleTimer();
      return { ok: true, value: count };
    }

    const rows = op === 'heads'
      ? await methods.getApiSmsListContacts.call(context, page)
      : await methods.getApismsListPhone.call(context, page, phone);
    if (lastDispatchError) return { ok: false, error: lastDispatchError };
    if (!Array.isArray(rows)) return { ok: false, error: 'CHANGED' };
    if (rows.some(row => !row || typeof row !== 'object')) return { ok: false, error: 'CHANGED' };
    touchIdleTimer();
    // Return only the minimal fields required for deduplication and forwarding.
    return {
      ok: true,
      value: rows.map(row => ({
        phone: row.phone,
        date: row.date,
        content: row.content,
        index: row.index,
        smstat: row.smstat,
        smstype: row.smstype,
        curbox: row.curbox,
      })),
    };
  } catch {
    return { ok: false, error: lastDispatchError || 'READ' };
  }
}

export async function readPages(invoke, phone = undefined, pageSize = 10) {
  const size = Number.isInteger(pageSize) && pageSize >= 1 && pageSize <= 100 ? pageSize : 10;
  const raw = await invoke({ op: phone === undefined ? 'count' : 'threadCount', phone, size });
  if (!/^\d{1,5}$/.test(String(raw)) || Number(raw) > 10_000) throw new RelayError('READ');
  const count = Number(raw);
  const rows = [];
  const ids = new Set();
  for (let page = 1; rows.length < count; page++) {
    const block = await invoke({ op: phone === undefined ? 'heads' : 'thread', phone, page, size });
    if (!Array.isArray(block) || block.length !== Math.min(count - rows.length, size)) {
      throw new RelayError('CHANGED');
    }
    for (const item of block) {
      if (!item || typeof item !== 'object') throw new RelayError('CHANGED');
      const id = phone === undefined ? item.phone : item.index;
      if (id == null || ids.has(String(id))) throw new RelayError('CHANGED');
      ids.add(String(id));
      rows.push(item);
    }
  }
  return rows;
}

async function timed(promise, timeoutMs = 20_000) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new RelayError('OFFLINE')), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function extractErrorCode(text) {
  const xmlMatch = text.match(/<error>[\s\S]*?<code>\s*(\d+)\s*<\/code>/i);
  if (xmlMatch) return xmlMatch[1];
  const jsonMatch = text.match(/"(?:errcode|code)"\s*:\s*"?(\d+)"?/i);
  return jsonMatch ? jsonMatch[1] : null;
}

export async function openInbox(page, password, config = {}) {
  const origin = config.origin || DEFAULT_ORIGIN;
  const expectedTitle = config.expectedTitle || DEFAULT_TITLE;
  page.setDefaultTimeout(12_000);

  const pendingResponseChecks = new Set();
  let lastLoginErrorCode = null;
  let lastLoginNetworkError = false;
  let lastApiSignal = null;
  let lastHeartbeatExpired = false;
  let abortLoginWait = null;

  const isSameOrigin = url => {
    try { return new URL(url).origin === origin; } catch { return false; }
  };

  page.on('requestfailed', req => {
    const url = req.url();
    if (!isSameOrigin(url)) return;
    if (LOGIN_API_RE.test(url)) {
      lastLoginNetworkError = true;
      abortLoginWait?.();
    }
    if (SMS_OR_HB_API_RE.test(url)) lastApiSignal = 'OFFLINE';
  });

  page.on('response', res => {
    const url = res.url();
    if (!isSameOrigin(url)) return;
    const isLogin = LOGIN_API_RE.test(url);
    const isApi = SMS_OR_HB_API_RE.test(url);
    if (!isLogin && !isApi) return;

    const status = res.status();
    if (isLogin && status >= 500) {
      lastLoginNetworkError = true;
      abortLoginWait?.();
      return;
    }
    if (isApi && status >= 500) {
      lastApiSignal = 'OFFLINE';
      return;
    }
    if (isApi && (status === 401 || status === 403)) {
      lastApiSignal = 'EXPIRED';
      return;
    }

    const task = (async () => {
      try {
        const body = await res.text();
        if (isLogin) {
          const code = extractErrorCode(body);
          if (code && code !== '0') {
            lastLoginErrorCode = code;
            if (AUTH_ERROR_CODES.has(code) || BUSY_ERROR_CODES.has(code)) abortLoginWait?.();
          }
        }
        if (isApi) {
          const code = extractErrorCode(body);
          if (code === '125002' || code === '125003') {
            lastApiSignal = 'EXPIRED';
          } else if (/\/api\/user\/heartbeat(?:[?#]|$)/i.test(url) && /<userlevel>\s*0\s*<\/userlevel>/i.test(body)) {
            lastHeartbeatExpired = true;
          }
        }
      } catch {
        // Never leak or crash on unreadable response bodies.
      }
    })();
    pendingResponseChecks.add(task);
    task.finally(() => pendingResponseChecks.delete(task));
  });

  const result = await page.goto(origin + '/', { waitUntil: 'domcontentloaded' });
  if (!result?.ok() || !isSameOrigin(page.url())) throw new RelayError('OFFLINE');

  const input = page.locator('input[type="password"]:visible');
  const login = page.getByRole('button', { name: /^(登录|登 录|Log in|Login)$/i });
  await Promise.race([
    input.first().waitFor(),
    page.waitForURL(/(?:#|\/)home(?:[/?#]|$)/i),
  ]).catch(() => { throw new RelayError('PAGE'); });

  if (await input.count()) {
    await login.first().waitFor().catch(() => { throw new RelayError('PAGE'); });
    // Title is populated asynchronously after config.xml loads in the Huawei SPA.
    await page.waitForFunction(
      expected => document.title.trim() === expected,
      expectedTitle,
      { timeout: 5_000 },
    ).catch(() => { throw new RelayError('PAGE'); });
    if (await input.count() !== 1 || await login.count() !== 1 || !isSameOrigin(page.url())) {
      throw new RelayError('PAGE');
    }
    lastLoginErrorCode = null;
    lastLoginNetworkError = false;
    try {
      await input.fill(password);
      const loginWait = (async () => {
        await page.waitForURL(/(?:#|\/)home(?:[/?#]|$)/i, { timeout: 18_000 });
        await input.first().waitFor({ state: 'hidden' });
      })();
      loginWait.catch(() => {});
      const earlyFail = new Promise((_, reject) => {
        abortLoginWait = () => reject(new Error('LOGIN_EARLY'));
      });
      await login.click();
      await Promise.race([loginWait, earlyFail]);
    } catch {
      await Promise.allSettled([...pendingResponseChecks]);
      if (AUTH_ERROR_CODES.has(lastLoginErrorCode)) throw new RelayError('LOGIN');
      if (BUSY_ERROR_CODES.has(lastLoginErrorCode)) throw new RelayError('LOGIN_BUSY');
      if (lastLoginNetworkError) throw new RelayError('OFFLINE');
      throw new RelayError('LOGIN'); // Unknown rejection stays fatal to avoid password trials.
    } finally {
      abortLoginWait = null;
    }
  }

  try {
    await page.waitForFunction(() => {
      const app = document.querySelector('#app')?.__vue_app__ ?? document.querySelector('[data-v-app]')?.__vue_app__;
      return !!app?.config?.globalProperties?.$router;
    });
    if (!await timed(page.evaluate(smsView, { op: 'open' }))) {
      await page.getByText(/^(短信|SMS|Messages)$/i).filter({ visible: true }).first().click();
    }
    await page.waitForFunction(smsView, { op: 'ready' }, { polling: 300 });
  } catch {
    throw new RelayError('PAGE');
  }

  const invoke = async arg => {
    if (page.isClosed()) throw new RelayError('OFFLINE');
    if (lastHeartbeatExpired || await input.count() || LOGIN_ROUTE_RE.test(page.url())) {
      throw new RelayError('EXPIRED');
    }
    let res;
    try {
      res = await timed(page.evaluate(smsView, arg));
    } catch (e) {
      await Promise.allSettled([...pendingResponseChecks]);
      if (lastHeartbeatExpired || lastApiSignal === 'EXPIRED') throw new RelayError('EXPIRED');
      if (lastApiSignal === 'OFFLINE') throw new RelayError('OFFLINE');
      if (e instanceof RelayError) throw e;
      throw new RelayError('READ');
    }
    if (res && typeof res === 'object' && 'ok' in res) {
      if (res.ok) {
        lastApiSignal = null;
        return res.value;
      }
      await Promise.allSettled([...pendingResponseChecks]);
      if (lastHeartbeatExpired || lastApiSignal === 'EXPIRED') throw new RelayError('EXPIRED');
      if (lastApiSignal === 'OFFLINE') throw new RelayError('OFFLINE');
      if (res.error && typeof res.error === 'string') throw new RelayError(res.error);
      throw new RelayError('READ');
    }
    lastApiSignal = null;
    return res;
  };

  let pageSize = 10;
  try {
    const info = await invoke({ op: 'info' });
    if (Number.isInteger(info) && info >= 5 && info <= 100) pageSize = info;
  } catch {
    pageSize = 10;
  }

  const logout = async () => {
    if (page.isClosed()) return;
    await page.evaluate(smsView, { op: 'logout' }).catch(() => {});
  };

  return {
    contacts: () => readPages(invoke, undefined, pageSize),
    thread: phone => readPages(invoke, phone, pageSize),
    logout,
  };
}

// Check every intercepted request. Do not let the transport follow redirects
// outside the allow-list. Firmware needing redirects requires a separate review.
export async function installRouterPolicy(context, origin) {
  if (typeof context.routeWebSocket !== 'function') throw new RelayError('BROWSER');
  await context.routeWebSocket('**/*', ws => ws.close().catch(() => {}));
  await context.route('**/*', async route => {
    const request = route.request();
    let response;
    try {
      if (!allowed(request.url(), request.method(), origin)) return await route.abort();
      response = await route.fetch({ maxRedirects: 0, timeout: 15_000 });
      const status = response.status();
      if (status >= 300 && status < 400 && status !== 304) return await route.abort();
      await route.fulfill({ response });
    } catch {
      await route.abort('failed').catch(() => {});
    } finally {
      if (response) await response.dispose().catch(() => {});
    }
  });
}

export async function connect(browser, password, config = {}) {
  const origin = config.origin || DEFAULT_ORIGIN;
  const context = await browser.newContext({
    locale: 'zh-CN', serviceWorkers: 'block', acceptDownloads: false, ignoreHTTPSErrors: false, permissions: [],
  });
  try {
    await installRouterPolicy(context, origin);
    const page = await context.newPage();
    const reader = await openInbox(page, password, config);
    return {
      contacts: reader.contacts,
      thread: reader.thread,
      logout: reader.logout,
      close: async ({ logout = false } = {}) => {
        if (logout) await timed(reader.logout(), 3_000).catch(() => {});
        await context.close();
      },
    };
  } catch (e) {
    await context.close().catch(() => {});
    if (e instanceof RelayError) throw e;
    throw new RelayError('OFFLINE');
  }
}
