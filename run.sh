#!/usr/bin/env bash
set +x
set -euo pipefail
umask 077
ulimit -c 0
unset DEBUG PWDEBUG NODE_DEBUG NODE_DEBUG_NATIVE NODE_OPTIONS NODE_PATH NODE_USE_ENV_PROXY pw
unset HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy
unset BASH_ENV ENV CDPATH

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
app="$script_dir/bin/cpe-sms.mjs"
dir="${CPE_STATE_DIR:-$HOME/.local/state/cpe-sms}"

usage() {
  printf '%s\n' \
    '用法：bash run.sh {setup|start|watch|service|restart|check|test|doctor|status|logs|stop} [选项]' \
    '选项（仅按命令允许）：' \
    '  --forward-text     默认转发普通短信正文和号码尾号，疑似验证码仅提醒' \
    '  --private          可选：只提醒有新短信，隐藏号码及正文' \
    '  --allow-sensitive  完整转发，包括验证码。三种转发模式互斥。' \
    '  --archive          在 Bark App 历史中保留推送记录（isArchive=1，start|watch|service|restart|test）' \
    '命令：' \
    '  setup    首次配置自己的路由器和 Bark（只写本机，不联网）' \
    '  start    后台启动监听' \
    '  watch    前台运行监听（Ctrl+C 停止）' \
    '  service  非交互前台监听（仅使用文件凭据，供 systemd 调用）' \
    '  restart  停止现有监听并重新后台启动（systemd 托管时调用 systemctl --user restart）' \
    '  check    只读检查路由器短信收件箱（不推送、不建立基线）' \
    '  test     向自己配置的 Bark 设备发送一条测试通知（不登录路由器）' \
    '  doctor   检查 Node、权限、密钥格式、Playwright、Chrome 与路由器可达性' \
    '  status   查看运行状态与最近检查记录' \
    '  logs     查看运行状态、健康指标与 systemd 用户服务日志' \
    '  stop     请求停止监听并等待进程释放锁'
}

cmd="${1:-}"
case "$cmd" in
  setup|start|watch|service|restart|check|test|doctor|status|logs|stop) shift ;;
  -h|--help) usage; exit 0 ;;
  *) usage >&2; exit 2 ;;
esac

privacy_flag=''
archive_flag=''
for arg in "$@"; do
  case "$arg" in
    --private|--forward-text|--allow-sensitive)
      if [[ ! $cmd =~ ^(start|watch|service|restart)$ ]]; then usage >&2; exit 2; fi
      if [[ -n "$privacy_flag" && "$privacy_flag" != "$arg" ]]; then
        echo '错误：只能选择一种转发模式。' >&2
        exit 2
      fi
      privacy_flag="$arg"
      ;;
    --archive)
      if [[ ! $cmd =~ ^(start|watch|service|restart|test)$ ]]; then usage >&2; exit 2; fi
      archive_flag='--archive'
      ;;
    *)
      usage >&2
      exit 2
      ;;
  esac
done

extra_args=()
[[ -n "$privacy_flag" ]] && extra_args+=("$privacy_flag")
[[ -n "$archive_flag" ]] && extra_args+=("$archive_flag")

