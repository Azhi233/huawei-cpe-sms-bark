import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { loadBarkKey } from '../src/bark.mjs';
import { loadConfig } from '../src/config.mjs';
import { createProfile, withProfile } from '../src/profile.mjs';

const root = realpathSync(tmpdir());
const runSh = fileURLToPath(new URL('../run.sh', import.meta.url));
const cliBin = fileURLToPath(new URL('../bin/cpe-sms.mjs', import.meta.url));

function makeStateDir(t) {
  const dir = mkdtempSync(join(root, 'cpe-sms-cli-'));
  chmodSync(dir, 0o700);
  t.after(() => {
    assert.equal(realpathSync(dir), dir);
    assert.equal(dirname(dir), root);
    assert.match(dir, /\/cpe-sms-cli-[a-z0-9_-]{6}$/i);
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

// Do not inherit router addresses, file credentials, push endpoints or the user's bus.
function isolatedEnv({ CPE_STATE_DIR: dir, ...overrides }) {
  assert.ok(dir);
  return {
    PATH: process.env.PATH,
    LANG: 'C.UTF-8',
    HOME: dir,
    TMPDIR: root,
    XDG_RUNTIME_DIR: dir,
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(dir, 'no-session-bus')}`,
    CPE_STATE_DIR: dir,
    CPE_ROUTER_ORIGIN: 'http://127.0.0.1:0',
    CPE_ALLOW_HTTP_ROUTER: '1',
    CPE_BARK_ENDPOINT: 'https://127.0.0.1:0/push',
    CPE_TRUST_CUSTOM_BARK: '1',
    CPE_PLAYWRIGHT_BIN: process.env.CPE_PLAYWRIGHT_BIN || '',
    CPE_CHROME_BIN: process.env.CPE_CHROME_BIN || '',
    ...overrides,
  };
}

function runCli(args, env) {
  return new Promise(resolve => {
    execFile('bash', [runSh, ...args], {
      encoding: 'utf8',
      env: isolatedEnv(env),
    }, (error, stdout, stderr) => {
      resolve({ status: error ? (error.code ?? 1) : 0, stdout, stderr });
    });
  });
}

test('run.sh 拒绝非法参数组合；空 status 文件正常返回 0', async t => {
  const stateDir = makeStateDir(t);
  const env = { CPE_STATE_DIR: stateDir };

  for (const args of [
    ['setup', '--private'],
    ['check', '--private'],
    ['start', '--private', '--allow-sensitive'],
    ['watch', '--forward-text', '--private'],
    ['service', '--forward-text', '--allow-sensitive'],
    ['stop', '--archive'],
    ['status', '--private'],
    ['logs', '--private'],
    ['bogus'],
  ]) {
    const res = await runCli(args, env);
    assert.equal(res.status, 2, `参数 ${args.join(' ')} 应返回 2`);
  }

  writeFileSync(join(stateDir, 'status'), '', { mode: 0o600 });
  const st = await runCli(['status'], env);
  assert.equal(st.status, 0);
  assert.match(st.stdout, /当前没有运行中的监听/);
});

test('setup 为不同用户独立保存配置和密钥，不读取通用密钥，不覆盖旧设置', async t => {
  const first = makeStateDir(t);
  const second = makeStateDir(t);
  const legacyDir = join(second, '.config/bark');
  mkdirSync(legacyDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(legacyDir, 'key'), 'other-application', { mode: 0o600 });
  const config = home => loadConfig({ env: withProfile({ HOME: home }), argv: ['test'] });
  const input = ['http://127.0.0.1:0', '测试页面', '', '', 'fixture-one'].join('\n');
  const output = execFileSync(process.execPath, [cliBin, 'setup'], {
    env: isolatedEnv({ CPE_STATE_DIR: first }), input, encoding: 'utf8',
  });
  assert.ok(!output.includes('fixture-one'));
  assert.throws(() => loadBarkKey(config(second).barkKeyFile), /KEY/);
  createProfile(second, { origin: 'https://127.0.0.1:1', title: '第二个设备', key: 'fixture-two' });
  const a = config(first);
  const b = config(second);
  assert.equal(a.expectedTitle, '测试页面');
  assert.equal(a.origin, 'http://127.0.0.1:0');
  assert.notEqual(a.stateDir, b.stateDir);
  assert.notEqual(a.barkKeyFile, b.barkKeyFile);
  assert.equal(loadBarkKey(b.barkKeyFile), 'fixture-two');
  assert.throws(() => createProfile(first, { key: 'fixture-replacement' }), /CONFIG_EXISTS/);
  assert.equal(loadBarkKey(a.barkKeyFile), 'fixture-one');
  const dir = dirname(a.barkKeyFile);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(a.barkKeyFile).mode & 0o777, 0o600);
  assert.ok(!existsSync(join(dir, 'router-password')));
  const settings = join(dir, 'cpe-sms.json');
  assert.ok(!readFileSync(settings, 'utf8').includes('fixture-one'));
  chmodSync(settings, 0o644);
  assert.throws(() => config(first), /PROFILE/);
});

test('自建 Bark 只信任明确确认的目标，配置不完整则停止', t => {
  const home = makeStateDir(t);
  const endpoint = 'https://notify.invalid/push';
  assert.throws(() => createProfile(home, { key: 'not valid' }), /KEY/);
  assert.throws(() => createProfile(home, { endpoint, key: 'fixture-key' }), /CUSTOM_BARK/);
  assert.ok(!existsSync(join(home, '.config/cpe-sms')));
  createProfile(home, { endpoint, trustCustom: '1', key: 'fixture-key' });
  const config = overrides => loadConfig({ env: withProfile({ HOME: home, ...overrides }) });
  assert.equal(config().barkEndpoint, endpoint);
  assert.throws(() => config({ CPE_BARK_ENDPOINT: 'https://other.invalid/push' }), /CUSTOM_BARK/);
  assert.throws(() => config({ CPE_TRUST_CUSTOM_BARK: '0' }), /CUSTOM_BARK/);
  const other = makeStateDir(t);
  const dir = join(other, '.config/cpe-sms');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, 'bark.key'), 'orphan-fixture', { mode: 0o600 });
  assert.throws(() => withProfile({ HOME: other }), /PROFILE/);
});

test('Bark 读取限制文件权限和链接；运行目录拒绝非常规锁文件', async t => {
  const dir = makeStateDir(t);
  const sample = join(dir, 'sample');
  writeFileSync(sample, 'fixture-only\n', { mode: 0o600 });
  for (const mode of [0o600, 0o400]) {
    chmodSync(sample, mode);
    assert.equal(loadBarkKey(sample), 'fixture-only');
  }
  for (const mode of [0o644, 0o700]) {
    chmodSync(sample, mode);
    assert.throws(() => loadBarkKey(sample), /KEY/);
  }
  chmodSync(sample, 0o600);
  symlinkSync(sample, join(dir, 'lock'));
  assert.throws(() => loadBarkKey(join(dir, 'lock')), /KEY/);
  assert.equal((await runCli(['status'], { CPE_STATE_DIR: dir })).status, 78);
  assert.equal(loadBarkKey(sample), 'fixture-only');
  linkSync(sample, join(dir, 'second-name'));
  assert.throws(() => loadBarkKey(sample), /KEY/);
});

test('未允许 HTTP 时在读取密码或联网之前退出', async t => {
  const dir = makeStateDir(t);
  const result = await runCli(['service'], {
    CPE_STATE_DIR: dir, CPE_NODE_BIN: process.execPath, CPE_ALLOW_HTTP_ROUTER: '',
    CPE_PASSWORD_FILE: join(dir, 'not-used'),
  });
  assert.equal(result.status, 78);
  assert.match(result.stderr, /未允许 HTTP 登录/);
  assert.doesNotMatch(result.stderr, /not-used/);
});

test('锁被非监听任务占用时 status/stop 不误报“请勿重复启动”', async t => {
  const stateDir = makeStateDir(t);
  const env = { CPE_STATE_DIR: stateDir };
  const holder = spawn('bash', ['-c', 'exec 8>"$1/lock"; flock -n 8 || exit 9; sleep 10', '_', stateDir], {
    env: isolatedEnv(env),
    stdio: 'ignore',
  });
  t.after(() => { holder.kill('SIGTERM'); });
  await delay(200);

  const st = await runCli(['status'], env);
  assert.equal(st.status, 0);
  assert.match(st.stdout, /检查或初始化任务/);
  assert.doesNotMatch(st.stdout + st.stderr, /请勿重复启动/);

  const sp = await runCli(['stop'], env);
  assert.equal(sp.status, 1);
  assert.doesNotMatch(sp.stdout + sp.stderr, /请勿重复启动/);
});

test('service 首次运行创建私有状态目录，拒绝缺失凭据和宽权限目录', async t => {
  const stateDir = join(makeStateDir(t), 'first run');
  const env = { CPE_STATE_DIR: stateDir, CPE_NODE_BIN: process.execPath };
  const first = await runCli(['service', '--private'], env);
  assert.equal(first.status, 78);
  assert.match(first.stderr, /LoadCredential/);
  assert.equal(statSync(stateDir).mode & 0o777, 0o700);
  const missing = await runCli(['service'], { ...env, CPE_PASSWORD_FILE: join(stateDir, 'missing') });
  assert.equal(missing.status, 78);
  assert.match(missing.stderr, /密码凭据文件/);
  chmodSync(stateDir, 0o755);
  const unsafe = await runCli(['service'], env);
  assert.equal(unsafe.status, 78);
  assert.match(unsafe.stderr, /700/);
});

test('bin/cpe-sms.mjs check 拒绝仅含换行符的 stdin 密码并返回 78', async t => {
  const stateDir = makeStateDir(t);
  const res = await new Promise(resolve => {
    const child = spawn(process.execPath, [cliBin, 'check'], {
      env: isolatedEnv({ CPE_STATE_DIR: stateDir }),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', code => resolve({ status: code, stdout, stderr }));
    child.stdin.end('\n');
  });
  assert.equal(res.status, 78);
  assert.match(res.stderr, /未通过匿名管道收到管理密码/);
});

test('CPE_PASSWORD_FILE 与 CREDENTIALS_DIRECTORY 安全校验及退出码 78', async t => {
  const stateDir = makeStateDir(t);
  const runNodeCheck = extraEnv => new Promise(resolve => {
    const env = isolatedEnv({ CPE_STATE_DIR: stateDir, ...extraEnv });
    const child = spawn(process.execPath, [cliBin, 'check'], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', code => resolve({ status: code, stderr }));
  });

  // 644 rejected with 78
  const badPerm = join(stateDir, 'pw-644');
  writeFileSync(badPerm, 'fixture-pw\n', { mode: 0o644 });
  chmodSync(badPerm, 0o644);
  const r644 = await runNodeCheck({ CPE_PASSWORD_FILE: badPerm });
  assert.equal(r644.status, 78);
  assert.match(r644.stderr, /密码凭据文件/);
  chmodSync(badPerm, 0o700);
  assert.equal((await runNodeCheck({ CPE_PASSWORD_FILE: badPerm })).status, 78);
  chmodSync(badPerm, 0o600);
  linkSync(badPerm, join(stateDir, 'pw-alias'));
  assert.equal((await runNodeCheck({ CPE_PASSWORD_FILE: badPerm })).status, 78);

  // Symlink rejected with 78
  const goodPw = join(stateDir, 'pw-600');
  writeFileSync(goodPw, 'fixture-pw\n', { mode: 0o600 });
  chmodSync(goodPw, 0o600);
  const linkPw = join(stateDir, 'pw-link');
  symlinkSync(goodPw, linkPw);
  const rLink = await runNodeCheck({ CPE_PASSWORD_FILE: linkPw });
  assert.equal(rLink.status, 78);
  assert.match(rLink.stderr, /密码凭据文件/);

  // Empty CREDENTIALS_DIRECTORY/router_password rejected with 78
  const credsDir = join(stateDir, 'creds');
  mkdirSync(credsDir, { mode: 0o700 });
  const credFile = join(credsDir, 'router_password');
  writeFileSync(credFile, '\n', { mode: 0o400 });
  chmodSync(credFile, 0o400);
  const rEmptyCred = await runNodeCheck({ CREDENTIALS_DIRECTORY: credsDir });
  assert.equal(rEmptyCred.status, 78);
  assert.match(rEmptyCred.stderr, /密码凭据文件/);

  if (process.env.CPE_PLAYWRIGHT_BIN && process.env.CPE_CHROME_BIN) {
    const server = createServer((_, res) => {
      res.writeHead(503, { 'Content-Type': 'text/plain' });
      res.end('unavailable');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const { port } = server.address();
    const routerOrigin = `http://127.0.0.1:${port}`;

    // Valid 600 CPE_PASSWORD_FILE passes credential check and proceeds to router probe
    const rOkFile = await runNodeCheck({ CPE_PASSWORD_FILE: goodPw, CPE_ROUTER_ORIGIN: routerOrigin });
    assert.equal(rOkFile.status, 1);
    assert.match(rOkFile.stderr, /路由器暂时不可达/);

    // Valid 400 CREDENTIALS_DIRECTORY/router_password passes credential check
    chmodSync(credFile, 0o600);
    writeFileSync(credFile, 'fixture-pw\n', { mode: 0o400 });
    chmodSync(credFile, 0o400);
    const rOkCred = await runNodeCheck({ CREDENTIALS_DIRECTORY: credsDir, CPE_ROUTER_ORIGIN: routerOrigin });
    assert.equal(rOkCred.status, 1);
    assert.match(rOkCred.stderr, /路由器暂时不可达/);
  }
});

test('真实 watch 进程持有锁时 status 报告运行中，stop 等待退出并释放锁',
  { skip: !process.env.CPE_PLAYWRIGHT_BIN || !process.env.CPE_CHROME_BIN }, async t => {
    const stateDir = makeStateDir(t);
    const keyFile = join(stateDir, 'bark.key');
    writeFileSync(keyFile, 'fixtureKey123456\n', { mode: 0o600 });

    const server = createServer((_, res) => {
      res.writeHead(503, { 'Content-Type': 'text/plain' });
      res.end('unavailable');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const { port } = server.address();

    const env = isolatedEnv({
      CPE_STATE_DIR: stateDir,
      CPE_BARK_KEY_FILE: keyFile,
      CPE_ROUTER_ORIGIN: `http://127.0.0.1:${port}`,
    });

    const child = spawn('bash', ['-c', 'exec 8>"$1/lock"; flock -n 8 || exit 9; exec node "$2" watch', '_', stateDir, cliBin], {
      env,
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    t.after(() => { child.kill('SIGKILL'); });
    await new Promise(resolve => child.stdin.end('fixture-password\n', resolve));

    let ready = false;
    for (let i = 0; i < 40; i++) {
      const st = await runCli(['status'], env);
      if (st.stdout.includes('监听进程运行中')) {
        ready = true;
        break;
      }
      await delay(100);
    }
    assert.equal(ready, true, 'watch 应成功启动并被 status 识别');

    const sp = await runCli(['stop'], env);
    assert.equal(sp.status, 0);
    assert.match(sp.stdout, /监听已停止/);

    // Lock must already be free the instant stop returns.
    execFileSync('bash', ['-c', 'exec 8>"$1/lock"; flock -n 8', '_', stateDir], { env });

    const after = await runCli(['status'], env);
    assert.equal(after.status, 0);
    assert.match(after.stdout, /当前没有运行中的监听/);
  });
