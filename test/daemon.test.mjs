import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { loadConfig } from '../src/config.mjs';
import { runDoctor, runWatch } from '../src/daemon.mjs';
import { RelayError } from '../src/errors.mjs';

const root = realpathSync(tmpdir());
function makeConfig(t, overrides = {}) {
  const stateDir = mkdtempSync(join(root, 'cpe-sms-daemon-'));
  chmodSync(stateDir, 0o700);
  t.after(() => {
    assert.equal(realpathSync(stateDir), stateDir);
    assert.equal(dirname(stateDir), root);
    assert.match(stateDir, /\/cpe-sms-daemon-[a-z0-9_-]{6}$/i);
    rmSync(stateDir, { recursive: true, force: true });
  });
  return {
    ...loadConfig({ env: {
      CPE_STATE_DIR: stateDir, CPE_ROUTER_ORIGIN: 'http://127.0.0.1:0', CPE_ALLOW_HTTP_ROUTER: '1',
      CPE_BARK_KEY_FILE: join(stateDir, 'unused'), CPE_BARK_ENDPOINT: 'https://127.0.0.1:0/push', CPE_TRUST_CUSTOM_BARK: '1',
    }, argv: ['watch'] }),
    ...overrides,
  };
}

function fakeBrowser() {
  let connected = true;
  return {
    isConnected: () => connected,
    close: async () => { connected = false; },
  };
}

test('默认监听：既往短信不发，新普通短信显示正文和尾号，验证码隐藏，状态及日志不含内容', async t => {
  const config = makeConfig(t, { pollStrategy: 'persistent' });
  const ctl = new AbortController();
  const lines = [];
  const payloads = [];
  const row = {
    phone: '000001111', content: '合成正文标记', date: '2026-01-01 08:00:00',
    index: 1, curbox: '0', smstat: '0', smstype: '1',
  };
  const old = { ...row, index: 0, content: '历史收件样例' };
  const otp = { ...row, index: 2, content: '示例验证码 123456' };
  let tick = 0;
  await runWatch(config, {
    password: 'fixture-password',
    signal: ctl.signal,
    loadKeyFn: () => 'fixture-key',
    launchFn: async () => fakeBrowser(),
    connectFn: async () => ({
      contacts: async () => [tick ? otp : old],
      thread: async () => tick ? [otp, row, old] : [old], close: async () => {},
    }),
    pushFn: async (key, payload, { endpoint }) => { payloads.push({ key, endpoint, payload }); },
    logFn: line => lines.push(line),
    sleepFn: async () => { if (++tick >= 2) ctl.abort(); },
  });
  assert.equal(payloads.length, 2);
  assert.ok(payloads.every(item => item.key === 'fixture-key' && item.endpoint === config.barkEndpoint));
  assert.deepEqual(payloads[0].payload, {
    group: 'CPE 短信', level: 'active', isArchive: '0', title: '路由器收到新短信 · 尾号 1111', body: row.content,
  });
  assert.equal(payloads[1].payload.title, '路由器收到新短信');
  assert.match(payloads[1].payload.body, /已隐藏/);
  assert.ok(!JSON.stringify(payloads).includes('123456'));
  for (const file of ['inbox.json', 'health.json', 'status']) lines.push(readFileSync(join(config.stateDir, file), 'utf8'));
  for (const value of [row.content, row.phone, old.content, otp.content, 'fixture-key', 'fixture-password']) {
    assert.ok(!lines.join('\n').includes(value));
  }
});

test('OFFLINE 连续 10 次仍退避重试并最终自愈', async t => {
  const config = makeConfig(t, { pollStrategy: 'persistent' });
  const ctl = new AbortController();
  const waits = [];
  let attempts = 0;
  let clock = 1_000_000;
  await runWatch(config, {
    password: 'fixture-password',
    signal: ctl.signal,
    loadKeyFn: () => 'fixture-key-1234',
    launchFn: async () => fakeBrowser(),
    connectFn: async () => ({
      close: async () => {},
    }),
    syncFn: async () => {
      attempts++;
      if (attempts <= 10) throw new RelayError('OFFLINE');
      ctl.abort();
      return { contacts: 1, scanned: 1, baseline: false, delivered: 0 };
    },
    pushFn: async () => {},
    sleepFn: async ms => { waits.push(ms / 1000); clock += ms; },
    nowFn: () => clock,
    logFn: () => {},
    pid: 4242,
  });
  assert.equal(attempts, 11);
  assert.equal(waits.length, 10);
  assert.ok(waits.every(sec => sec >= config.pollIntervalSec && sec <= config.maxBackoffSec));
  assert.equal(existsSync(join(config.stateDir, 'pid')), false);
  const health = JSON.parse(readFileSync(join(config.stateDir, 'health.json'), 'utf8'));
  assert.equal(health.state, 'stopped');
  assert.equal(health.consecutiveFailures, 0);
});

