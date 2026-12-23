#!/usr/bin/env node
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadBarkKey } from '../src/bark.mjs';
import { loadConfig } from '../src/config.mjs';
import { runCheck, runDoctor, runTest, runWatch } from '../src/daemon.mjs';
import { classifyError, ERROR_MESSAGES, exitCodeForError, RelayError } from '../src/errors.mjs';
import { createProfile, withProfile } from '../src/profile.mjs';

const MAX_PASSWORD_BYTES = 1024;

const ctl = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => ctl.abort());
}

function readSecretFile(filePath, { allowRootOwner = false } = {}) {
  let fd;
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    const ownerOk = st.uid === process.getuid() || (allowRootOwner && st.uid === 0);
    if (!st.isFile() || !ownerOk || st.nlink !== 1 || ![0o400, 0o600].includes(st.mode & 0o7777)
        || st.size > MAX_PASSWORD_BYTES) {
      throw new Error();
    }
    const password = readFileSync(fd, 'utf8').replace(/\r?\n$/, '');
    if (!password || /[\r\n\0]/.test(password)) throw new Error();
    return password;
  } catch {
    throw new RelayError('CREDENTIAL');
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

function readPassword(env = process.env) {
  if (typeof env.CREDENTIALS_DIRECTORY === 'string' && env.CREDENTIALS_DIRECTORY.length > 0) {
    return readSecretFile(join(env.CREDENTIALS_DIRECTORY, 'router_password'), { allowRootOwner: true });
  }
  if (typeof env.CPE_PASSWORD_FILE === 'string' && env.CPE_PASSWORD_FILE.length > 0) {
    return readSecretFile(env.CPE_PASSWORD_FILE, { allowRootOwner: false });
  }
  if (process.stdin.isTTY) throw new RelayError('KEYBOARD');
  const password = readFileSync(0, 'utf8').replace(/\r?\n$/, '');
  if (!password || /[\r\n\0]/.test(password) || Buffer.byteLength(password) > MAX_PASSWORD_BYTES) {
    throw new RelayError('KEYBOARD');
  }
  return password;
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv[0] === 'setup' && argv.length === 1) {
    if (process.stdin.isTTY) throw new RelayError('ARGS');
    const fields = readFileSync(0, 'utf8').split('\n');
    if (fields.length !== 5) throw new RelayError('ARGS');
    const [origin, title, endpoint, trustCustom, key] = fields;
    createProfile(process.env.HOME, { origin, title, endpoint, trustCustom, key });
    console.log('本机配置已创建。请依次运行 bash run.sh doctor、bash run.sh test 和 bash run.sh check。');
    return;
  }
  const env = withProfile(process.env);
  if (argv[0] === 'preflight' && argv.length === 2 && ['watch', 'check'].includes(argv[1])) {
    const config = loadConfig({ env });
    if (argv[1] === 'watch') loadBarkKey(config.barkKeyFile);
    // Only a validated IP origin goes to the interactive launcher's confirmation prompt.
    console.log(config.origin);
    return;
  }
  const config = loadConfig({ env, argv });
  if (config.mode === 'test') {
    await runTest(config);
    return;
  }
  if (config.mode === 'doctor') {
    const result = await runDoctor(config);
    if (!result.ok) process.exitCode = 1;
    return;
  }
  const password = readPassword(process.env);
  if (config.mode === 'check') {
    await runCheck(config, { password });
    return;
  }
  await runWatch(config, { password, signal: ctl.signal });
}

try {
  await main();
} catch (err) {
  if (!ctl.signal.aborted) {
    const code = classifyError(err);
    const ts = new Date().toLocaleString('zh-CN', { hour12: false });
    console.error(`[${ts}] 操作失败：${ERROR_MESSAGES[code]}`);
    process.exitCode = exitCodeForError(code);
  }
}