if [[ "$cmd" == setup ]]; then
  if [[ ! -t 0 ]]; then
    echo '请在本机交互式终端运行 bash run.sh setup，不要在命令里填写密钥。' >&2
    exit 2
  fi
  for file in "$HOME/.config/cpe-sms/"{cpe-sms.json,bark.key}; do
    if [[ -e "$file" || -L "$file" ]]; then
      echo '本机已有配置或密钥，未覆盖。请核对 ~/.config/cpe-sms/ 下的设置。' >&2
      exit 78
    fi
  done
  echo '首次配置：使用自己的路由器和 iPhone。方括号内为默认值，回车即可使用。'
  echo '此步骤不联网，不要求路由器密码。Bark 密钥只在最后的隐藏提示中输入。'
  IFS= read -r -p '路由器管理地址，不带路径 [http://192.168.8.1]：' origin
  IFS= read -r -p '管理页浏览器标签标题 [5G CPE 5s]：' title
  IFS= read -r -p 'Bark HTTPS 推送端点，不含密钥 [https://api.day.app/push]：' endpoint
  trust_custom=''
  if [[ -n "$endpoint" && "$endpoint" != https://api.day.app/push ]]; then
    IFS= read -r -p '此自建端点会收到设备密钥与通知内容。确认信任？[y/N] ' answer
    [[ "$answer" == [yY] ]] || { echo '已取消，未保存。'; exit 1; }
    trust_custom=1
  fi
  unset setup_key
  IFS= read -r -s -p '自己的 Bark 设备密钥（仅密钥，不是整个 URL）：' setup_key
  printf '\n'
  printf '%s\n%s\n%s\n%s\n%s' "$origin" "$title" "$endpoint" "$trust_custom" "$setup_key" | node "$app" setup
  unset setup_key
  exit 0
fi

if [[ -L "$dir" ]]; then
  echo '状态目录不能为符号链接。' >&2
  exit 78
fi
mkdir -p -- "$dir" || exit 78
if [[ ! -O "$dir" || $(stat -c %a -- "$dir") != 700 ]]; then
  echo '状态目录必须属于当前用户且权限为 700。' >&2
  exit 78
fi

export CPE_STATE_DIR="$dir"

# Check before any shell redirection. The state directory is private to this account.
for item in lock pid status boot.err health.json inbox.json; do
  path="$dir/$item"
  if [[ -L "$path" ]] || { [[ -e "$path" ]] &&
    [[ ! -f "$path" || ! -O "$path" || $(stat -c %h -- "$path") != 1 ]]; }; then
    echo '运行目录中存在不安全的文件，已停止。' >&2
    exit 78
  fi
done

resolve_bins() {
  local required="${1:-1}"
  if [[ -z "${CPE_PLAYWRIGHT_BIN:-}" ]]; then
    if [[ -x "$script_dir/node_modules/.bin/playwright" ]]; then
      CPE_PLAYWRIGHT_BIN="$script_dir/node_modules/.bin/playwright"
    else
      CPE_PLAYWRIGHT_BIN="$(command -v playwright || true)"
    fi
  fi
  if [[ -z "${CPE_CHROME_BIN:-}" ]]; then
    CPE_CHROME_BIN="$(command -v google-chrome || command -v chromium || command -v chromium-browser || true)"
  fi
  export CPE_PLAYWRIGHT_BIN CPE_CHROME_BIN
  if [[ "$required" == 1 ]]; then
    [[ -n "$CPE_PLAYWRIGHT_BIN" ]] || { echo '未找到 playwright。' >&2; exit 1; }
    [[ -n "$CPE_CHROME_BIN" ]] || { echo '未找到 Chrome / Chromium。' >&2; exit 1; }
  fi
}

print_last_status() {
  local prefix="${1:-}"
  local line=''
  if [[ -r "$dir/status" ]]; then
    if IFS= read -r line < "$dir/status" && [[ -n "$line" ]]; then
      printf '%s%s\n' "$prefix" "$line"
    fi
  fi
}

read_pid_file() {
  local pid=''
  if [[ -r "$dir/pid" ]]; then
    IFS= read -r pid < "$dir/pid" || :
  fi
  printf '%s' "$pid"
}

is_watch_pid() {
  local pid="${1:-}"
  if [[ ! $pid =~ ^[1-9][0-9]*$ || ! -r "/proc/$pid/cmdline" ]]; then
    return 1
  fi
  local -a args=()
  mapfile -d '' -t args < "/proc/$pid/cmdline" || return 1
  [[ ${args[1]:-} == "$app" && ${args[2]:-} == watch ]]
}

wait_for_watch_pid() {
  local attempt pid=''
  for attempt in 1 2 3 4 5; do
    pid="$(read_pid_file)"
    if is_watch_pid "$pid"; then
      printf '%s' "$pid"
      return 0
    fi
    sleep 0.1
  done
  return 1
}

is_alive_non_zombie() {
  local pid="${1:-}"
  if ! kill -0 "$pid" 2>/dev/null; then
    return 1
  fi
  if [[ -r "/proc/$pid/stat" ]]; then
    local stat_line=''
    IFS= read -r stat_line < "/proc/$pid/stat" || :
    local rest="${stat_line#*) }"
    if [[ "${rest%% *}" == Z ]]; then
      return 1
    fi
  fi
  return 0
}

is_systemd_managed_pid() {
  local pid="${1:-}"
  [[ $pid =~ ^[1-9][0-9]*$ ]] || return 1
  command -v systemctl >/dev/null 2>&1 || return 1
  local state='' main_pid='' line=''
  while IFS= read -r line; do
    case "$line" in
      ActiveState=*) state="${line#ActiveState=}" ;;
      MainPID=*) main_pid="${line#MainPID=}" ;;
    esac
  done < <(systemctl --user show -p ActiveState -p MainPID cpe-sms.service 2>/dev/null || true)
  [[ "$state" == active && "$main_pid" == "$pid" ]]
}

