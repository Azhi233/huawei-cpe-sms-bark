import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, parseCliArgs } from '../src/config.mjs';
import { formatNotification, isSensitiveSms } from '../src/filter.mjs';

test('普通短信（含年份、日期、客服号、流量、取件、账单、航班）不被误隐藏', () => {
  const normalSamples = [
    '【中国移动】截至2026年12月22日，您本月已使用流量12.5GB，剩余1024MB，详询10086。',
    '您的快递已到达菜鸟驿站，请今天18:00前凭12-3456取件。',
    '2026年元旦放假通知：1月1日放假1天。',
    '本月话费账单已出，合计39.00元，详询10010。',
    '航班CA1234预计14:20起飞，请提前到达登机口。',
    '您的订单2026-12-22已发货，客服电话10000。',
  ];
  for (const text of normalSamples) {
    assert.equal(isSensitiveSms(text), false, `不应误判为敏感短信: ${text}`);
    const payload = formatNotification({ phone: '1008600', text });
    assert.equal(payload.body, text);
    assert.equal(payload.title, '路由器收到新短信 · 尾号 8600');
    assert.equal(payload.isArchive, '0');
  }
});

test('模拟验证码、敏感关键词、上下文短码和独立数字短码仍被隐藏', () => {
  const sensitiveSamples = [
    '验证码是 ABC',
    '【某银行】您的动态密码为 829104，请勿告知他人。',
    'Your OTP is TEST',
    '１\u200B２３ ４５６',
    '安全码:测试',
    '456712',
    '12-3456',
    'Code: 482910',
    'PIN-9988',
    'Your one-time code is ready, click the reset link.',
  ];
  for (const text of sensitiveSamples) {
    assert.equal(isSensitiveSms(text), true, `应识别为敏感短信: ${text}`);
    const redacted = formatNotification({ phone: '000001111', text });
    assert.match(redacted.body, /已隐藏/);
    assert.equal(redacted.title, '路由器收到新短信');
    assert.ok(!JSON.stringify(redacted).includes(text));
    assert.ok(!redacted.title.includes('1111'));
  }
});

test('privacyMode 与 barkArchive 行为、超长截断及空文本兜底', () => {
  const phone = '000001111';
  const sensitiveText = '您的验证码是 123456';
  const privatePayload = formatNotification({ phone, text: '包裹已送达' }, { privacyMode: 'private' });
  assert.equal(privatePayload.body, '请在路由器管理页查看。');
  assert.equal(privatePayload.title, '路由器收到新短信');

  const fullPayload = formatNotification({ phone, text: sensitiveText }, { privacyMode: 'full', barkArchive: true });
  assert.equal(fullPayload.body, sensitiveText);
  assert.equal(fullPayload.title, '路由器收到新短信 · 尾号 1111');
  assert.equal(fullPayload.isArchive, '1');

  const longText = '字'.repeat(700);
  const truncated = formatNotification({ phone, text: longText }, { privacyMode: 'redact' });
  assert.match(truncated.body, /…（请到管理页看完整短信）$/);
  assert.equal(Array.from(truncated.body.split('…')[0]).length, 650);

  assert.equal(formatNotification({ phone: '10086', text: '   ' }, { privacyMode: 'redact' }).body, '（无文字内容）');
});

test('默认转发普通短信和尾号；仅提醒可选，未知模式保守处理', () => {
  const sample = { phone: '000001111', text: '示例内容' };
  const safe = formatNotification({}, { privacyMode: 'private' });
  const normal = formatNotification(sample);
  assert.equal(normal.body, sample.text);
  assert.equal(normal.title, '路由器收到新短信 · 尾号 1111');
  assert.equal(normal.isArchive, '0');
  assert.deepEqual(formatNotification(sample, parseCliArgs(['watch', '--private'])), safe);
  assert.deepEqual(formatNotification(sample, { privacyMode: 'unknown' }), safe);
  assert.deepEqual(formatNotification(sample, parseCliArgs(['watch'])), normal);
  assert.deepEqual(formatNotification(sample, parseCliArgs(['watch', '--forward-text'])), normal);
  assert.throws(() => parseCliArgs(['watch', '--private', '--forward-text']), /ARGS/);
  assert.throws(() => parseCliArgs(['watch', '--forward-text', '--allow-sensitive']), /ARGS/);
});

