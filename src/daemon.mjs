import { setTimeout as delay } from 'node:timers/promises';
import { loadBarkKey, pushBark } from './bark.mjs';
import { classifyError, ERROR_MESSAGES, RelayError } from './errors.mjs';
import { formatNotification } from './filter.mjs';
import { connect, inspectPlaywright, inspectTool, launch, probeCheckNotifications, probeRouterReachable } from './router.mjs';
import { ensureSecureDir, removePidFile, writePidFile, writeStatusFiles } from './state.mjs';
import { syncOnce } from './sync.mjs';

const PRIVACY_LABELS = {
  redact: '普通短信转发正文（敏感信息隐藏）',
  private: '仅提醒模式（隐藏全部正文）',
  full: '完整转发模式（包含敏感短信）',
};

function formatLine(message, nowMs) {
  return `[${new Date(nowMs).toLocaleString('zh-CN', { hour12: false })}] ${message}`;
}

function defaultSleep(ms, signal) {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return delay(ms, undefined, { signal }).catch(() => {});
}

export async function runTest(config, deps = {}) {
  const {
    loadKeyFn = loadBarkKey,
    pushFn = pushBark,
    logFn = line => console.log(line),
    nowFn = () => Date.now(),
  } = deps;
  const key = loadKeyFn(config.barkKeyFile);
  const payload = formatNotification(
    { phone: '', text: 'Bark 通道测试成功。这是一条模拟消息，不含真实短信。' },
    { privacyMode: 'full', barkArchive: config.barkArchive },
  );
  await pushFn(key, payload, { endpoint: config.barkEndpoint });
  logFn(formatLine('Bark 服务器已接收测试消息，请在 iPhone 上查看。', nowFn()));
}

export async function runCheck(config, deps = {}) {
  const {
    password,
    launchFn = launch,
    connectFn = connect,
    syncFn = syncOnce,
    logFn = line => console.log(line),
    nowFn = () => Date.now(),
  } = deps;
  if (!password) throw new RelayError('KEYBOARD');
  let browser = null;
  let reader = null;
  try {
    logFn(formatLine('正在通过管理页检查短信收件箱…', nowFn()));
    browser = await launchFn(config);
    reader = await connectFn(browser, password, config);
    const stats = await syncFn(reader, config.stateFile, () => {
      throw new RelayError('OTHER');
    }, { check: true, maxSeen: config.maxSeenEntries });
    logFn(formatLine(`只读检查成功：${stats.contacts} 个会话，${stats.scanned} 条收件。未推送，未建立基线。`, nowFn()));
    return stats;
  } finally {
    if (reader) await reader.close({ logout: true }).catch(() => {});
    if (browser) await browser.close().catch(() => {});
  }
}

