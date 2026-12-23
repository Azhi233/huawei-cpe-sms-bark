# Huawei 5G CPE SMS → iPhone Bark

在你自己的 Linux 电脑上读取华为 **5G CPE 5s（H153-381）** 的新收件，通过 [Bark](https://github.com/Finb/Bark) 推送到你的 iPhone。**默认显示普通短信正文和发件号码末四位**，疑似验证码、密码等仅提醒。

> **通知示例（模拟）**：路由器收到新短信 · 尾号 1111
>
> 你的包裹已送达，请及时取件。

**仓库只提供程序和示例，不提供接收账号。** 你自己配置路由器、管理密码和 Bark 设备密钥。程序不会把运行数据回传给项目作者或 GitHub；设备密钥和通知内容会发送到你选择的 Bark 服务。反馈问题时不要附上真实短信、号码、密钥、密码或配置文件。

[首次配置](#首次配置) · [选择转发内容](#选择转发内容) · [常用命令](#常用运维命令) · [自启部署](#自启部署)

## 核心特性

- **轻量化按需轮询**：轻量模式空闲时每 15 秒请求一次免登录状态接口 `GET /api/monitoring/check-notifications`，监测 `UnreadMessage` 与 `SmsStorageFull`，不保留 Chrome 进程或管理会话。
- **按需临时拉起浏览器**：首轮校验、未读数增加、未读数下降后的延迟核对、异常恢复或周期全量对账（默认 30 分钟）时启动隔离的无头 Chrome，同步后尝试登出并关闭浏览器。若固件不支持免登录状态接口，`auto` 模式会回退到常驻浏览器模式。
- **请求限制**：Playwright 对拦截到的 HTTP(S) 请求限定同源，不跟随 HTTP 跳转，并拦截 WebSocket、禁止 Service Worker 和下载。`/api/sms/` 下按只读接口名单放行；其余路径允许 GET/HEAD，POST 仅允许登录、心跳和登出。此策略不是系统防火墙。固件依赖重定向或不同接口时，需单独核对兼容性。
- **本地隐私保护**：状态文件 `inbox.json` 仅存版本号、SHA-256 去重摘要与会话头摘要；程序状态和常规运行日志不记录密码、号码或短信正文。摘要并非加密备份，仍需保护状态目录。
- **转发方式**：默认过滤后转发正文（`--forward-text`）；可选仅提醒（`--private`）或连验证码一起转发（`--allow-sensitive`）。可用 `--archive` 请求保留 Bark 历史记录。
- **防锁账号退出码保护**：Node 入口遇到密码错误/账户锁定（`108006`/`108007`）、凭据权限异常、参数/格式/页面识别失败时返回 **`78`**（`EX_CONFIG`）；配合 `systemd` 的 `RestartPreventExitStatus=78` 避免重复尝试。`run.sh` 自身遇到非法参数则返回 `2`。
- **完整异常恢复与去重**：首次启动仅建立基线不刷屏推送历史短信；同秒多条短信按 `date` + `index` 升序推送；断网、会话过期、他端已登录（`108005` 等）自动退避恢复。

## 工作原理

```text
华为 5G CPE 5s 收到新短信
          ↓
每 15 秒轻量探测 GET /api/monitoring/check-notifications（免登录、无 Chrome）
          ↓（启动首轮 / 未读数变化后核对 / 异常恢复 / 全量对账周期）
临时启动隔离无头 Chrome（请求白名单仅允许只读短信接口）
          ↓
同步新短信、SHA-256 去重、敏感信息过滤 → 通过 Bark HTTPS 推送到 iPhone
          ↓
尝试登出并关闭 Chrome（轻量模式）
```

## 环境要求

- **操作系统**：普通用户下的 Linux，Bash ≥ 4.4、GNU coreutils、`flock`、可读的 `/proc`；自启另需 `systemd --user`。
- **Node.js**：`>= 22.0.0`
- **Playwright**：使用可信安装，需支持 `browserContext.routeWebSocket`（≥ 1.48）。请固定已审核的版本，审查锁文件和来源。使用全局或项目本地安装均可。
- **浏览器**：可在当前普通用户下启用沙箱的 Google Chrome 或 Chromium。`doctor` 只解析工具入口并检查基本文件属性，不执行 Playwright 模块，也不证明依赖完整可信。`check` 才实际启动浏览器并登录。

## 首次配置

### 1. 准备设备

在 iPhone 上安装 Bark 并允许通知，找到当前设备的 **Device Key**。在可信局域网内，用浏览器打开自己的 CPE 管理页，记下地址和浏览器标签页标题。全程不需要把资料发给项目作者。

已解压源码包的用户直接进入项目根目录。使用 Git 时运行：

```bash
git clone https://github.com/Azhi233/huawei-cpe-sms-bark.git
cd huawei-cpe-sms-bark
```

若尚未安装兼容的 Playwright，请核对 npm 来源和版本后在项目目录安装（以下为示例版本，另需本机已有 Chrome 或 Chromium）：

```bash
npm install --ignore-scripts --no-save playwright@1.65.2
```

### 2. 运行本机配置向导

```bash
bash run.sh setup
```

| 提示 | 怎么填 |
|---|---|
| 路由器管理地址 | 默认 `http://192.168.8.1`。按自己的设备填写，保留协议和端口，不带路径、账号或密码。优先使用证书有效的 HTTPS。 |
| 管理页标题 | 浏览器标签页显示的准确标题，默认 `5G CPE 5s`。 |
| Bark 推送端点 | 使用官方服务直接回车。自建服务填写自己的 HTTPS 推送地址（如 `https://notify.example.org/push`），确认信任后再继续。这里不填设备密钥。 |
| Bark 设备密钥 | **只在最后的隐藏提示中输入自己 iPhone 的 Device Key**，不要粘贴整条请求 URL。 |

向导不联网，不索取路由器密码，不覆盖已有文件。常见配置下，前三项核对无误即可回车，只需输入自己的设备密钥。

### 3. 先验证接收设备，再启动

逐条运行，成功后再继续。**如果测试通知没到自己的 iPhone，不要启动监听。** `check` 和 `start` 分别要求隐藏输入管理密码，手动模式不会把它写入配置。若设备只支持 HTTP，程序会先显示目标地址；只有确认是自己的可信局域网时才输入 `y`。回车取消，确认不会永久保存。

```bash
bash run.sh doctor   # 检查运行环境和路由器可达性，不登录、不发通知
bash run.sh test     # 真实发送一条模拟通知至自己的 Bark，不读取短信
bash run.sh check    # 登录并只读检查收件箱，不推送、不建立基线
bash run.sh start    # 默认转发普通新短信正文和尾号
bash run.sh status   # 确认显示“监听正常”
```

首次启动只记录已有收件的去重摘要，不推送历史短信。等显示“监听正常”后，再给 CPE 的 SIM 卡发一条普通测试短信，确认自己的手机上能看到正文。需要接收验证码时，参见[选择转发内容](#选择转发内容)。

### 4. 本机资料放在哪里

| 当前 Linux 用户自己的文件 | 用途 |
|---|---|
| `~/.config/cpe-sms/cpe-sms.json` | 地址、标题、Bark 端点和自建服务确认状态，不含密码或设备密钥。 |
| `~/.config/cpe-sms/bark.key` | 当前设备密钥，不自动借用其他应用的 `~/.config/bark/key`。 |
| `~/.local/state/cpe-sms/` | 去重摘要、运行状态、健康统计和实例锁，不保存短信原文。 |
| `~/.config/cpe-sms/router-password` | 仅在主动部署无人值守服务时手动创建，向导不会生成。 |

这些位置默认都在仓库外。配置目录权限为 `700`，配置、密钥和密码文件需为当前账号的独立普通文件，权限 `600` 或 `400`。不要将它们复制到仓库。不同 Linux 账号各自配置；**同一账号的多个克隆共享这些默认路径**。换设备、SIM 或接收人时先停止监听，核对新设备与密钥，给新设备指定独立的 `CPE_STATE_DIR`，避免把未见过的旧收件发给新接收人。

**已有配置**：在本机用可信编辑器更新对应文件，保持权限不变，重新执行第 3 步。旧版使用通用 Bark 密钥的用户可运行向导单独配置，或用 `CPE_BARK_KEY_FILE` 显式指定已有文件。显式环境变量优先于本机设置，请核对是否遗留了其他设备的覆盖项。

## 常用运维命令

```bash
bash run.sh start                       # 后台启动（默认转发普通正文和尾号，请求不归档）
bash run.sh watch                       # 前台运行，Ctrl+C 停止并释放路由器会话
bash run.sh status                      # 查看运行状态与最近检查记录
bash run.sh logs                        # 查看运行状态、health.json 与 systemd 用户服务日志
bash run.sh restart                     # 停止现有监听并重启（systemd 托管时自动联动）
bash run.sh stop                        # 发送 SIGTERM 并等待进程释放锁

bash run.sh start --private             # 仅提醒模式（隐藏号码尾号与全部正文）
bash run.sh start --forward-text        # 转发普通正文和尾号，尝试过滤敏感信息
bash run.sh start --allow-sensitive     # 完整转发模式（连同验证码正文一起推送）
bash run.sh start --archive             # 在 Bark App 通知历史中保留记录（isArchive=1）
```

> `--private`、`--forward-text` 与 `--allow-sensitive` 互斥且仅用于 `start|watch|service|restart`；`--archive` 可与任意隐私模式叠加，另支持 `test`。手动 `restart` 不保留之前的参数，省略参数恢复为默认过滤转发。已运行的 systemd 实例使用单元参数，无参 `restart` 才能联动。

## 选择转发内容

手动监听已在运行时，用 `bash run.sh restart --allow-sensitive` 改为连验证码一起转发，用 `bash run.sh restart` 切回默认模式。号码末尾至少有 5 位连续数字时显示最后 4 位；短号码或非数字名称可能没有尾号。

| 模式 | 命令参数 | 普通短信 | 疑似验证码/口令/纯数字短码 |
|---|---|---|---|
| 智能过滤（默认） | 无或 `--forward-text` | 推送尾号 + 正文（≤650 字） | 隐藏尾号与正文，仅发提醒 |
| 仅提醒 | `--private` | 仅发「请在路由器管理页查看。」 | 仅发「请在路由器管理页查看。」 |
| 完整转发 | `--allow-sensitive` | 推送尾号 + 正文（≤650 字） | 推送尾号 + 正文（≤650 字） |

- **Bark 历史记录（`isArchive`）**：默认发送 `isArchive: "0"` 请求不归档；需要回看历史时请添加 `--archive`（`isArchive: "1"`）。这不是服务端或手机不留存内容的保证。
- **智能过滤边界**：匹配敏感关键词（验证码、动态码、口令、密码、OTP、2FA 等）、带上下文的 `code/pin + 4–8 位数字` 和整条仅含 4–8 位数字的短码（可含空格或连字符）。含日期或客服号的普通语句通常正常转发，但只有 `12-22` 或 `10086` 的短信也会被隐藏。可能误判或漏判，敏感环境请使用 `--private` 并关闭 iPhone 锁屏预览。

## 自启部署

默认手动运行（`bash run.sh start`）不会在磁盘保存路由器管理密码。若你需要开机自启与异常自动拉起，并已评估明文凭据文件风险，可按以下步骤部署：

1. **创建受限密码文件**（仅含路由器管理密码，权限 `600`）：

```bash
(
  set +x; set -euC; umask 077; unset secret
  d="$HOME/.config/cpe-sms"
  [[ ! -L "$d" ]] && mkdir -p -- "$d" && [[ -O "$d" ]] || exit 1
  chmod 700 -- "$d"
  [[ ! -e "$d/router-password" && ! -L "$d/router-password" ]] || { echo '密码文件已存在，请自行核对。'; exit 1; }
  IFS= read -r -s -p '路由器管理密码：' secret </dev/tty; printf '\n'
  [[ -n "$secret" ]] || exit 1
  printf '%s\n' "$secret" > "$d/router-password"
)
```

2. **复制并修改服务模板**：

```bash
(
  set -euC; umask 077
  target="$HOME/.config/systemd/user/cpe-sms.service"
  mkdir -p -- "${target%/*}"
  [[ ! -e "$target" && ! -L "$target" ]] || { echo '服务文件已存在，请手动合并。'; exit 1; }
  cat deploy/cpe-sms.service.example > "$target"
)
```

替换单元中的 `WorkingDirectory`、`CPE_NODE_BIN`、`CPE_PLAYWRIGHT_BIN`、`CPE_CHROME_BIN` 为可信的绝对路径。服务直接读取同一 Linux 用户通过 `setup` 保存的配置；手动模式中临时导出的变量不会自动带入服务。模板和手动模式一样，默认转发普通短信正文及尾号；需要改变模式时在 `ExecStart` 末尾添加 `--private` 或 `--allow-sensitive`。模板设置 `NoNewPrivileges=yes` 和 `LimitCORE=0`。若浏览器无法在沙箱下启动，先检查系统兼容性，不要关闭沙箱。

模板默认拒绝 HTTP 登录。请配置受信任的局域网 HTTPS 地址。仅在固定、可信、隔离的网络且接受无人值守 HTTP 风险时，才考虑开启模板中的 `CPE_ALLOW_HTTP_ROUTER=1`。经常切换网络的电脑不要启用这种服务。`LoadCredential` 不会加密源密码文件。

```bash
pwd -P
command -v node
if [[ -x node_modules/.bin/playwright ]]; then printf '%s/node_modules/.bin/playwright\n' "$PWD"; else command -v playwright; fi
command -v google-chrome || command -v chromium || command -v chromium-browser
```

3. **启用并启动服务**：如果已有手动监听，先在原配置下执行 `bash run.sh stop` 并确认停止，避免争抢实例锁。

```bash
systemctl --user daemon-reload
systemctl --user enable --now cpe-sms.service
systemctl --user status cpe-sms.service
bash run.sh logs
```

- **无登录态常驻**：如需在注销/未登录桌面会话时也自动运行，可按需执行 `loginctl enable-linger "$USER"`。
- **共享锁与安全退出**：`run.sh service` 创建并校验状态目录、获取实例锁，再用 `exec` 启动 Node，保持 `MainPID`。若服务正在等待自动重启或尚未持锁，请直接用 `systemctl --user stop cpe-sms.service` 停止服务。
- **凭据加载**：交互命令仅使用隐藏输入。`service` 优先使用 `CREDENTIALS_DIRECTORY/router_password`（`LoadCredential`），其次是 `CPE_PASSWORD_FILE`。密码文件必须是受限普通文件，程序不跟随文件本身的符号链接。若用户服务不支持 `LoadCredential=`，请注释该行并改用 `Environment=CPE_PASSWORD_FILE=%h/.config/cpe-sms/router-password`。
- **重启保护**：`RestartPreventExitStatus=78` 阻止自动重试程序识别的密码、凭据等致命错误。若在进入程序前失败（例如 systemd 无法加载凭据），仍可能触发重启，受 30 分钟内 5 次启动限制。

## 环境变量参考

| 变量 | 默认值 | 允许范围 | 说明 |
|---|---|---|---|
| `CPE_ROUTER_ORIGIN` | `http://192.168.8.1` | `http(s)://IP[:端口]` | 仅 RFC 1918 私网、IPv6 ULA 或回环 IP；不含路径、域名、参数或凭据 |
| `CPE_ALLOW_HTTP_ROUTER` | 关闭 | `1` 显式允许 | 只影响 HTTP 登录，不能验证网络身份；不影响 `doctor` 的无凭据探测 |
| `CPE_ROUTER_TITLE` | `5G CPE 5s` | 非空字符串 | 登录页标题校验 |
| `CPE_STATE_DIR` | `~/.local/state/cpe-sms` | 有效路径 | 状态目录（需属主且权限 `700`） |
| `CPE_BARK_KEY_FILE` | `~/.config/cpe-sms/bark.key` | 路径 | 自己的 Bark 密钥文件（`600`/`400`） |
| `CPE_PASSWORD_FILE` | 空 | 路径 | `service` 或直接运行 Node 时的路由器密码文件（`600`/`400`） |
| `CPE_NODE_BIN` | `command -v node` | 绝对路径 | 仅用于 `run.sh service`，模板中必须替换占位路径 |
| `CPE_POLL_STRATEGY` | `auto` | `auto` \| `lightweight` \| `persistent` | 轮询策略（默认优先轻量化按需拉起浏览器） |
| `CPE_BARK_ENDPOINT` | `https://api.day.app/push` | `https://...` | 不含账号、密码、查询参数或片段；不允许关闭 TLS 校验 |
| `CPE_TRUST_CUSTOM_BARK` | 关闭 | `1` 显式允许 | 用环境变量覆盖成自建端点时必须一起设置，不能借用向导中对另一端点的确认 |
| `CPE_POLL_INTERVAL_SEC` | `15` | `5..3600` | 常规轮询间隔（秒） |
| `CPE_FULL_SYNC_INTERVAL_SEC` | `1800` | `60..86400` | 全量复核间隔（秒） |
| `CPE_MAX_BACKOFF_SEC` | `300` | `30..3600` | 最大重试退避（秒） |
| `CPE_MIN_RELOGIN_INTERVAL_SEC` | `120` | `15..600` | 异常重登最小间隔（秒） |
| `CPE_BUSY_BACKOFF_SEC` | `60` | `30..600` | 会话被占用或未读数下降后的延迟核对下限（秒） |
| `CPE_MAX_SEEN_ENTRIES` | `5000` | `500..50000` | 全量扫描时裁剪旧摘要的目标数量；保留当前收件，允许超过该值 |
| `CPE_PLAYWRIGHT_BIN` | 自动探测 | 路径 | Playwright CLI 路径 |
| `CPE_CHROME_BIN` | 自动探测 | 路径 | Chrome / Chromium 可执行文件路径 |

## 目录结构

```text
huawei-cpe-sms-bark/
├── package.json                  # 项目元信息与 npm scripts（syntax / test / doctor）
├── run.sh                        # 运维入口（单实例锁、启停、参数校验、systemd 联动）
├── bin/cpe-sms.mjs               # Node CLI 入口（凭据读取、退出码 78）
├── src/
│   ├── config.mjs                # CLI 参数与环境变量校验
│   ├── profile.mjs               # 首次配置、独立用户目录与连接设置读取
│   ├── errors.mjs                # 固定错误码、脱敏中文消息与退出码映射
│   ├── filter.mjs                # 敏感短信识别与 Bark 负载构造
│   ├── state.mjs                 # 原子写入、权限校验、摘要裁剪、健康快照
│   ├── bark.mjs                  # Bark 密钥校验与 HTTPS 推送
│   ├── router.mjs                # 请求白名单、免登录探测、登录/会话恢复、分页读取与登出
│   ├── sync.mjs                  # 收件过滤、同秒按 index 升序排序、逐条去重
│   └── daemon.mjs                # watch（轻量/常驻）/ check / test / doctor 主流程
├── test/                         # 单元测试、真实 Chrome 离线模拟与 CLI 回归测试
├── deploy/cpe-sms.service.example# 可选 systemd --user 模板
├── LICENSE                       # MIT License
└── README.md
```

## 自动化测试

`npm test` 使用临时目录、回环模拟服务和请求拦截，不需要路由器密码或 Bark 密钥。CLI 测试子进程只接收指定的工具路径和测试配置。请勿混淆 `bash run.sh test`，后者会实际发送通知。

```bash
npm run syntax
(
  set -e
  if [[ -x node_modules/.bin/playwright ]]; then
    pw="$PWD/node_modules/.bin/playwright"
  else
    pw="$(command -v playwright)"
  fi
  chrome="$(command -v google-chrome || command -v chromium || command -v chromium-browser)"
  CPE_PLAYWRIGHT_BIN="$pw" CPE_CHROME_BIN="$chrome" npm test
)
```

> 若未提供 `CPE_PLAYWRIGHT_BIN` / `CPE_CHROME_BIN`，依赖真实浏览器的离线模拟测试会自动跳过，其余单元测试照常运行。

## 安全边界与兼容性说明

- **隔离运行**：建议使用独立、无管理员权限的 Linux 账号或专用虚拟机，不挂载个人主目录。程序无需对外监听端口。保持 Node、Chrome 和 Playwright 更新，禁止其他不受信任的用户或组写入源码、依赖、工具及其父目录。入口检查不能证明整个依赖链安全。启动脚本清除常见调试和代理环境变量，如环境强制使用代理请先独立评估。
- **网络切换**：程序不会自动识别 Wi-Fi 或路由器更换。手动模式先 `bash run.sh stop`；systemd 模式应在切网前停止并禁用自启，核实服务确已停止。不使用 `sudo`，不关闭 TLS 校验，不为本程序开放入站端口。
- **隐私权衡**：默认模式和 `--allow-sensitive` 会向所选 Bark 端点发送相应正文和号码尾号，过滤不保证识别所有隐私信息。仅提醒时 Bark 仍会收到设备密钥、固定通知和投递时间等元数据。建议关闭手机锁屏预览。不要公开原始日志、浏览器追踪、状态快照或凭据文件。
- **固件兼容性**：本项目依赖华为管理页前端 Vue 组件接口，并非厂商公开 SDK。实机验证型号为 `5G CPE 5s（H153-381）`；路由器升级固件后请先运行 `bash run.sh check`。
- **适配其他型号**：先用 `CPE_ROUTER_ORIGIN` 与 `CPE_ROUTER_TITLE` 覆盖地址和精确标题。若固件不同，在 `src/router.mjs` 适配登录页、会话和短信组件，并核对 `src/sync.mjs` 中的收件字段和去重标识。先在 `test/router.test.mjs`、`test/sync.test.mjs` 用合成数据验证分页、只读与不重发，再由设备持有人在可信网络执行 `check`。不要向协助适配的人或工具提供密码、设备密钥、会话数据或真实收件箱。

## 开源协议与联系方式

- 开源协议：[MIT License](LICENSE)
- 问题反馈与建议：欢迎通过 GitHub Issues 提交，或发送邮件至 `moses233@qq.com`。
