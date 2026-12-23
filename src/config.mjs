import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { RelayError } from './errors.mjs';

const VALID_MODES = new Set(['watch', 'check', 'test', 'doctor']);
const VALID_POLL_STRATEGIES = new Set(['auto', 'lightweight', 'persistent']);
export const DEFAULT_BARK = 'https://api.day.app/push';
export const DEFAULT_PRIVACY = 'redact';
export const profileDir = (home = homedir()) => join(home, '.config/cpe-sms');
export const defaultKeyFile = home => join(profileDir(home), 'bark.key');
const PRIVACY_FLAGS = new Map([
  ['--private', 'private'], ['--forward-text', 'redact'], ['--allow-sensitive', 'full'],
]);

function parsePollStrategy(raw, fallback = 'auto') {
  if (raw === undefined || raw === '') return fallback;
  const value = String(raw).trim();
  if (!VALID_POLL_STRATEGIES.has(value)) throw new RelayError('ARGS');
  return value;
}

function parseIntInRange(raw, fallback, min, max) {
  if (raw === undefined || raw === '') return fallback;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) throw new RelayError('ARGS');
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new RelayError('ARGS');
  return value;
}

// A private address limits the destination; it does not authenticate a device.
function isLocalAddress(hostname) {
  const host = hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) === 4) {
    const [a, b] = host.split('.').map(Number);
    return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
  }
  return isIP(host) === 6 && (host === '::1' || /^f[cd][0-9a-f]{2}:/i.test(host));
}

function parseHttpOrigin(raw, fallback) {
  const value = raw === undefined || raw === '' ? fallback : String(raw).trim();
  let url;
  try { url = new URL(value); } catch { throw new RelayError('ARGS'); }
  if (!/^https?:\/\/[^/?#@\\\s]+\/?$/i.test(value) || !isLocalAddress(url.hostname)) {
    throw new RelayError('ARGS');
  }
  return url.origin;
}

function parseHttpsUrl(raw, fallback) {
  const value = raw === undefined || raw === '' ? fallback : String(raw).trim();
  let url;
  try { url = new URL(value); } catch { throw new RelayError('ARGS'); }
  if (url.protocol !== 'https:' || url.username || url.password || /[?#\\\s]/.test(value)) {
    throw new RelayError('ARGS');
  }
  return url.toString();
}

export function parseCliArgs(argv) {
  if (!Array.isArray(argv) || argv.length === 0) throw new RelayError('ARGS');
  const [mode, ...flags] = argv;
  if (!VALID_MODES.has(mode)) throw new RelayError('ARGS');

  let privacyMode;
  let barkArchive = false;

  for (const flag of flags) {
    if (PRIVACY_FLAGS.has(flag)) {
      const next = PRIVACY_FLAGS.get(flag);
      if (mode !== 'watch' || (privacyMode && privacyMode !== next)) throw new RelayError('ARGS');
      privacyMode = next;
    } else if (flag === '--archive') {
      if (mode !== 'watch' && mode !== 'test') throw new RelayError('ARGS');
      barkArchive = true;
    } else {
      throw new RelayError('ARGS');
    }
  }

  return { mode, privacyMode: privacyMode ?? DEFAULT_PRIVACY, barkArchive };
}

export function loadConfig({ env = process.env, argv = [] } = {}) {
  const cli = argv.length > 0 ? parseCliArgs(argv) : { mode: null, privacyMode: DEFAULT_PRIVACY, barkArchive: false };
  const origin = parseHttpOrigin(env.CPE_ROUTER_ORIGIN, 'http://192.168.8.1');
  const barkEndpoint = parseHttpsUrl(env.CPE_BARK_ENDPOINT, DEFAULT_BARK);
  if (env.NODE_TLS_REJECT_UNAUTHORIZED === '0') throw new RelayError('TLS');
  if (['check', 'watch'].includes(cli.mode) && origin.startsWith('http:') && env.CPE_ALLOW_HTTP_ROUTER !== '1') {
    throw new RelayError('HTTP_ROUTER');
  }
  // Missing either half of a self-hosted configuration must not route to a different service.
  if ((barkEndpoint !== DEFAULT_BARK) !== (env.CPE_TRUST_CUSTOM_BARK === '1')) {
    throw new RelayError('CUSTOM_BARK');
  }
  const expectedTitle = (env.CPE_ROUTER_TITLE === undefined || env.CPE_ROUTER_TITLE === ''
    ? '5G CPE 5s'
    : String(env.CPE_ROUTER_TITLE)).trim();
  if (!expectedTitle || expectedTitle.length > 256 || /[\x00-\x1f\x7f]/.test(expectedTitle)) throw new RelayError('ARGS');

  const stateDir = env.CPE_STATE_DIR === undefined || env.CPE_STATE_DIR === ''
    ? join(env.HOME || homedir(), '.local/state/cpe-sms')
    : String(env.CPE_STATE_DIR);
  const barkKeyFile = env.CPE_BARK_KEY_FILE === undefined || env.CPE_BARK_KEY_FILE === ''
    ? defaultKeyFile(env.HOME || homedir())
    : String(env.CPE_BARK_KEY_FILE);
  if (!stateDir.trim() || !barkKeyFile.trim()) throw new RelayError('ARGS');

  return {
    ...cli,
    origin,
    expectedTitle,
    stateDir,
    stateFile: join(stateDir, 'inbox.json'),
    barkKeyFile,
    barkEndpoint,
    pollIntervalSec: parseIntInRange(env.CPE_POLL_INTERVAL_SEC, 15, 5, 3600),
    fullSyncIntervalSec: parseIntInRange(env.CPE_FULL_SYNC_INTERVAL_SEC, 1800, 60, 86400),
    maxBackoffSec: parseIntInRange(env.CPE_MAX_BACKOFF_SEC, 300, 30, 3600),
    minReloginIntervalSec: parseIntInRange(env.CPE_MIN_RELOGIN_INTERVAL_SEC, 120, 15, 600),
    busyBackoffSec: parseIntInRange(env.CPE_BUSY_BACKOFF_SEC, 60, 30, 600),
    maxSeenEntries: parseIntInRange(env.CPE_MAX_SEEN_ENTRIES, 5000, 500, 50000),
    pollStrategy: parsePollStrategy(env.CPE_POLL_STRATEGY, 'auto'),
    playwrightBin: env.CPE_PLAYWRIGHT_BIN || '',
    chromeBin: env.CPE_CHROME_BIN || '',
  };
}