test('LOGIN_BUSY 按 busyBackoffSec 退避重试并自愈；LOGIN 错误立即停止绝不重试', async t => {
  const config = makeConfig(t, { pollStrategy: 'persistent' });
  const ctl = new AbortController();
  const waits = [];
  let connects = 0;
  await runWatch(config, {
    password: 'fixture-password',
    signal: ctl.signal,
    loadKeyFn: () => 'fixture-key-1234',
    launchFn: async () => fakeBrowser(),
    connectFn: async () => {
      connects++;
      if (connects === 1) throw new RelayError('LOGIN_BUSY');
      return { close: async () => {} };
    },
    syncFn: async () => {
      ctl.abort();
      return { contacts: 0, scanned: 0, baseline: true, delivered: 0 };
    },
    sleepFn: async ms => { waits.push(ms / 1000); },
    logFn: () => {},
    pid: 5151,
  });
  assert.equal(connects, 2);
  assert.ok(waits[0] >= config.busyBackoffSec);

  let badConnects = 0;
  await assert.rejects(() => runWatch(config, {
    password: 'fixture-password',
    signal: new AbortController().signal,
    loadKeyFn: () => 'fixture-key-1234',
    launchFn: async () => fakeBrowser(),
    connectFn: async () => {
      badConnects++;
      throw new RelayError('LOGIN');
    },
    sleepFn: async () => assert.fail('must not retry LOGIN'),
    logFn: () => {},
    pid: 5152,
  }), /LOGIN/);
  assert.equal(badConnects, 1);
});

test('READ 第 3 次触发重连并在恢复后清零；连续 12 次则停止', async t => {
  const config = makeConfig(t, { pollStrategy: 'persistent' });
  const ctl = new AbortController();
  let closes = [];
  let calls = 0;
  let clock = 2_000_000;
  await runWatch(config, {
    password: 'fixture-password',
    signal: ctl.signal,
    loadKeyFn: () => 'fixture-key-1234',
    launchFn: async () => fakeBrowser(),
    connectFn: async () => ({
      close: async opts => { closes.push(opts); },
    }),
    syncFn: async () => {
      calls++;
      if (calls <= 3) throw new RelayError('READ');
      ctl.abort();
      return { contacts: 1, scanned: 1, baseline: false, delivered: 0 };
    },
    sleepFn: async ms => { clock += ms; },
    nowFn: () => clock,
    logFn: () => {},
    pid: 6161,
  });
  assert.equal(closes.length, 2); // logout: false on failure 3, then logout: true on abort
  assert.deepEqual(closes[0], { logout: false });
  assert.deepEqual(closes[1], { logout: true });

  let readCount = 0;
  await assert.rejects(() => runWatch(config, {
    password: 'fixture-password',
    signal: new AbortController().signal,
    loadKeyFn: () => 'fixture-key-1234',
    launchFn: async () => fakeBrowser(),
    connectFn: async () => ({ close: async () => {} }),
    syncFn: async () => {
      readCount++;
      throw new RelayError('READ');
    },
    sleepFn: async ms => { clock += ms; },
    nowFn: () => clock,
    logFn: () => {},
    pid: 6162,
  }), /READ/);
  assert.equal(readCount, 12);
});

