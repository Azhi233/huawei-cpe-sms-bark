import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { RelayError } from './errors.mjs';

const HEX64 = /^[a-f0-9]{64}$/;
const MAX_STATE_BYTES = 16 * 1024 * 1024;

export const digest = (...values) => createHash('sha256').update(JSON.stringify(values)).digest('hex');

export function ensureSecureDir(dir) {
  try {
    let exists = false;
    try {
      const existing = lstatSync(dir);
      if (existing.isSymbolicLink() || !existing.isDirectory()) throw new Error();
      exists = true;
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    if (!exists) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory() || st.uid !== process.getuid() || (st.mode & 0o7777) !== 0o700) {
      throw new Error();
    }
  } catch {
    throw new RelayError('STATE');
  }
}

export function atomicWriteFile(file, content) {
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, content, { flag: 'wx', mode: 0o600, flush: true });
    renameSync(tmp, file);
  } catch {
    try { unlinkSync(tmp); } catch {}
    throw new RelayError('STATE');
  }
}

export function loadState(file) {
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid()
        || ![0o400, 0o600].includes(st.mode & 0o7777) || st.size > MAX_STATE_BYTES) {
      throw new Error();
    }
    const saved = JSON.parse(readFileSync(fd, 'utf8'));
    if (
      saved == null
      || saved.version !== 1
      || !Array.isArray(saved.seen)
      || !saved.seen.every(x => typeof x === 'string' && HEX64.test(x))
      || !saved.heads
      || Array.isArray(saved.heads)
      || typeof saved.heads !== 'object'
      || !Object.entries(saved.heads).every(([k, v]) => HEX64.test(k) && typeof v === 'string' && HEX64.test(v))
    ) {
      throw new Error();
    }
    return { seen: new Set(saved.seen), heads: saved.heads };
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw new RelayError('STATE');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function pruneSeen(seen, maxSeen, activeIds) {
  const ordered = [...seen];
  if (!(activeIds instanceof Set) || seen.size <= maxSeen) return ordered;
  let activeCount = 0;
  for (const id of activeIds) {
    if (seen.has(id)) activeCount++;
  }
  const limit = Math.max(maxSeen, activeIds.size);
  let extraBudget = Math.max(0, limit - activeCount);
  const keep = new Set();
  for (let i = ordered.length - 1; i >= 0; i--) {
    const id = ordered[i];
    if (activeIds.has(id)) {
      keep.add(id);
    } else if (extraBudget > 0) {
      keep.add(id);
      extraBudget--;
    }
  }
  return ordered.filter(id => keep.has(id));
}

export function saveState(file, seen, heads, { maxSeen = 5000, activeIds = null } = {}) {
  const trimmed = pruneSeen(seen, maxSeen, activeIds);
  atomicWriteFile(file, JSON.stringify({ version: 1, seen: trimmed, heads }));
  return trimmed.length;
}

export function writeStatusFiles(dir, { line, health }) {
  const safeLine = String(line ?? '').replace(/[\r\n]+/g, ' ').trim();
  atomicWriteFile(join(dir, 'status'), `${safeLine}\n`);
  if (health !== undefined) {
    atomicWriteFile(join(dir, 'health.json'), `${JSON.stringify(health, null, 2)}\n`);
  }
}

export function writePidFile(dir, pid) {
  atomicWriteFile(join(dir, 'pid'), `${pid}\n`);
}

export function removePidFile(dir, pid) {
  const file = join(dir, 'pid');
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid() || st.size > 64) return;
    const current = readFileSync(fd, 'utf8').trim();
    closeSync(fd);
    fd = undefined;
    if (current === String(pid)) unlinkSync(file);
  } catch {
    // Best-effort cleanup only.
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}
