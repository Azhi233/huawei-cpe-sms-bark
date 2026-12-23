import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chmodSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pushBark } from '../src/bark.mjs';
import { formatNotification } from '../src/filter.mjs';
import { allowed, connect, installRouterPolicy, launch, openInbox, probeCheckNotifications, readPages } from '../src/router.mjs';
import { syncOnce } from '../src/sync.mjs';

const root = realpathSync(tmpdir());
function stateFile(t) {
  const dir = mkdtempSync(join(root, 'cpe-sms-router-'));
  chmodSync(dir, 0o700);
  t.after(() => {
    assert.equal(realpathSync(dir), dir);
    assert.equal(dirname(dir), root);
    assert.match(dir, /\/cpe-sms-router-[a-z0-9_-]{6}$/i);
    rmSync(dir, { recursive: true, force: true });
  });
  return join(dir, 'inbox.json');
}

function sms(index, extras = {}) {
  return {
    phone: '000001111',
    index,
    date: `2026-12-01 10:00:${String(index).padStart(2, '0')}`,
    smstat: '0',
    curbox: '0',
    smstype: '1',
    content: `模拟正文 ${index}`,
    ...extras,
  };
}

test('只读白名单拒绝外站、写接口、非法 URL，并支持自定义 origin', () => {
  const url = 'http://192.168.8.1';
  assert.ok(allowed(`${url}/api/sms/sms-list-phone?format=xml`, 'POST'));
  assert.ok(allowed(`${url}/api/sms/sms-count-contact`, 'GET'));
  assert.ok(allowed(`${url}/api/user/logout`, 'POST'));
  for (const p of ['/api/sms/set-read', '/api/sms/delete-sms', '/api/sms/send-sms', '/api/wlan/basic-settings']) {
    assert.equal(allowed(`${url}${p}`, 'POST'), false);
  }
  assert.equal(allowed('http://192.168.8.1.invalid/', 'GET'), false);
  assert.equal(allowed('not-a-url', 'GET'), false);
  assert.equal(allowed('http://127.0.0.1:8080/api/sms/sms-count-contact', 'GET', 'http://127.0.0.1:8080'), true);
});

test('readPages 支持自定义分页大小并拒绝错位、重复与空响应', async () => {
  const many20 = Array.from({ length: 41 }, (_, i) => sms(i));
  const rows = await readPages(
    ({ op, page, size }) => (op === 'threadCount' ? '41' : many20.slice((page - 1) * size, page * size)),
    'test',
    20,
  );
  assert.equal(rows.length, 41);
  await assert.rejects(readPages(({ op }) => (op === 'count' ? '1' : [])), /CHANGED/);
  await assert.rejects(readPages(({ op }) => (op === 'threadCount' ? '20' : many20.slice(0, 10)), 'test'), /CHANGED/);
  await assert.rejects(readPages(({ op }) => (op === 'count' ? '2' : [sms(1), sms(1)])), /CHANGED/);
  await assert.rejects(readPages(() => undefined), /READ/);
});

const hasChrome = Boolean(process.env.CPE_PLAYWRIGHT_BIN && process.env.CPE_CHROME_BIN);

function mockRouterHtml({ titleDelayMs = 250, loginErrorCode = null } = {}) {
  return `<!DOCTYPE html><title></title><div id="app"><input type="password"><button>登录</button></div>
<script>
  setTimeout(() => { document.title = '5G CPE 5s'; }, ${titleDelayMs});
  document.querySelector('button').onclick = async () => {
    const loginErr = ${JSON.stringify(loginErrorCode)};
    if (loginErr) {
      await fetch('/api/user/authentication_login', { method: 'POST', body: 'x' }).catch(() => {});
      return;
    }
    const app = document.querySelector('#app'); app.replaceChildren(); location.hash = '/home';
    window.rows = [];
    window.opened = false;
    window.loggedOut = false;
    window.mockCountOverride = null;
    window.mockThreadOverride = null;
    const smsParent = { gSmsReadCount: 10, comeInStartTime: 1 };
    const main = { methods: { getApiSmsListContacts() { return window.rows.slice(0, 1); } } };
    const details = { methods: {
      getApiOneContactSmsCount() { return window.mockThreadOverride ? 1 : window.rows.length; },
      getApismsListPhone() {
        if (window.mockThreadOverride) return window.mockThreadOverride();
        return window.rows.filter(row => row.phone === this.apiPhone);
      },
      setSmsRead() { window.opened = true; }
    } };
    const target = {
      path: '/sms',
      components: { default: { components: { main, details } } },
      instances: { default: smsParent },
    };
    const router = {
      currentRoute: { value: { matched: [] } },
      getRoutes: () => [target],
      push(path) {
        if (path !== '/sms') throw new Error();
        location.hash = path;
        this.currentRoute.value.matched = [target];
      },
    };
    const store = {
      state: { Api: {} },
      dispatch: async (name, payload) => {
        if (name === 'heartBeatStop') return;
        if (name === 'commonPost' && payload?.name === 'userLogout') {
          window.loggedOut = payload?.data?.Logout === 1;
          await fetch('/api/user/logout', { method: 'POST' }).catch(() => {});
          return { response: 'OK' };
        }
        if (name === 'commonGet' && payload?.name === 'smsCountContact' && window.mockCountOverride) {
          return window.mockCountOverride();
        }
        return { response: { count: window.mockThreadOverride ? '1' : (window.rows.length ? '1' : '0') } };
      },
    };
    app.__vue_app__ = { config: { globalProperties: { $router: router, $store: store } } };
  };
</script>`;
}