stop_active_watch() {
  local pid=''
  if ! pid="$(wait_for_watch_pid)"; then
    echo '当前有检查或初始化任务正在运行，没有可停止的常驻监听进程。' >&2
    return 1
  fi
  local via_systemd=0
  if is_systemd_managed_pid "$pid"; then
    via_systemd=1
    systemctl --user stop cpe-sms.service || return 1
  else
    kill -TERM "$pid" 2>/dev/null || :
  fi
  local i
  for (( i = 0; i < 50; i++ )); do
    if ! is_alive_non_zombie "$pid" && flock -n 8; then
      if (( via_systemd == 1 )); then
        echo '监听已停止（已停止 systemd 用户服务 cpe-sms.service）。'
      else
        echo '监听已停止。'
      fi
      return 0
    fi
    sleep 0.2
  done
  echo '等待监听进程退出超时，请稍后运行 status 核对。' >&2
  return 1
}

if [[ "$cmd" == test ]]; then
  exec node "$app" test "${extra_args[@]}"
fi

if [[ "$cmd" == doctor ]]; then
  resolve_bins 0
  exec node "$app" doctor
fi

if [[ "$cmd" == logs ]]; then
  "$BASH" "$script_dir/run.sh" status || true
  if [[ -r "$dir/health.json" ]]; then
    echo '=== health.json ==='
    cat "$dir/health.json"
  fi
  if command -v systemctl >/dev/null 2>&1 && systemctl --user list-unit-files cpe-sms.service --no-legend 2>/dev/null | grep -q '^cpe-sms\.service'; then
    echo '=== journalctl (cpe-sms.service) ==='
    journalctl --user -u cpe-sms.service -n 50 --no-pager || true
  fi
  exit 0
fi

