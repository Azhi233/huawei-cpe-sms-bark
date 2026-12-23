// Only fixed error codes and static Chinese messages may reach logs or status files.
export const ERROR_META = Object.freeze({
  HTTP_ROUTER: {
    message: '未允许 HTTP 登录。仅在确认可信且固定的局域网后，才可为本次运行设置 CPE_ALLOW_HTTP_ROUTER=1。',
    retryable: false,
  },
  CUSTOM_BARK: {
    message: 'Bark 端点与信任设置不匹配。自建端点须同时设置 CPE_BARK_ENDPOINT 和 CPE_TRUST_CUSTOM_BARK=1。',
    retryable: false,
  },
  TLS: {
    message: '必须启用 TLS 证书验证。',
    retryable: false,
  },
  PROFILE: {
    message: '本机配置缺失、格式错误或权限不安全。请检查 ~/.config/cpe-sms/，首次使用请运行 bash run.sh setup。',
    retryable: false,
  },
  CONFIG_EXISTS: {
    message: '本机已有配置或密钥，未覆盖。请在本机核对 ~/.config/cpe-sms/ 下的设置。',
    retryable: false,
  },
  KEY: {
    message: 'Bark 设备密钥缺失、格式错误或不安全（权限 600 或 400）。首次配置请运行 bash run.sh setup。',
    retryable: false,
  },
  CREDENTIAL: {
    message: '无法安全读取路由器密码凭据文件（需普通文件、属主为当前用户、权限 600 或 400）。',
    retryable: false,
  },
  STATE: {
    message: '无法安全读取或写入状态文件，请检查目录权限与磁盘空间。',
    retryable: false,
  },
  BROWSER: {
    message: '无法启动无头 Chrome，请检查 Playwright、Chrome 与浏览器沙箱。',
    retryable: false,
  },
  PAGE: {
    message: '未识别到受支持的登录页或短信组件。请在浏览器核对固件界面，不会自动点进会话。',
    retryable: false,
  },
  LOGIN: {
    message: '登录被路由器拒绝（密码错误或账户已锁定）。已停止，不会重复尝试密码。',
    retryable: false,
  },
  LOGIN_BUSY: {
    message: '路由器当前有其他管理会话在线或登录过于频繁，等待释放后重试。',
    retryable: true,
  },
  KEYBOARD: {
    message: '未通过匿名管道收到管理密码，请使用 bash run.sh 启动。',
    retryable: false,
  },
  ARGS: {
    message: '参数或配置无效。请核对路由器私网 IP、页面标题、Bark HTTPS 端点及 bash run.sh --help。',
    retryable: false,
  },
  FORMAT: {
    message: '短信字段与预期不符，已停止以防误转发。',
    retryable: false,
  },
  CHANGED: {
    message: '分页期间短信列表有变化或不完整，未更新进度。',
    retryable: true,
  },
  READ: {
    message: '本次未能完整读取短信列表。',
    retryable: true,
  },
  BARK: {
    message: 'Bark 未确认接收，未将该条记为成功。',
    retryable: true,
  },
  EXPIRED: {
    message: '管理页会话已过期。',
    retryable: true,
  },
  OFFLINE: {
    message: '路由器暂时不可达或页面请求超时。',
    retryable: true,
  },
  OTHER: {
    message: '运行环境异常，已停止。',
    retryable: false,
  },
});

export const ERROR_MESSAGES = Object.freeze(
  Object.fromEntries(Object.entries(ERROR_META).map(([code, meta]) => [code, meta.message])),
);

export class RelayError extends Error {
  constructor(code) {
    super(Object.hasOwn(ERROR_META, code) ? code : 'OTHER');
    this.name = 'RelayError';
    this.code = this.message;
  }
}

export const FATAL_EXIT_CODE = 78;

const NON_RETRYABLE_FATAL_CODES = new Set([
  'PROFILE',
  'CONFIG_EXISTS',
  'HTTP_ROUTER',
  'CUSTOM_BARK',
  'TLS',
  'KEY',
  'CREDENTIAL',
  'KEYBOARD',
  'ARGS',
  'STATE',
  'BROWSER',
  'PAGE',
  'LOGIN',
  'FORMAT',
]);

export function classifyError(err) {
  return err instanceof RelayError && Object.hasOwn(ERROR_META, err.message) ? err.message : 'OTHER';
}

export function exitCodeForError(code) {
  return NON_RETRYABLE_FATAL_CODES.has(code) ? FATAL_EXIT_CODE : 1;
}