export async function runWatch(config, deps = {}) {
  const {
    password,
    signal = new AbortController().signal,
    launchFn = launch,
    connectFn = connect,
    syncFn = syncOnce,
    loadKeyFn = loadBarkKey,
    pushFn = pushBark,
    probeNotificationsFn = probeCheckNotifications,
    sleepFn = defaultSleep,
    nowFn = () => Date.now(),
    logFn = line => console.log(line),
    pid = process.pid,
  } = deps;

  if (!password) throw new RelayError('KEYBOARD');
  ensureSecureDir(config.stateDir);
  const key = loadKeyFn(config.barkKeyFile);
  writePidFile(config.stateDir, pid);

  const startedAt = new Date(nowFn()).toISOString();
  let lastSuccessAt = null;
  let lastErrorCode = null;
  let failures = 0;
  let readFailures = 0;
  let changedFailures = 0;
  let reconnects = 0;
  let delivered = 0;
  let lastFull = 0;
  let lastLogin = 0;
  let pollMode = config.pollStrategy === 'persistent' ? 'persistent' : 'auto';
  let modeResolved = config.pollStrategy === 'persistent';
  let browserActive = false;
  let syncCount = 0;
  let unreadCount = null;
  let smsStorageFull = null;
  let initialized = false;
  let lastUnread = null;
  let forceSync = true;
  let nextReconcileAt = 0;
  let browser = null;
  let reader = null;

  function report(message, state = 'running') {
    const nowMs = nowFn();
    const line = formatLine(message, nowMs);
    try { logFn(line); } catch {}
    try {
      writeStatusFiles(config.stateDir, {
        line,
        health: {
          pid,
          state,
          privacyMode: config.privacyMode,
          barkArchive: config.barkArchive,
          pollMode,
          browserActive,
          syncCount,
          unreadCount,
          smsStorageFull,
          startedAt,
          updatedAt: new Date(nowMs).toISOString(),
          lastSuccessAt,
          lastErrorCode,
          delivered,
          consecutiveFailures: failures,
          readFailures,
          changedFailures,
          reconnects,
        },
      });
    } catch {
      // Never crash the loop or replace a clean stop/error message when status writes fail.
    }
  }

  const backoffSec = count => Math.min(config.maxBackoffSec, config.pollIntervalSec * (2 ** Math.min(count - 1, 5)));
  const reloginWaitSec = () => (lastLogin > 0
    ? Math.max(0, Math.ceil((lastLogin + config.minReloginIntervalSec * 1000 - nowFn()) / 1000))
    : 0);

  const send = sms => {
    signal.throwIfAborted();
    return pushFn(
      key,
      formatNotification(sms, { privacyMode: config.privacyMode, barkArchive: config.barkArchive }),
      { endpoint: config.barkEndpoint },
    );
  };

  report('正在通过管理页检查短信收件箱…', 'starting');

  let abortTimer = null;
  const onAbort = () => {
    // Allow normal finally logout first; force-close browser if a router call hangs.
    abortTimer = setTimeout(() => {
      browser?.close().catch(() => {});
    }, 3_500);
    abortTimer.unref?.();
  };
  signal.addEventListener('abort', onAbort, { once: true });

  try {
    while (!signal.aborted) {
      let waitSec = config.pollIntervalSec;
      let attemptedLoginThisTick = false;
      let probe = null;
      try {
        if (!modeResolved) {
          probe = await probeNotificationsFn(config.origin, { timeoutMs: 5_000 });
          if (signal.aborted) break;
          if (probe?.supported) {
            pollMode = 'lightweight';
            modeResolved = true;
          } else if (config.pollStrategy === 'auto') {
            pollMode = 'persistent';
            modeResolved = true;
          } else {
            throw new RelayError('PAGE');
          }
        }

        if (pollMode === 'lightweight') {
          if (!probe) {
            probe = await probeNotificationsFn(config.origin, { timeoutMs: 5_000 });
            if (signal.aborted) break;
          }
          if (!probe?.supported) {
            if (config.pollStrategy === 'auto') {
              pollMode = 'persistent';
              modeResolved = true;
              continue;
            }
            throw new RelayError('PAGE');
          }

          unreadCount = probe.unread;
          smsStorageFull = Boolean(probe.storageFull);
          const storageHint = smsStorageFull ? '（提示：路由器短信存储已满，请及时清理）' : '';
          const nowMs = nowFn();
          const unreadIncreased = initialized && lastUnread !== null && probe.unread > lastUnread;
          const unreadDecreased = initialized && lastUnread !== null && probe.unread < lastUnread;
          if (unreadDecreased) {
            lastUnread = probe.unread;
            nextReconcileAt = Math.min(nextReconcileAt || Infinity, nowMs + config.busyBackoffSec * 1000);
          }
          const fullDue = !initialized || lastFull === 0 || (nowMs - lastFull) >= config.fullSyncIntervalSec * 1000;
          const reconcileDue = nextReconcileAt > 0 && nowMs >= nextReconcileAt;
          const shouldSync = !initialized || forceSync || unreadIncreased || fullDue || reconcileDue;

          if (shouldSync) {
            let ephemeralBrowser = null;
            let ephemeralReader = null;
            let shouldLogout = true;
            let stats = null;
            try {
              ephemeralBrowser = await launchFn(config);
              browser = ephemeralBrowser;
              browserActive = true;
              if (signal.aborted) break;
              attemptedLoginThisTick = true;
              ephemeralReader = await connectFn(ephemeralBrowser, password, config);
              reader = ephemeralReader;
              lastLogin = nowFn();
              if (signal.aborted) break;
              stats = await syncFn(ephemeralReader, config.stateFile, send, {
                check: false,
                full: fullDue,
                maxSeen: config.maxSeenEntries,
              });
              syncCount++;
            } catch (err) {
              const errCode = classifyError(err);
              if (errCode === 'OFFLINE' || errCode === 'EXPIRED' || errCode === 'LOGIN_BUSY') {
                shouldLogout = false;
              }
              throw err;
            } finally {
              if (ephemeralReader) {
                await ephemeralReader.close({ logout: shouldLogout }).catch(() => {});
                if (reader === ephemeralReader) reader = null;
              }
              if (ephemeralBrowser) {
                await ephemeralBrowser.close().catch(() => {});
                if (browser === ephemeralBrowser) browser = null;
              }
              browserActive = false;
            }

            if (!stats || signal.aborted) break;
            initialized = true;
            lastUnread = probe.unread;
            forceSync = false;
            if (fullDue) lastFull = nowFn();
            nextReconcileAt = nowFn() + config.fullSyncIntervalSec * 1000;
            delivered += stats.delivered;
            failures = 0;
            readFailures = 0;
            changedFailures = 0;
            lastErrorCode = null;
            lastSuccessAt = new Date(nowFn()).toISOString();
            const prefix = stats.baseline ? '历史短信基线已建立。' : '';
            report(`${prefix}监听正常（轻量化按需模式），${PRIVACY_LABELS[config.privacyMode]}，本次运行已推送 ${delivered} 条。${storageHint}`, 'running');
          } else {
            failures = 0;
            readFailures = 0;
            changedFailures = 0;
            lastErrorCode = null;
            lastSuccessAt = new Date(nowFn()).toISOString();
            report(`监听正常（轻量化按需模式），${PRIVACY_LABELS[config.privacyMode]}，本次运行已推送 ${delivered} 条。${storageHint}`, 'running');
          }
        } else {
          if (!browser?.isConnected?.()) {
            if (browser) await browser.close().catch(() => {});
            browser = await launchFn(config);
            browserActive = true;
            reader = null;
          }
          if (signal.aborted) break;
          if (!reader) {
            attemptedLoginThisTick = true;
            reader = await connectFn(browser, password, config);
            lastLogin = nowFn();
          }
          const nowMs = nowFn();
          const full = lastFull === 0 || (nowMs - lastFull) >= config.fullSyncIntervalSec * 1000;
          const stats = await syncFn(reader, config.stateFile, send, {
            check: false,
            full,
            maxSeen: config.maxSeenEntries,
          });
          syncCount++;
          if (full) lastFull = nowFn();
          delivered += stats.delivered;
          failures = 0;
          readFailures = 0;
          changedFailures = 0;
          lastErrorCode = null;
          lastSuccessAt = new Date(nowFn()).toISOString();
          const prefix = stats.baseline ? '历史短信基线已建立。' : '';
          report(`${prefix}监听正常，${PRIVACY_LABELS[config.privacyMode]}，本次运行已推送 ${delivered} 条。`, 'running');
        }
      } catch (err) {
        if (signal.aborted) break;
        const code = classifyError(err);
        lastErrorCode = code;
        if (!['OFFLINE', 'BARK', 'EXPIRED', 'CHANGED', 'READ', 'LOGIN_BUSY'].includes(code)) {
          report(`操作失败：${ERROR_MESSAGES[code]}`, 'error');
          throw err instanceof RelayError ? err : new RelayError(code);
        }

        if (pollMode === 'lightweight') {
          forceSync = true;
        }

        failures++;
        waitSec = backoffSec(failures);

        if (code === 'LOGIN_BUSY') {
          readFailures = 0;
          changedFailures = 0;
          if (reader) {
            await reader.close({ logout: false }).catch(() => {});
            reader = null;
            reconnects++;
          } else if (pollMode === 'lightweight' && attemptedLoginThisTick) {
            reconnects++;
          }
          waitSec = Math.max(waitSec, config.busyBackoffSec);
        } else if (code === 'OFFLINE' || code === 'EXPIRED') {
          readFailures = 0;
          changedFailures = 0;
          if (reader) {
            await reader.close({ logout: false }).catch(() => {});
            reader = null;
            reconnects++;
          } else if (pollMode === 'lightweight' && attemptedLoginThisTick) {
            reconnects++;
          }
          if (pollMode === 'persistent' || attemptedLoginThisTick) {
            waitSec = Math.max(waitSec, reloginWaitSec());
          }
        } else if (code === 'BARK') {
          readFailures = 0;
          changedFailures = 0;
        } else if (code === 'READ') {
          readFailures++;
          changedFailures = 0;
          if (readFailures % 3 === 0) {
            if (reader) {
              await reader.close({ logout: false }).catch(() => {});
              reader = null;
              reconnects++;
            } else if (pollMode === 'lightweight' && attemptedLoginThisTick) {
              reconnects++;
            }
            waitSec = Math.max(waitSec, reloginWaitSec());
          }
          if (readFailures >= 12) {
            report(`操作失败：${ERROR_MESSAGES[code]}`, 'error');
            throw new RelayError(code);
          }
        } else if (code === 'CHANGED') {
          changedFailures++;
          readFailures = 0;
          if (changedFailures === 5) {
            if (reader) {
              await reader.close({ logout: false }).catch(() => {});
              reader = null;
              reconnects++;
            } else if (pollMode === 'lightweight' && attemptedLoginThisTick) {
              reconnects++;
            }
            waitSec = Math.max(waitSec, reloginWaitSec());
          }
          if (changedFailures >= 10) {
            report(`操作失败：${ERROR_MESSAGES[code]}`, 'error');
            throw new RelayError(code);
          }
        }

        report(`${ERROR_MESSAGES[code]}${waitSec} 秒后重试。`, 'retrying');
      }

      if (!signal.aborted) await sleepFn(waitSec * 1000, signal);
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    if (abortTimer) clearTimeout(abortTimer);
    if (reader) await reader.close({ logout: true }).catch(() => {});
    if (browser) await browser.close().catch(() => {});
    browserActive = false;
    removePidFile(config.stateDir, pid);
    if (signal.aborted) report('监听已停止。', 'stopped');
  }
}

export async function runDoctor(config, deps = {}) {
  const {
    loadKeyFn = loadBarkKey,
    probeFn = probeRouterReachable,
    logFn = line => console.log(line),
    nodeVersion = process.versions.node,
  } = deps;

  const checks = [];
  const record = (name, ok, detail) => {
    checks.push({ name, ok, detail });
    logFn(`[${ok ? 'OK' : 'FAIL'}] ${name}：${detail}`);
  };

  const major = Number.parseInt(String(nodeVersion).split('.')[0], 10);
  record('Node.js 版本', major >= 22, `v${nodeVersion}（要求 >=22）`);

  try {
    ensureSecureDir(config.stateDir);
    record('状态目录权限', true, '属主匹配且权限 700');
  } catch {
    record('状态目录权限', false, ERROR_MESSAGES.STATE);
  }

  try {
    loadKeyFn(config.barkKeyFile);
    record('Bark 设备密钥', true, '属主、权限及格式检查通过');
  } catch {
    record('Bark 设备密钥', false, ERROR_MESSAGES.KEY);
  }

  try {
    const info = inspectPlaywright(config.playwrightBin);
    record('Playwright', true, info.groupWritable ? '入口可解析；存在组写权限，请确认该组仅含可信用户' : '已找到入口，未执行第三方代码');
  } catch {
    record('Playwright', false, '未找到可加载的 Playwright 命令行包。');
  }

  try {
    const info = inspectTool(config.chromeBin);
    record('Chrome 浏览器', true, info.groupWritable ? '可执行；存在组写权限，请确认该组仅含可信用户' : '已找到可执行文件');
  } catch {
    record('Chrome 浏览器', false, '未找到可执行的 Chrome / Chromium。');
  }

  const probe = await probeFn(config.origin, 5_000);
  if (probe?.ok) {
    const note = probe.notifications?.supported
      ? '，支持轻量化免登录轮询'
      : '';
    record('路由器可达性', true, `HTTP ${probe.status}${note}；可达不代表设备身份已验证`);
  } else {
    record('路由器可达性', false, '不可达或超时');
  }

  return { ok: checks.every(item => item.ok), checks };
}