test('真实 Chrome 离线模拟：异步 title 登录、同秒有序推送、不标已读、登出释放及异常分类',
  { skip: !hasChrome }, async t => {
    const mockConfig = { origin: 'http://127.0.0.1' };
    const browser = await launch();
    t.after(() => browser.close());

    // 1. Async title + normal same-second push + logout
    const ctx1 = await browser.newContext({ serviceWorkers: 'block' });
    const page1 = await ctx1.newPage();
    await ctx1.route('**/*', route => {
      const url = route.request().url();
      if (url.endsWith('/api/user/logout')) {
        return route.fulfill({ contentType: 'text/xml', body: '<response>OK</response>' });
      }
      if (url.endsWith('/api/sms/sms-count-contact')) {
        return route.abort('failed');
      }
      return route.fulfill({ contentType: 'text/html; charset=UTF-8', body: mockRouterHtml({ titleDelayMs: 250 }) });
    });
    const reader = await openInbox(page1, 'fixture', mockConfig);
    const file = stateFile(t);
    await syncOnce(reader, file, () => assert.fail('baseline should not send'));
    await page1.evaluate(items => { window.rows = items; }, [
      sms(3, { date: '2026-12-01 10:00:05', content: '同秒第二条' }),
      sms(2, { date: '2026-12-01 10:00:05', content: '同秒第一条' }),
    ]);
    const sent = [];
    await syncOnce(reader, file, message => pushBark('fixture', formatNotification(message), {
      fetchImpl: async (_, init) => {
        sent.push(JSON.parse(init.body).body);
        return { ok: true, json: async () => ({ code: 200 }) };
      },
    }));
    assert.deepEqual(sent, ['同秒第一条', '同秒第二条']);
    assert.equal(await page1.evaluate(() => window.opened), false);

    // 2. [undefined] empty thread -> CHANGED (not READ/TypeError)
    await page1.evaluate(() => { window.mockThreadOverride = () => [undefined]; });
    await assert.rejects(() => reader.thread('000001111'), /CHANGED/);
    await page1.evaluate(() => { window.mockThreadOverride = null; });

    // 3. 125002 -> EXPIRED
    await page1.evaluate(() => { window.mockCountOverride = () => ({ error: { code: '125002' } }); });
    await assert.rejects(() => reader.contacts(), /EXPIRED/);

    // 4. ERRORSTATUS -> OFFLINE
    await page1.evaluate(() => { window.mockCountOverride = () => ({ ERRORSTATUS: 'failed' }); });
    await assert.rejects(() => reader.contacts(), /OFFLINE/);

    // 5. route.abort on SMS request -> OFFLINE
    await page1.evaluate(() => {
      window.mockCountOverride = () => fetch('/api/sms/sms-count-contact').then(() => ({ response: { count: '0' } }));
    });
    await assert.rejects(() => reader.contacts(), /OFFLINE/);

    // 6. Redirect to #/homenologin or #/smallLogin -> EXPIRED
    await page1.evaluate(() => { window.mockCountOverride = null; location.hash = '/homenologin'; });
    await assert.rejects(() => reader.contacts(), /EXPIRED/);
    await page1.evaluate(() => { location.hash = '/smallLogin'; });
    await assert.rejects(() => reader.contacts(), /EXPIRED/);

    // 7. Logout fires userLogout({ Logout: 1 })
    await reader.logout();
    assert.equal(await page1.evaluate(() => window.loggedOut), true);
    await ctx1.close();

    // 8. connect() with login error 108006 -> LOGIN, 108005 -> LOGIN_BUSY
    for (const [code, expected] of [['108006', /LOGIN$/], ['108005', /LOGIN_BUSY/]]) {
      const ctx = await browser.newContext({ serviceWorkers: 'block' });
      const page = await ctx.newPage();
      await ctx.route('**/*', route => {
        if (route.request().url().includes('/api/user/authentication_login')) {
          return route.fulfill({
            contentType: 'text/xml',
            body: `<?xml version="1.0" encoding="UTF-8"?><error><code>${code}</code><message/></error>`,
          });
        }
        return route.fulfill({ contentType: 'text/html; charset=UTF-8', body: mockRouterHtml({ titleDelayMs: 50, loginErrorCode: code }) });
      });
      await assert.rejects(() => openInbox(page, 'fixture', mockConfig), expected);
      await ctx.close();
    }

    // 9. Use the actual request policy with a loopback-only fixture.
    const seen = [];
    const server = createServer((req, res) => {
      seen.push(req.url);
      if (req.url === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(mockRouterHtml({ titleDelayMs: 30 }));
      }
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: '/not-followed' });
        return res.end();
      }
      res.writeHead(200, { 'Content-Type': 'text/xml' });
      res.end('<response>OK</response>');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const origin = `http://127.0.0.1:${server.address().port}`;
    const conn = await connect(browser, 'fixture', { origin });
    await conn.close({ logout: true });
    assert.ok(seen.includes('/api/user/logout'));
    const guarded = await browser.newContext({ serviceWorkers: 'block' });
    await installRouterPolicy(guarded, origin);
    const guardedPage = await guarded.newPage();
    await guardedPage.goto(origin);
    assert.equal(await guardedPage.evaluate(() => fetch('/redirect').then(() => true, () => false)), false);
    assert.ok(seen.includes('/redirect'));
    assert.ok(!seen.includes('/not-followed'));
    await guarded.close();
  });