test('status 路径不可写时 report() 不抛未捕获异常；runDoctor 返回结构化报告', async t => {
  const config = makeConfig(t, { pollStrategy: 'persistent' });
  mkdirSync(join(config.stateDir, 'status'), { mode: 0o700 });
  await assert.rejects(() => runWatch(config, {
    password: 'fixture-password',
    signal: new AbortController().signal,
    loadKeyFn: () => 'fixture-key-1234',
    launchFn: async () => fakeBrowser(),
    connectFn: async () => { throw new RelayError('LOGIN'); },
    logFn: () => {},
    pid: 7171,
  }), /LOGIN/);

  const docConfig = makeConfig(t, {
    playwrightBin: process.env.CPE_PLAYWRIGHT_BIN || '',
    chromeBin: process.env.CPE_CHROME_BIN || '',
  });
  const lines = [];
  const doc = await runDoctor(docConfig, {
    loadKeyFn: () => 'fixture-key-1234',
    probeFn: async () => ({ ok: true, status: 200 }),
    logFn: line => lines.push(line),
    nodeVersion: '24.0.0',
  });
  assert.equal(doc.checks.length, 6);
  for (const value of [docConfig.origin, docConfig.stateDir, docConfig.barkKeyFile, docConfig.chromeBin, docConfig.playwrightBin]) {
    if (value) assert.equal(lines.some(line => line.includes(value)), false);
  }
  if (docConfig.playwrightBin && docConfig.chromeBin) assert.equal(doc.ok, true);
});

test('轻量化模式：启动同步后空闲 0 启动、未读增加即拉起并登出、下降延迟核对、周期全量核对', async t => {
  const config = makeConfig(t, {
    pollStrategy: 'auto',
    pollIntervalSec: 15,
    busyBackoffSec: 60,
    fullSyncIntervalSec: 1800,
  });
  const ctl = new AbortController();
  const unreadSeq = [5, 5, 5, 6, 4, 4, 4];
  const fullFlags = [];
  const closeOpts = [];
  let launches = 0;
  let connects = 0;
  let browserCloses = 0;
  let tick = 0;
  let clock = 10_000_000;

  await runWatch(config, {
    password: 'fixture-password',
    signal: ctl.signal,
    loadKeyFn: () => 'fixture-key-1234',
    probeNotificationsFn: async () => {
      const unread = unreadSeq[Math.min(tick, unreadSeq.length - 1)];
      tick++;
      return { supported: true, unread, storageFull: false };
    },
    launchFn: async () => {
      launches++;
      return {
        isConnected: () => true,
        close: async () => { browserCloses++; },
      };
    },
    connectFn: async () => {
      connects++;
      return { close: async opts => { closeOpts.push(opts); } };
    },
    syncFn: async (_reader, _file, _send, opts) => {
      fullFlags.push(opts.full);
      return { contacts: 1, scanned: 1, baseline: fullFlags.length === 1, delivered: 0 };
    },
    sleepFn: async ms => {
      if (tick === 5) {
        // After unread drop 6 -> 4, must NOT launch yet.
        assert.equal(launches, 2);
        clock += config.busyBackoffSec * 1000;
      } else if (tick === 6) {
        // Reconcile after drop should have run (launch #3, non-full).
        assert.equal(launches, 3);
        clock += config.fullSyncIntervalSec * 1000;
      } else if (tick >= 7) {
        ctl.abort();
      } else {
        clock += ms;
      }
    },
    nowFn: () => clock,
    logFn: () => {},
    pid: 8181,
  });

  assert.equal(launches, 4);
  assert.equal(connects, 4);
  assert.equal(browserCloses, 4);
  assert.deepEqual(fullFlags, [true, false, false, true]);
  assert.deepEqual(closeOpts, [
    { logout: true },
    { logout: true },
    { logout: true },
    { logout: true },
  ]);
  const health = JSON.parse(readFileSync(join(config.stateDir, 'health.json'), 'utf8'));
  assert.equal(health.pollMode, 'lightweight');
  assert.equal(health.browserActive, false);
  assert.equal(health.syncCount, 4);
  assert.equal(health.unreadCount, 4);
  assert.equal(health.state, 'stopped');
});