test('限制路由目标和明文登录；自建 Bark 必须明确受信且使用 HTTPS', () => {
  const watch = env => loadConfig({ argv: ['watch'], env });
  assert.throws(() => watch({}), /HTTP_ROUTER/);
  assert.throws(() => loadConfig({ argv: ['check'], env: {} }), /HTTP_ROUTER/);
  assert.equal(watch({ CPE_ALLOW_HTTP_ROUTER: '1' }).privacyMode, 'redact');
  const trusted = { CPE_ROUTER_ORIGIN: 'https://192.168.8.1' };
  assert.equal(watch(trusted).origin, trusted.CPE_ROUTER_ORIGIN);
  for (const origin of ['http://router.invalid', 'https://192.0.2.1', 'https://192.168.8.1/path', 'https://192.168.8.1/?x']) {
    assert.throws(() => watch({ CPE_ROUTER_ORIGIN: origin, CPE_ALLOW_HTTP_ROUTER: '1' }), /ARGS/);
  }
  const custom = { ...trusted, CPE_BARK_ENDPOINT: 'https://notify.invalid/push' };
  assert.throws(() => watch(custom), /CUSTOM_BARK/);
  assert.throws(() => watch({ ...trusted, CPE_TRUST_CUSTOM_BARK: '1' }), /CUSTOM_BARK/);
  assert.equal(watch({ ...custom, CPE_TRUST_CUSTOM_BARK: '1' }).barkEndpoint, custom.CPE_BARK_ENDPOINT);
  assert.throws(() => watch({ ...trusted, NODE_TLS_REJECT_UNAUTHORIZED: '0' }), /TLS/);
  for (const endpoint of ['http://notify.invalid/push', 'https://notify.invalid/push?x', 'https://notify.invalid/push#x']) {
    assert.throws(() => watch({ ...trusted, CPE_BARK_ENDPOINT: endpoint, CPE_TRUST_CUSTOM_BARK: '1' }), /ARGS/);
  }
});

test('parseCliArgs 与 loadConfig 严格校验参数与环境变量', () => {
  assert.deepEqual(parseCliArgs(['watch', '--private', '--archive']), {
    mode: 'watch',
    privacyMode: 'private',
    barkArchive: true,
  });
  assert.deepEqual(parseCliArgs(['watch', '--allow-sensitive']), {
    mode: 'watch',
    privacyMode: 'full',
    barkArchive: false,
  });
  assert.deepEqual(parseCliArgs(['test', '--archive']), {
    mode: 'test',
    privacyMode: 'redact',
    barkArchive: true,
  });
  for (const bad of [
    [],
    ['unknown'],
    ['check', '--private'],
    ['check', '--archive'],
    ['test', '--private'],
    ['watch', '--private', '--allow-sensitive'],
    ['watch', ''],
  ]) {
    assert.throws(() => parseCliArgs(bad), /ARGS/);
  }

  const cfg = loadConfig({ env: { CPE_ROUTER_ORIGIN: 'http://192.168.8.1/' }, argv: ['doctor'] });
  assert.equal(cfg.origin, 'http://192.168.8.1');
  assert.throws(() => loadConfig({ env: { CPE_ROUTER_ORIGIN: 'ftp://192.168.8.1' } }), /ARGS/);
  assert.throws(() => loadConfig({ env: { CPE_BARK_ENDPOINT: 'http://api.day.app/push' } }), /ARGS/);
  assert.throws(() => loadConfig({ env: { CPE_POLL_INTERVAL_SEC: '1' } }), /ARGS/);
  assert.throws(() => loadConfig({ env: { CPE_MAX_SEEN_ENTRIES: 'abc' } }), /ARGS/);
});
