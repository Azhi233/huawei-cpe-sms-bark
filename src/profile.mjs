import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { isBarkKey } from './bark.mjs';
import { DEFAULT_BARK, defaultKeyFile, loadConfig, profileDir } from './config.mjs';
import { RelayError } from './errors.mjs';
import { ensureSecureDir } from './state.mjs';

function paths(home) {
  if (!home || !isAbsolute(home)) throw new RelayError('PROFILE');
  const dir = profileDir(home);
  return { dir, settings: join(dir, 'cpe-sms.json'), key: defaultKeyFile(home) };
}

// The wizard writes only the current account's files. No network, password, or shell evaluation.
export function createProfile(home, { origin, title, endpoint, trustCustom, key }) {
  const files = paths(home);
  if (!isBarkKey(key)) throw new RelayError('KEY');
  const cfg = loadConfig({ env: {
    HOME: home, CPE_ROUTER_ORIGIN: origin, CPE_ROUTER_TITLE: title,
    CPE_BARK_ENDPOINT: endpoint, CPE_TRUST_CUSTOM_BARK: trustCustom,
  } });
  const settings = {
    origin: cfg.origin, expectedTitle: cfg.expectedTitle, barkEndpoint: cfg.barkEndpoint,
    trustCustomBark: cfg.barkEndpoint !== DEFAULT_BARK,
  };
  if (Buffer.byteLength(settings.barkEndpoint) > 2048) throw new RelayError('ARGS');
  try {
    ensureSecureDir(files.dir);
    for (const target of [files.settings, files.key]) {
      if (lstatSync(target, { throwIfNoEntry: false })) throw new RelayError('CONFIG_EXISTS');
    }
    const opts = { flag: 'wx', mode: 0o600, flush: true };
    writeFileSync(files.settings, JSON.stringify(settings, null, 2) + '\n', opts);
    writeFileSync(files.key, key + '\n', opts);
  } catch (err) {
    if (err?.code === 'EEXIST' || err?.code === 'CONFIG_EXISTS') throw new RelayError('CONFIG_EXISTS');
    throw new RelayError('PROFILE');
  }
}

// Never interpret local settings as shell code or spread arbitrary keys into the environment.
export function withProfile(env) {
  const files = paths(env.HOME);
  let fd;
  try {
    if (!lstatSync(files.settings, { throwIfNoEntry: false })) {
      // Don't redirect a self-hosted key to the official service if settings are lost.
      if (!env.CPE_BARK_KEY_FILE && lstatSync(files.key, { throwIfNoEntry: false })) throw new Error();
      return env;
    }
    ensureSecureDir(files.dir);
    fd = openSync(files.settings, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid()
        || ![0o400, 0o600].includes(st.mode & 0o7777) || st.size > 8192) throw new Error();
    const { origin, expectedTitle, barkEndpoint, trustCustomBark } = JSON.parse(readFileSync(fd, 'utf8'));
    if (![origin, expectedTitle, barkEndpoint].every(v => typeof v === 'string' && v.trim())
        || typeof trustCustomBark !== 'boolean') throw new Error();
    const merged = {
      ...env, CPE_ROUTER_ORIGIN: env.CPE_ROUTER_ORIGIN || origin,
      CPE_ROUTER_TITLE: env.CPE_ROUTER_TITLE || expectedTitle,
    };
    // A destination override needs its own opt-in, never the profile's trust flag.
    if (!env.CPE_BARK_ENDPOINT) {
      merged.CPE_BARK_ENDPOINT = barkEndpoint;
      merged.CPE_TRUST_CUSTOM_BARK = env.CPE_TRUST_CUSTOM_BARK || (trustCustomBark ? '1' : '');
    }
    return merged;
  } catch {
    throw new RelayError('PROFILE');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