test('轻量化模式：空闲 OFFLINE 不拉起 Chrome 且恢复后 forceSync；LOGIN_BUSY 退避保留未读触发', async t => {
  const config = makeConfig(t, { pollStrategy: 'auto', busyBackoffSec: 60 });
  const ctl = new AbortController();
  const waits = [];
  let launches = 0;
  let connects = 0;
  let probeCalls = 0;
  let clock = 20_000_000;

  await runWatch(config, {
    password: 'fixture-password',
    signal: ctl.signal,
    loadKeyFn: () => 'fixture-key-1234',
    probeNotificationsFn: async () => {
      probeCalls++;
      if (probeCalls === 2) throw new RelayError('OFFLINE');
      if (probeCalls >= 4) return { supported: true, unread: 6, storageFull: false };
      return { supported: true, unread: 5, storageFull: false };
    },
    launchFn: async () => {
      launches++;
      return fakeBrowser();
    },
    connectFn: async () => {
      connects++;
      if (connects === 3) throw new RelayError('LOGIN_BUSY');
      return { close: async () => {} };
    },
    syncFn: async () => {
      if (connects === 4) ctl.abort();
      return { contacts: 1, scanned: 1, baseline: false, delivered: 0 };
    },
    sleepFn: async ms => { waits.push(ms / 1000); clock += ms; },
    nowFn: () => clock,
    logFn: () => {},
    pid: 8282,
  });

  // probeCalls: 1 (startup sync #1) -> 2 (OFFLINE, no launch) -> 3 (forceSync #2)
  // -> 4 (unread 5->6, LOGIN_BUSY #3) -> 5 (retry #4, succeeds and aborts)
  assert.equal(launches, 4);
  assert.equal(connects, 4);
  assert.ok(waits[1] < config.minReloginIntervalSec); // idle OFFLINE did not trigger 120s relogin throttle
  assert.ok(waits[3] >= config.busyBackoffSec); // LOGIN_BUSY backed off >= busyBackoffSec
});

test('轻量化模式：BARK 失败仍 logout 并重试；启动 LOGIN 错误立即停止', async t => {
  const config = makeConfig(t, { pollStrategy: 'lightweight' });
  const ctl = new AbortController();
  const closeOpts = [];
  let syncCalls = 0;
  let clock = 30_000_000;

  await runWatch(config, {
    password: 'fixture-password',
    signal: ctl.signal,
    loadKeyFn: () => 'fixture-key-1234',
    probeNotificationsFn: async () => ({ supported: true, unread: 5, storageFull: false }),
    launchFn: async () => fakeBrowser(),
    connectFn: async () => ({ close: async opts => { closeOpts.push(opts); } }),
    syncFn: async () => {
      syncCalls++;
      if (syncCalls === 1) throw new RelayError('BARK');
      ctl.abort();
      return { contacts: 1, scanned: 1, baseline: false, delivered: 1 };
    },
    sleepFn: async ms => { clock += ms; },
    nowFn: () => clock,
    logFn: () => {},
    pid: 8383,
  });
  assert.equal(syncCalls, 2);
  assert.deepEqual(closeOpts, [{ logout: true }, { logout: true }]);

  let badConnects = 0;
  await assert.rejects(() => runWatch(config, {
    password: 'fixture-password',
    signal: new AbortController().signal,
    loadKeyFn: () => 'fixture-key-1234',
    probeNotificationsFn: async () => ({ supported: true, unread: 5, storageFull: false }),
    launchFn: async () => fakeBrowser(),
    connectFn: async () => {
      badConnects++;
      throw new RelayError('LOGIN');
    },
    sleepFn: async () => assert.fail('must not retry LOGIN'),
    logFn: () => {},
    pid: 8384,
  }), /LOGIN/);
  assert.equal(badConnects, 1);
});

test('pollStrategy：auto 在接口不支持时回退 persistent；lightweight 抛 PAGE；非法值抛 ARGS', async t => {
  const autoConfig = makeConfig(t, { pollStrategy: 'auto' });
  const ctl = new AbortController();
  await runWatch(autoConfig, {
    password: 'fixture-password',
    signal: ctl.signal,
    loadKeyFn: () => 'fixture-key-1234',
    probeNotificationsFn: async () => ({ supported: false }),
    launchFn: async () => fakeBrowser(),
    connectFn: async () => ({ close: async () => {} }),
    syncFn: async () => {
      ctl.abort();
      return { contacts: 0, scanned: 0, baseline: true, delivered: 0 };
    },
    logFn: () => {},
    pid: 8484,
  });
  const health = JSON.parse(readFileSync(join(autoConfig.stateDir, 'health.json'), 'utf8'));
  assert.equal(health.pollMode, 'persistent');

  const lwConfig = makeConfig(t, { pollStrategy: 'lightweight' });
  await assert.rejects(() => runWatch(lwConfig, {
    password: 'fixture-password',
    signal: new AbortController().signal,
    loadKeyFn: () => 'fixture-key-1234',
    probeNotificationsFn: async () => ({ supported: false }),
    logFn: () => {},
    pid: 8485,
  }), /PAGE/);

  assert.throws(() => loadConfig({ env: { CPE_POLL_STRATEGY: 'invalid', CPE_ALLOW_HTTP_ROUTER: '1' }, argv: ['watch'] }), /ARGS/);
});
