import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pushBark } from '../src/bark.mjs';
import { RelayError } from '../src/errors.mjs';
import { atomicWriteFile, digest, loadState, saveState } from '../src/state.mjs';
import { identity, syncOnce } from '../src/sync.mjs';

const root = realpathSync(tmpdir());
function tempDir(t) {
  const dir = mkdtempSync(join(root, 'cpe-sms-sync-'));
  chmodSync(dir, 0o700);
  t.after(() => {
    assert.equal(realpathSync(dir), dir);
    assert.equal(dirname(dir), root);
    assert.match(dir, /\/cpe-sms-sync-[a-z0-9_-]{6}$/i);
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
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

const box = rows => ({ contacts: async () => rows.slice(0, 1), thread: async () => rows });
const forbid = () => assert.fail('unexpected delivery');

test('只读检查不推送不建基线；首轮建立基线且状态文件不含明文、权限为 600', async t => {
  const dir = tempDir(t);
  const file = join(dir, 'inbox.json');
  const reader = box([sms(3), sms(2), sms(1)]);
  assert.equal((await syncOnce(reader, file, forbid, { check: true })).scanned, 3);
  assert.equal(loadState(file), null);
  assert.equal((await syncOnce(reader, file, forbid)).baseline, true);
  assert.equal(loadState(file).seen.size, 3);
  assert.doesNotMatch(readFileSync(file, 'utf8'), /模拟正文|000001111|2026-12/);
  await syncOnce({ contacts: reader.contacts, thread: forbid }, file, forbid);
});

test('同秒多条短信按 index 升序推送；过滤草稿/已发送/状态报告；已读变化不重发', async t => {
  const dir = tempDir(t);
  const file = join(dir, 'inbox.json');
  await syncOnce(box([sms(1)]), file, forbid);
  const burst = [
    sms(7, { curbox: '1' }),
    sms(6, { smstat: '2' }),
    sms(5, { smstat: '4' }),
    sms(4, { smstype: '7' }),
    sms(3, { date: '2026-12-01 10:00:05', content: '同秒第二条' }),
    sms(2, { date: '2026-12-01 10:00:05', content: '同秒第一条' }),
    sms(1),
  ];
  const out = [];
  await syncOnce(box(burst), file, async x => out.push(x.text));
  assert.deepEqual(out, ['同秒第一条', '同秒第二条']);

  burst[4].smstat = '1';
  await syncOnce(box(burst), file, forbid, { full: true });
  const reused = { ...burst[4], date: '2026-12-02 12:00:01', content: '复用索引的新短信' };
  assert.equal((await syncOnce(box([reused]), file, async () => {})).delivered, 1);
});

test('断网恢复仅重试未确认条；空收件箱可建立基线', async t => {
  const dir = tempDir(t);
  const file = join(dir, 'inbox.json');
  await syncOnce(box([]), file, forbid);
  const reader = box([sms(2), sms(1)]);
  const calls = [];
  await assert.rejects(syncOnce(reader, file, async msg => {
    calls.push(msg.text);
    if (calls.length === 2) throw new RelayError('BARK');
  }), /BARK/);
  await syncOnce(reader, file, async msg => calls.push(msg.text));
  assert.deepEqual(calls, ['模拟正文 1', '模拟正文 2', '模拟正文 2']);
});

test('损坏状态、符号链接、宽权限、非法字段与 atomicWriteFile 失败清理临时文件', async t => {
  const dir = tempDir(t);
  const file = join(dir, 'inbox.json');
  await assert.rejects(syncOnce(box([sms(1, { curbox: null })]), file, forbid), /FORMAT/);
  assert.equal(loadState(file), null);
  await assert.rejects(syncOnce({ contacts: async () => [sms(1)], thread: async () => [] }, file, forbid), /CHANGED/);
  assert.equal(loadState(file), null);

  writeFileSync(file, '{', { mode: 0o600 });
  await assert.rejects(syncOnce(box([]), file, forbid), /STATE/);
  assert.equal(readFileSync(file, 'utf8'), '{');

  chmodSync(file, 0o644);
  assert.throws(() => loadState(file), /STATE/);

  const link = join(dir, 'link.json');
  symlinkSync(file, link);
  assert.throws(() => loadState(link), /STATE/);

  const blocked = join(dir, 'dir-target');
  mkdirSync(blocked, { mode: 0o700 });
  assert.throws(() => atomicWriteFile(blocked, 'data'), /STATE/);
  assert.deepEqual(readdirSync(dir).filter(name => name.endsWith('.tmp')), []);
});

test('full 扫描超过 maxSeen 时安全裁剪旧记录并保留当前仍在路由器中的摘要', async t => {
  const dir = tempDir(t);
  const file = join(dir, 'inbox.json');
  const active = [sms(1, { content: '仍在设备中' }), sms(2, { content: '仍在设备中2' })];
  const activeIds = new Set(active.map(row => identity(row.phone, row)));
  const seen = new Set(activeIds);
  for (let i = 0; i < 600; i++) seen.add(digest('old', i));
  saveState(file, seen, { [digest(active[0].phone)]: identity(active[0].phone, active[0]) });

  await syncOnce(box(active), file, forbid, { full: true, maxSeen: 500 });
  const loaded = loadState(file);
  assert.equal(loaded.seen.size, 500);
  for (const id of activeIds) {
    assert.ok(loaded.seen.has(id), '当前活跃收件摘要绝不能被裁剪');
  }
});

test('pushBark 仅向 HTTPS 端点发送 JSON；业务失败也抛 BARK 且屏蔽原始错误', async () => {
  let calls = 0;
  const transport = async (url, init) => {
    assert.equal(url, 'https://api.day.app/push');
    assert.equal(init.redirect, 'error');
    assert.equal(init.method, 'POST');
    assert.equal(JSON.parse(init.body).body, '模拟');
    return { ok: true, json: async () => ({ code: ++calls === 1 ? 500 : 200 }) };
  };
  await assert.rejects(pushBark('fixture', { body: '模拟' }, { fetchImpl: transport }), /BARK/);
  await pushBark('fixture', { body: '模拟' }, { fetchImpl: transport });
  await assert.rejects(
    pushBark('fixture', {}, { fetchImpl: async () => { throw new Error('raw detail'); } }),
    err => err instanceof RelayError && err.message === 'BARK',
  );
  await assert.rejects(
    pushBark('fixture', {}, { endpoint: 'http://api.day.app/push', fetchImpl: transport }),
    /BARK/,
  );
});