test('WebSocket 必须可拦截，且不会连接到服务端', async () => {
  const origin = 'http://127.0.0.1';
  await assert.rejects(installRouterPolicy({}, origin), /BROWSER/);
  let closed = false;
  await installRouterPolicy({
    routeWebSocket: async (_, handle) => handle({ close: async () => { closed = true; } }),
    route: async () => {},
  }, origin);
  assert.ok(closed);
});

test('probeCheckNotifications 解析未读数、存储满标志、错误响应与网络异常', async () => {
  const mkRes = (status, body) => ({
    status,
    text: async () => body,
    body: { cancel: async () => {} },
  });

  const ok0 = await probeCheckNotifications('http://127.0.0.1:9999', {
    fetchImpl: async () => mkRes(200, '<response><UnreadMessage>5</UnreadMessage><SmsStorageFull>0</SmsStorageFull></response>'),
  });
  assert.deepEqual(ok0, { supported: true, unread: 5, storageFull: false });

  const okFull = await probeCheckNotifications('http://127.0.0.1:9999', {
    fetchImpl: async () => mkRes(200, '<response><UnreadMessage>2</UnreadMessage><SmsStorageFull>1</SmsStorageFull></response>'),
  });
  assert.deepEqual(okFull, { supported: true, unread: 2, storageFull: true });

  const errXml = await probeCheckNotifications('http://127.0.0.1:9999', {
    fetchImpl: async () => mkRes(200, '<error><code>125002</code><message/></error>'),
  });
  assert.deepEqual(errXml, { supported: false });

  const notFound = await probeCheckNotifications('http://127.0.0.1:9999', {
    fetchImpl: async () => mkRes(404, 'not found'),
  });
  assert.deepEqual(notFound, { supported: false });

  await assert.rejects(() => probeCheckNotifications('http://127.0.0.1:9999', {
    fetchImpl: async () => mkRes(503, 'busy'),
  }), /OFFLINE/);

  await assert.rejects(() => probeCheckNotifications('http://127.0.0.1:9999', {
    fetchImpl: async () => { throw new TypeError('fetch failed'); },
  }), /OFFLINE/);
});