exec 8>>"$dir/lock"
if ! flock -n 8; then
  case "$cmd" in
    status)
      if pid="$(wait_for_watch_pid)"; then
        if is_systemd_managed_pid "$pid"; then
          printf '监听进程运行中（PID %s，systemd --user cpe-sms.service 托管）。\n' "$pid"
        else
          printf '监听进程运行中（PID %s）。\n' "$pid"
        fi
        print_last_status
      else
        echo '当前有检查或初始化任务正在运行，尚无常驻监听进程。'
        print_last_status '上次：'
      fi
      exit 0
      ;;
    stop)
      stop_active_watch
      exit $?
      ;;
    restart)
      if pid="$(wait_for_watch_pid)" && is_systemd_managed_pid "$pid"; then
        if (( ${#extra_args[@]} > 0 )); then
          echo '当前监听由 systemd 用户服务 cpe-sms.service 托管；请先修改单元文件中的 ExecStart 选项后再重启，或先执行 stop。' >&2
          exit 2
        fi
        systemctl --user restart cpe-sms.service || exit $?
        echo '已重启 systemd 用户服务 cpe-sms.service；请用 bash run.sh status 确认“监听正常”。'
        exit 0
      fi
      stop_active_watch || exit $?
      ;;
    *)
      echo '已有监听或检查任务正在运行，请勿重复启动。' >&2
      exit 1
      ;;
  esac
else
  if [[ "$cmd" == status || "$cmd" == stop ]]; then
    echo '当前没有运行中的监听。'
    if [[ "$cmd" == status ]]; then
      print_last_status '上次：'
    fi
    exit 0
  fi
fi

if [[ "$cmd" == service ]]; then
  # Reuse the interactive launcher's state directory, absolute entry path and fd 8.
  if [[ -z "${CREDENTIALS_DIRECTORY:-}" && -z "${CPE_PASSWORD_FILE:-}" ]]; then
    echo 'service 需要 LoadCredential 或 CPE_PASSWORD_FILE。' >&2
    exit 78
  fi
  node_bin="${CPE_NODE_BIN:-$(command -v node || true)}"
  if [[ "$node_bin" != /* || ! -f "$node_bin" || ! -x "$node_bin" ]]; then
    echo '请设置 CPE_NODE_BIN 为 Node 可执行文件的绝对路径。' >&2
    exit 78
  fi
  resolve_bins 0
  exec "$node_bin" "$app" watch "${extra_args[@]}" </dev/null
fi

resolve_bins 1

if [[ ! -t 0 ]]; then
  echo '请在本机交互式终端运行，密码不接受命令行参数。' >&2
  exit 1
fi

# Confirm the actual destination before reading a password, never persist an HTTP exception.
mode=watch
if [[ "$cmd" == check ]]; then mode=check; fi
origin="$(node "$app" preflight "$mode")"
export CPE_ROUTER_ORIGIN="$origin"
if [[ "$origin" == http://* && ${CPE_ALLOW_HTTP_ROUTER:-} != 1 ]]; then
  printf 'HTTP 无法验证设备身份。请核对地址 %s，只在自己的可信局域网继续。\n' "$origin"
  IFS= read -r -p '仅允许本次运行通过 HTTP 登录？[y/N] ' answer
  [[ "$answer" == [yY] ]] || { echo '已取消，未登录。'; exit 78; }
  export CPE_ALLOW_HTTP_ROUTER=1
fi

if [[ "$cmd" != check ]]; then
  if [[ "$privacy_flag" == --allow-sensitive ]]; then
    echo '警告：已启用 --allow-sensitive，验证码与密码类短信正文也将发送至配置的 Bark 端点。'
  elif [[ "$privacy_flag" != --private ]]; then
    echo '默认转发普通短信正文和号码尾号至自己的 Bark，疑似验证码仅提醒。过滤可能漏判。'
  fi
fi

# An interactive prompt must never silently lose to inherited file credentials.
unset CREDENTIALS_DIRECTORY CPE_PASSWORD_FILE
IFS= read -r -s -p '路由器管理密码（仅保存在进程内存）: ' pw
printf '\n'
if [[ -z "$pw" ]]; then
  echo '未输入密码。' >&2
  exit 1
fi

if [[ "$cmd" == start || "$cmd" == restart ]]; then
  boot_err="$dir/boot.err"
  : > "$boot_err"
  # Bash builtin printf writes to an anonymous pipe, never to argv, history or a file.
  printf '%s' "$pw" | nohup node "$app" watch "${extra_args[@]}" >/dev/null 2>"$boot_err" &
  bg_pid=$!
  unset pw
  for (( i = 0; i < 8; i++ )); do
    if ! kill -0 "$bg_pid" 2>/dev/null; then
      wait "$bg_pid" 2>/dev/null || :
      echo '后台启动失败：' >&2
      print_last_status >&2
      if [[ -s "$boot_err" ]]; then
        head -n 3 "$boot_err" >&2
      fi
      exit 1
    fi
    if is_watch_pid "$bg_pid" && [[ "$(read_pid_file)" == "$bg_pid" ]]; then
      break
    fi
    sleep 0.1
  done
  echo '已发起后台启动；请用 bash run.sh status 确认“监听正常”。'
  exit 0
fi

node_mode="$cmd"
child_pid=''
trap '[[ -n "$child_pid" ]] && kill -TERM "$child_pid" 2>/dev/null || :' INT TERM
printf '%s' "$pw" | node "$app" "$node_mode" "${extra_args[@]}" &
child_pid=$!
unset pw
wait_rc=0
while :; do
  if wait "$child_pid"; then
    wait_rc=0
    break
  else
    wait_rc=$?
  fi
  if (( wait_rc > 128 )) && kill -0 "$child_pid" 2>/dev/null; then
    continue
  fi
  break
done
exit "$wait_rc"
