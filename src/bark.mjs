import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { DEFAULT_BARK, defaultKeyFile } from './config.mjs';
import { RelayError } from './errors.mjs';

export const isBarkKey = value => typeof value === 'string' && /^[A-Za-z0-9_-]{8,256}$/.test(value);

export function loadBarkKey(keyFile = defaultKeyFile()) {
  // Never consult external env files, shell history, or browser profiles.
  let fd;
  try {
    fd = openSync(keyFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid()
        || ![0o400, 0o600].includes(st.mode & 0o7777) || st.size > 1024) {
      throw new Error();
    }
    const key = readFileSync(fd, 'utf8').trim();
    if (!isBarkKey(key)) throw new Error();
    return key;
  } catch {
    throw new RelayError('KEY');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export async function pushBark(
  key,
  payload,
  { endpoint = DEFAULT_BARK, fetchImpl = fetch, timeoutMs = 12_000 } = {},
) {
  let target;
  try {
    target = new URL(endpoint);
    if (target.protocol !== 'https:' || target.username || target.password || target.search || target.hash
        || process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
      throw new Error();
    }
  } catch {
    throw new RelayError('BARK');
  }
  try {
    const response = await fetchImpl(target.toString(), {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, device_key: key }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok || (await response.json()).code !== 200) throw new Error();
  } catch {
    throw new RelayError('BARK');
  }
}
