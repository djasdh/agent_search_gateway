/**
 * agent_search_gateway 用户级自启服务安装器（跨平台共享实现）
 *
 * 由一键安装器调用，把 bin/asg.mjs serve 注册为当前用户登录后自动启动的前台
 * supervisor：
 *   - Linux：systemd --user 单元 ~/.config/systemd/user/agent-search-gateway.service
 *   - macOS：LaunchAgent ~/Library/LaunchAgents/com.djasdh.agent-search-gateway.plist
 *   - Windows：登录计划任务 AgentSearchGateway，执行 node bin/asg.mjs serve
 *
 * 导出：
 *   installService({ root, platform, nodePath, logger })
 *   uninstallService({ platform, logger })
 *   serviceStatus({ platform, logger })
 *
 * 额外可选参数 dryRun=true 时只生成文件并打印将要执行的命令，不调用
 * systemctl / launchctl / schtasks，便于测试或在受限环境中预演。
 *
 * 所有子进程命令都使用参数数组传递，含空格的路径无需手工拼引号；写入
 * systemd 单元、LaunchAgent plist 与计划任务命令时再按各自语法加引号。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { spawnSync } from 'node:child_process';


const SERVICE_NAME = 'agent-search-gateway';
const SYSTEMD_UNIT_NAME = `${SERVICE_NAME}.service`;
const MACOS_LABEL = 'com.djasdh.agent-search-gateway';
const WINDOWS_TASK_NAME = 'AgentSearchGateway';

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------

function isLinuxPlatform(value) {
  return value === 'linux' || value.startsWith('linux-');
}

function isMacPlatform(value) {
  return (
    value === 'darwin' ||
    value === 'mac' ||
    value === 'macos' ||
    value.startsWith('darwin-') ||
    value.startsWith('macos-')
  );
}

function isWindowsPlatform(value) {
  return value === 'win32' || value === 'windows' || value.startsWith('win32-');
}

function normalizePlatform(platform) {
  const value = String(platform || process.platform).toLowerCase();
  if (isLinuxPlatform(value)) return 'linux';
  if (isMacPlatform(value)) return 'darwin';
  if (isWindowsPlatform(value)) return 'win32';
  throw new Error(`不支持的操作系统：${value}（仅支持 linux / darwin / win32）`);
}

function createLogger(logger) {
  const pick = (level, fallback) => {
    if (typeof logger === 'function') return (...args) => logger(...args);
    if (logger && typeof logger[level] === 'function') {
      return (...args) => logger[level](...args);
    }
    if (logger && typeof logger.log === 'function') return (...args) => logger.log(...args);
    return fallback;
  };
  return {
    info: pick('info', (...args) => console.log(...args)),
    warn: pick('warn', (...args) => console.warn(...args)),
    error: pick('error', (...args) => console.error(...args)),
  };
}

function quoteForDisplay(value) {
  const text = String(value);
  return /[\s"]/.test(text) ? `"${text.replace(/"/g, '\\"')}"` : text;
}

function formatCommand(command, args) {
  return [command, ...args].map(quoteForDisplay).join(' ');
}

function dryRunState(dryRun, value) {
  return dryRun ? null : value;
}

function buildSpawnOptions({ cwd, env, timeout }) {
  return {
    cwd,
    env: env || process.env,
    encoding: 'utf8',
    windowsHide: true,
    timeout,
  };
}

function commandFailureMessage(display, result) {
  const detail = (result.stderr || result.stdout || '').trim();
  return `命令执行失败（退出码 ${result.status}）：${display}${detail ? `\n${detail}` : ''}`;
}

function handleSpawnResult({ result, command, display, allowFailure }) {
  if (result.error) {
    if (!allowFailure) {
      throw new Error(`无法执行 ${command}：${result.error.message}`);
    }
    return result;
  }

  if (result.status !== 0 && !allowFailure) {
    throw new Error(commandFailureMessage(display, result));
  }

  return result;
}

function execute(command, args, options = {}) {
  const {
    dryRun = false,
    allowFailure = false,
    logger,
    cwd,
    env,
    timeout = 30_000,
  } = options;
  const display = formatCommand(command, args);

  if (dryRun) {
    if (logger) logger.info(`[dry-run] ${display}`);
    return { status: 0, stdout: '', stderr: '', dryRun: true };
  }

  const result = spawnSync(command, args, buildSpawnOptions({ cwd, env, timeout }));
  return handleSpawnResult({ result, command, display, allowFailure });
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function homeDir() {
  return os.homedir();
}

function resolveRoot(root) {
  if (!root || typeof root !== 'string') {
    throw new Error('installService 缺少 root 参数（项目根目录）');
  }
  const resolved = path.resolve(root);
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new Error(`项目根目录不存在：${resolved}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`项目根路径不是目录：${resolved}`);
  }
  return resolved;
}

function resolveNodePath(nodePath, log) {
  if (!nodePath || typeof nodePath !== 'string') {
    log.warn(`未提供 nodePath，使用当前 Node：${process.execPath}`);
    return process.execPath;
  }
  if (!path.isAbsolute(nodePath)) {
    log.warn(`nodePath 不是绝对路径：${nodePath}，服务启动时可能找不到 node`);
  }
  return nodePath;
}

function launcherPathFor(root) {
  const launcher = path.join(root, 'bin', 'asg.mjs');
  if (!fs.existsSync(launcher)) {
    throw new Error(`安装包不完整，未找到 ${launcher}`);
  }
  return launcher;
}

// ---------------------------------------------------------------------------
// Linux / systemd --user
// ---------------------------------------------------------------------------

function systemdQuote(value, { exec = false } = {}) {
  let text = String(value)
    .replace(/%/g, '%%')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"');
  if (exec) {
    // systemd 命令行的 $ 会被当作环境变量展开，写成 $$ 表示字面量。
    text = text.replace(/\$/g, '$$$$');
  }
  return `"${text}"`;
}

function renderSystemdUnit({ root, nodePath, launcherPath }) {
  return `[Unit]
Description=Agent Search Gateway（searxng / flaresolverr / gateway）
After=network.target

[Service]
Type=simple
# WorkingDirectory 不接受引号，整行剩余部分按字面路径解析（可含空格）。
WorkingDirectory=${root}
ExecStart=${systemdQuote(nodePath, { exec: true })} ${systemdQuote(launcherPath, { exec: true })} serve
Restart=on-failure
RestartSec=3
TimeoutStopSec=20

[Install]
WantedBy=default.target
`;
}

function systemdUnitPath() {
  return path.join(homeDir(), '.config', 'systemd', 'user', SYSTEMD_UNIT_NAME);
}

function normalizeRoot(value) {
  let resolved = path.resolve(String(value));
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {
    // 路径不存在时保留 resolve 结果。
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function sameRoot(a, b) {
  return normalizeRoot(a) === normalizeRoot(b);
}

/** 单元文件里的 WorkingDirectory；用于防止第二个安装根覆盖第一个的自启单元。 */
function readUnitRoot(unitPath) {
  try {
    const text = fs.readFileSync(unitPath, 'utf8');
    const match = /^WorkingDirectory=(.*)$/m.exec(text);
    return match ? match[1].trim() : undefined;
  } catch {
    return undefined;
  }
}

function readPlistRoot(plistPath) {
  try {
    const text = fs.readFileSync(plistPath, 'utf8');
    const match = /<key>WorkingDirectory<\/key>\s*<string>([\s\S]*?)<\/string>/.exec(text);
    return match
      ? match[1]
          .trim()
          .replace(/&lt;/g, '<')
          .replace(/&gt;/g, '>')
          .replace(/&quot;/g, '"')
          .replace(/&apos;/g, "'")
          .replace(/&amp;/g, '&')
      : undefined;
  } catch {
    return undefined;
  }
}

function rootFromTaskToken(token) {
  const value = token.replace(/^"|"$/g, '');
  if (path.win32.basename(value).toLowerCase() !== 'asg.mjs') return undefined;
  const binDir = path.win32.dirname(value);
  if (path.win32.basename(binDir).toLowerCase() !== 'bin') return undefined;
  return path.win32.dirname(binDir);
}

function taskToRunLine(output) {
  const match = /^(?:Task To Run|要运行的任务)\s*[:：]\s*(.*)$/im.exec(output);
  return match ? match[1].trim() : undefined;
}

function taskToRunFallback(line) {
  const match = /([A-Za-z]:\\[^"\r\n]*?\\bin\\asg\.mjs)/i.exec(line);
  return match ? match[1] : undefined;
}

function windowsTaskRoot(output) {
  const line = taskToRunLine(output);
  if (!line) return undefined;
  const tokens = line.match(/"[^"]*"|\S+/g) || [];
  for (const token of tokens) {
    const root = rootFromTaskToken(token);
    if (root !== undefined) return root;
  }
  const fallback = taskToRunFallback(line);
  if (!fallback) return undefined;
  return path.win32.dirname(path.win32.dirname(fallback));
}

function checkSystemdUser(log) {
  const result = execute('systemctl', ['--user', 'show-environment'], {
    allowFailure: true,
    logger: log,
    timeout: 10_000,
  });
  if (result.error) {
    return { ok: false, detail: `无法执行 systemctl：${result.error.message}` };
  }
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim() || `退出码 ${result.status}`;
    return { ok: false, detail };
  }
  return { ok: true };
}

function systemdManualHint(unitPath) {
  return [
    '请手动执行：',
    `  systemctl --user daemon-reload`,
    `  systemctl --user enable --now ${SYSTEMD_UNIT_NAME}`,
    `  systemctl --user status ${SYSTEMD_UNIT_NAME}`,
    `  journalctl --user -u ${SYSTEMD_UNIT_NAME} -f`,
    `单元文件：${unitPath}`,
  ].join('\n');
}

function writeLinuxUnit({ root, nodePath, launcherPath, unitPath, dryRun, log }) {
  fs.writeFileSync(unitPath, renderSystemdUnit({ root, nodePath, launcherPath }), {
    encoding: 'utf8',
    mode: 0o644,
  });
  fs.chmodSync(unitPath, 0o644);
  log.info(`${dryRun ? '[dry-run] ' : ''}已写入 systemd 用户单元：${unitPath}`);
}

function enableLinuxService({ dryRun, log, unitPath }) {
  try {
    execute('systemctl', ['--user', 'daemon-reload'], { dryRun, logger: log });
    execute('systemctl', ['--user', 'enable', '--now', SYSTEMD_UNIT_NAME], {
      dryRun,
      logger: log,
    });
  } catch (error) {
    throw new Error(`${error.message}\n${systemdManualHint(unitPath)}`);
  }
}

async function installLinux({ root, nodePath, log, dryRun }) {
  const launcherPath = launcherPathFor(root);
  const unitPath = systemdUnitPath();
  ensureDir(path.dirname(unitPath));

  const existingRoot = readUnitRoot(unitPath);
  if (existingRoot && !sameRoot(existingRoot, root)) {
    log.warn(`已存在指向其他安装根的 systemd 单元：${unitPath}`);
    log.warn(`  现有安装根：${existingRoot}`);
    log.warn(`  本次安装根：${root}`);
    log.warn('已跳过自启注册；本次安装可继续用 asg start（pid supervisor）启动。');
    return {
      platform: 'linux',
      method: 'systemd-user',
      path: unitPath,
      unitPath,
      registered: false,
      skipped: 'other-root',
      existingRoot,
      dryRun,
    };
  }

  writeLinuxUnit({ root, nodePath, launcherPath, unitPath, dryRun, log });

  const availability = dryRun ? { ok: true } : checkSystemdUser(log);
  if (!availability.ok) {
    throw new Error(
      `systemd --user 不可用：${availability.detail}\n${systemdManualHint(unitPath)}`,
    );
  }

  enableLinuxService({ dryRun, log, unitPath });

  log.info(`${dryRun ? '[dry-run] ' : ''}已启用并启动 systemd 用户服务：${SYSTEMD_UNIT_NAME}`);
  return {
    platform: 'linux',
    method: 'systemd-user',
    path: unitPath,
    unitPath,
    enabled: dryRunState(dryRun, true),
    active: dryRunState(dryRun, true),
    dryRun,
  };
}

function disableLinuxService({ dryRun, log, availability }) {
  if (!availability.ok) {
    log.warn(`systemd --user 不可用（${availability.detail}），仅删除单元文件`);
    return;
  }
  execute('systemctl', ['--user', 'disable', '--now', SYSTEMD_UNIT_NAME], {
    dryRun,
    allowFailure: true,
    logger: log,
  });
}

function removeLinuxUnit({ unitPath, dryRun, log }) {
  if (!fs.existsSync(unitPath)) {
    log.info(`未找到 systemd 用户单元：${unitPath}`);
    return false;
  }
  if (dryRun) {
    log.info(`[dry-run] 删除 ${unitPath}`);
    return false;
  }
  fs.rmSync(unitPath, { force: true });
  log.info(`已删除 systemd 用户单元：${unitPath}`);
  return true;
}

function reloadSystemd({ dryRun, log, availability }) {
  if (!availability.ok) return;
  execute('systemctl', ['--user', 'daemon-reload'], {
    dryRun,
    allowFailure: true,
    logger: log,
  });
}

async function uninstallLinux({ root, log, dryRun }) {
  const unitPath = systemdUnitPath();
  const existingRoot = readUnitRoot(unitPath);
  if (root && existingRoot && !sameRoot(existingRoot, root)) {
    log.warn(`跳过卸载：systemd 单元属于其他安装根（${existingRoot}）`);
    return {
      platform: 'linux',
      method: 'systemd-user',
      path: unitPath,
      unitPath,
      removed: false,
      skipped: 'other-root',
      existingRoot,
      dryRun,
    };
  }
  const availability = dryRun ? { ok: true } : checkSystemdUser(log);

  disableLinuxService({ dryRun, log, availability });
  const removed = removeLinuxUnit({ unitPath, dryRun, log });
  reloadSystemd({ dryRun, log, availability });

  log.info(`${dryRun ? '[dry-run] ' : ''}已卸载 systemd 用户服务`);
  return {
    platform: 'linux',
    method: 'systemd-user',
    path: unitPath,
    removed,
    dryRun,
  };
}

function firstLine(result) {
  return (result.stdout || result.stderr || '').trim().split('\n')[0];
}

function queryLinuxStatus(log) {
  const enabledResult = execute('systemctl', ['--user', 'is-enabled', SYSTEMD_UNIT_NAME], {
    allowFailure: true,
    logger: log,
  });
  const activeResult = execute('systemctl', ['--user', 'is-active', SYSTEMD_UNIT_NAME], {
    allowFailure: true,
    logger: log,
  });
  return {
    enabledText: firstLine(enabledResult),
    activeText: firstLine(activeResult),
  };
}

function linuxStatusFrom({ installed, availability, status }) {
  if (!installed) {
    return { enabled: 'not-found', active: availability.ok ? 'inactive' : 'unknown' };
  }
  return {
    enabled: status?.enabledText || 'unknown',
    active: status?.activeText || 'unknown',
  };
}

async function statusLinux({ log, dryRun }) {
  const unitPath = systemdUnitPath();
  const installed = fs.existsSync(unitPath);

  if (dryRun) {
    log.info(`[dry-run] 单元文件：${unitPath}（${installed ? '存在' : '不存在'}）`);
    return {
      platform: 'linux',
      method: 'systemd-user',
      path: unitPath,
      unitPath,
      installed,
      enabled: null,
      active: null,
      dryRun,
    };
  }

  const availability = checkSystemdUser(log);
  let status;
  if (!availability.ok) {
    log.warn(`systemd --user 不可用：${availability.detail}`);
  } else {
    status = queryLinuxStatus(log);
  }
  const { enabled, active } = linuxStatusFrom({ installed, availability, status });

  log.info(`单元文件：${unitPath}（${installed ? '存在' : '不存在'}）`);
  log.info(`启用状态：${enabled}`);
  log.info(`运行状态：${active}`);

  return {
    platform: 'linux',
    method: 'systemd-user',
    path: unitPath,
    unitPath,
    installed,
    enabled,
    active,
    dryRun,
  };
}

// ---------------------------------------------------------------------------
// macOS / LaunchAgent
// ---------------------------------------------------------------------------

function xmlEscape(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function macosPlistPath() {
  return path.join(homeDir(), 'Library', 'LaunchAgents', `${MACOS_LABEL}.plist`);
}

function macosLogPaths() {
  const logDir = path.join(homeDir(), 'Library', 'Logs');
  return {
    logDir,
    stdout: path.join(logDir, `${SERVICE_NAME}.out.log`),
    stderr: path.join(logDir, `${SERVICE_NAME}.err.log`),
  };
}

function renderMacosPlist({ root, nodePath, launcherPath }) {
  const logs = macosLogPaths();
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${MACOS_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(nodePath)}</string>
    <string>${xmlEscape(launcherPath)}</string>
    <string>serve</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(root)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>${xmlEscape(logs.stdout)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(logs.stderr)}</string>
</dict>
</plist>
`;
}

function currentUid() {
  if (typeof process.getuid === 'function') return process.getuid();
  const result = execute('id', ['-u'], { allowFailure: true });
  return (result.stdout || '').trim() || '501';
}

function writeMacosPlist({ plistPath, root, nodePath, launcherPath, logs, dryRun, log }) {
  fs.writeFileSync(plistPath, renderMacosPlist({ root, nodePath, launcherPath }), {
    encoding: 'utf8',
    mode: 0o644,
  });
  fs.chmodSync(plistPath, 0o644);
  log.info(`${dryRun ? '[dry-run] ' : ''}已写入 LaunchAgent：${plistPath}`);
  log.info(`服务日志：${logs.stdout} / ${logs.stderr}`);
}

function macosLoadErrorMessage(domain, plistPath, loadDetail) {
  return (
    `launchctl 加载 LaunchAgent 失败${loadDetail ? `：${loadDetail}` : ''}\n` +
    `请手动执行：\n  launchctl bootout ${domain} "${plistPath}"\n  launchctl bootstrap ${domain} "${plistPath}"\n` +
    `或：\n  launchctl unload "${plistPath}"\n  launchctl load -w "${plistPath}"`
  );
}

function fallbackLoadMacos({ domain, plistPath, log }) {
  execute('launchctl', ['unload', plistPath], {
    allowFailure: true,
    logger: log,
  });
  const loaded = execute('launchctl', ['load', '-w', plistPath], {
    allowFailure: true,
    logger: log,
  });
  if (loaded.status !== 0) {
    const loadDetail = (loaded.stderr || loaded.stdout || '').trim();
    throw new Error(macosLoadErrorMessage(domain, plistPath, loadDetail));
  }
}

function bootstrapMacos({ domain, plistPath, dryRun, log }) {
  const bootstrap = execute('launchctl', ['bootstrap', domain, plistPath], {
    dryRun,
    allowFailure: true,
    logger: log,
  });
  if (dryRun || bootstrap.status === 0) return;
  const detail = (bootstrap.stderr || bootstrap.stdout || '').trim();
  log.warn(`launchctl bootstrap 失败，回退到旧版 unload/load${detail ? `：${detail}` : ''}`);
  fallbackLoadMacos({ domain, plistPath, log });
}

async function installMacos({ root, nodePath, log, dryRun }) {
  const launcherPath = launcherPathFor(root);
  const plistPath = macosPlistPath();
  const logs = macosLogPaths();
  ensureDir(path.dirname(plistPath));
  ensureDir(logs.logDir);

  const existingRoot = readPlistRoot(plistPath);
  if (existingRoot && !sameRoot(existingRoot, root)) {
    log.warn(`已存在指向其他安装根的 LaunchAgent：${plistPath}`);
    log.warn(`  现有安装根：${existingRoot}`);
    log.warn(`  本次安装根：${root}`);
    log.warn('已跳过自启注册；本次安装可继续用 asg start（pid supervisor）启动。');
    return {
      platform: 'darwin',
      method: 'launchd',
      path: plistPath,
      plistPath,
      registered: false,
      skipped: 'other-root',
      existingRoot,
      dryRun,
    };
  }

  writeMacosPlist({ plistPath, root, nodePath, launcherPath, logs, dryRun, log });

  const domain = `gui/${currentUid()}`;

  // 先尝试卸载旧实例；未加载时 bootout 会失败，忽略即可。
  execute('launchctl', ['bootout', domain, plistPath], {
    dryRun,
    allowFailure: true,
    logger: log,
  });

  bootstrapMacos({ domain, plistPath, dryRun, log });

  log.info(`${dryRun ? '[dry-run] ' : ''}已加载 LaunchAgent：${MACOS_LABEL}`);
  return {
    platform: 'darwin',
    method: 'launchd',
    path: plistPath,
    plistPath,
    label: MACOS_LABEL,
    loaded: dryRunState(dryRun, true),
    dryRun,
  };
}

function bootoutMacos({ domain, plistPath, dryRun, log }) {
  const bootout = execute('launchctl', ['bootout', domain, plistPath], {
    dryRun,
    allowFailure: true,
    logger: log,
  });
  if (!dryRun && bootout.status !== 0) {
    execute('launchctl', ['unload', plistPath], {
      allowFailure: true,
      logger: log,
    });
  }
}

function removeMacosPlist({ plistPath, dryRun, log }) {
  if (!fs.existsSync(plistPath)) {
    log.info(`未找到 LaunchAgent：${plistPath}`);
    return false;
  }
  if (dryRun) {
    log.info(`[dry-run] 删除 ${plistPath}`);
    return false;
  }
  fs.rmSync(plistPath, { force: true });
  log.info(`已删除 LaunchAgent：${plistPath}`);
  return true;
}

async function uninstallMacos({ root, log, dryRun }) {
  const plistPath = macosPlistPath();
  const domain = `gui/${currentUid()}`;

  const existingRoot = readPlistRoot(plistPath);
  if (root && existingRoot && !sameRoot(existingRoot, root)) {
    log.warn(`跳过卸载：LaunchAgent 属于其他安装根（${existingRoot}）`);
    return {
      platform: 'darwin',
      method: 'launchd',
      path: plistPath,
      plistPath,
      removed: false,
      skipped: 'other-root',
      existingRoot,
      dryRun,
    };
  }

  bootoutMacos({ domain, plistPath, dryRun, log });
  const removed = removeMacosPlist({ plistPath, dryRun, log });

  log.info(`${dryRun ? '[dry-run] ' : ''}已卸载 LaunchAgent 服务`);
  return {
    platform: 'darwin',
    method: 'launchd',
    path: plistPath,
    plistPath,
    removed,
    dryRun,
  };
}

function parseLaunchctlPrint(output) {
  const stateMatch = output.match(/state = ([^\n]+)/);
  const pidMatch = output.match(/pid = (\d+)/);
  return {
    state: stateMatch ? stateMatch[1].trim() : 'unknown',
    pid: pidMatch ? Number(pidMatch[1]) : null,
  };
}

function queryMacosListed(log) {
  const listed = execute('launchctl', ['list', MACOS_LABEL], {
    allowFailure: true,
    logger: log,
  });
  if (listed.status === 0) return { loaded: true, state: 'loaded', pid: null };
  return { loaded: false, state: 'unknown', pid: null };
}

function queryMacosStatus(log) {
  const domain = `gui/${currentUid()}`;
  const printed = execute('launchctl', ['print', `${domain}/${MACOS_LABEL}`], {
    allowFailure: true,
    logger: log,
  });
  if (printed.status === 0) {
    return { loaded: true, ...parseLaunchctlPrint(printed.stdout || '') };
  }
  return queryMacosListed(log);
}

async function statusMacos({ log, dryRun }) {
  const plistPath = macosPlistPath();
  const installed = fs.existsSync(plistPath);

  if (dryRun) {
    log.info(`[dry-run] LaunchAgent：${plistPath}（${installed ? '存在' : '不存在'}）`);
    return {
      platform: 'darwin',
      method: 'launchd',
      path: plistPath,
      plistPath,
      label: MACOS_LABEL,
      installed,
      loaded: null,
      dryRun,
    };
  }

  const status = queryMacosStatus(log);

  log.info(`LaunchAgent 文件：${plistPath}（${installed ? '存在' : '不存在'}）`);
  log.info(`加载状态：${status.loaded ? '已加载' : '未加载'}（${status.state}）`);
  if (status.pid) log.info(`进程 PID：${status.pid}`);

  return {
    platform: 'darwin',
    method: 'launchd',
    path: plistPath,
    plistPath,
    label: MACOS_LABEL,
    installed,
    loaded: status.loaded,
    state: status.state,
    pid: status.pid,
    dryRun,
  };
}

// ---------------------------------------------------------------------------
// Windows / 登录计划任务
// ---------------------------------------------------------------------------

function windowsTaskCommand(nodePath, launcherPath) {
  // 含空格的路径用双引号包住；Windows 路径不能包含双引号，无需再转义。
  return `"${nodePath}" "${launcherPath}" serve`;
}

function queryWindowsTaskRoot({ log }) {
  const existing = execute(
    'schtasks',
    ['/query', '/tn', WINDOWS_TASK_NAME, '/fo', 'LIST', '/v'],
    { allowFailure: true, dryRun: false, logger: log },
  );
  if (existing && existing.status === 0) return windowsTaskRoot(existing.stdout || '');
  return undefined;
}

function createWindowsTask({ taskCommand, dryRun, log }) {
  const args = [
    '/create',
    '/tn',
    WINDOWS_TASK_NAME,
    '/sc',
    'onlogon',
    '/tr',
    taskCommand,
    '/f',
  ];

  try {
    execute('schtasks', args, { dryRun, logger: log });
  } catch (error) {
    throw new Error(
      `${error.message}\n` +
        `请以管理员身份打开 PowerShell 手动执行：\n` +
        `  schtasks /create /tn ${WINDOWS_TASK_NAME} /sc onlogon /tr "${taskCommand}" /f`,
    );
  }
}

async function installWindows({ root, nodePath, log, dryRun }) {
  const launcherPath = launcherPathFor(root);
  const taskCommand = windowsTaskCommand(nodePath, launcherPath);
  const existingRoot = queryWindowsTaskRoot({ log });
  if (existingRoot && !sameRoot(existingRoot, root)) {
    log.warn(`已存在指向其他安装根的计划任务：${WINDOWS_TASK_NAME}`);
    log.warn(`  现有安装根：${existingRoot}`);
    log.warn(`  本次安装根：${root}`);
    log.warn('已跳过自启注册；本次安装可继续用 asg start（pid supervisor）启动。');
    return {
      platform: 'win32',
      method: 'schtasks',
      path: launcherPath,
      launcherPath,
      taskName: WINDOWS_TASK_NAME,
      registered: false,
      skipped: 'other-root',
      existingRoot,
      dryRun,
    };
  }

  createWindowsTask({ taskCommand, dryRun, log });

  log.info(`${dryRun ? '[dry-run] ' : ''}已注册登录计划任务：${WINDOWS_TASK_NAME}`);
  log.info(`任务命令：${taskCommand}`);
  return {
    platform: 'win32',
    method: 'schtasks',
    path: launcherPath,
    launcherPath,
    taskName: WINDOWS_TASK_NAME,
    taskCommand,
    registered: dryRunState(dryRun, true),
    dryRun,
  };
}

function windowsDeleteError(detail) {
  return (
    `删除计划任务失败${detail ? `：${detail}` : ''}\n` +
    `请以管理员身份打开 PowerShell 手动执行：\n  schtasks /delete /tn ${WINDOWS_TASK_NAME} /f`
  );
}

function deleteWindowsTask({ log }) {
  const query = execute('schtasks', ['/query', '/tn', WINDOWS_TASK_NAME], {
    allowFailure: true,
    logger: log,
  });
  if (query.status !== 0) {
    log.info(`计划任务未注册：${WINDOWS_TASK_NAME}`);
    return false;
  }

  const deleted = execute('schtasks', ['/delete', '/tn', WINDOWS_TASK_NAME, '/f'], {
    allowFailure: true,
    logger: log,
  });
  if (deleted.status !== 0) {
    const detail = (deleted.stderr || deleted.stdout || '').trim();
    throw new Error(windowsDeleteError(detail));
  }

  log.info(`已删除登录计划任务：${WINDOWS_TASK_NAME}`);
  return true;
}

async function uninstallWindows({ root, log, dryRun }) {
  if (!dryRun) {
    const existingRoot = queryWindowsTaskRoot({ log });
    if (root && existingRoot && !sameRoot(existingRoot, root)) {
      log.warn(`跳过卸载：计划任务属于其他安装根（${existingRoot}）`);
      return {
        platform: 'win32',
        method: 'schtasks',
        taskName: WINDOWS_TASK_NAME,
        removed: false,
        skipped: 'other-root',
        existingRoot,
        dryRun,
      };
    }
  }

  if (dryRun) {
    log.info(`[dry-run] schtasks /delete /tn ${WINDOWS_TASK_NAME} /f`);
    return {
      platform: 'win32',
      method: 'schtasks',
      taskName: WINDOWS_TASK_NAME,
      removed: false,
      dryRun,
    };
  }

  const removed = deleteWindowsTask({ log });
  return {
    platform: 'win32',
    method: 'schtasks',
    taskName: WINDOWS_TASK_NAME,
    removed,
    dryRun,
  };
}

async function statusWindows({ log, dryRun }) {
  if (dryRun) {
    log.info(`[dry-run] schtasks /query /tn ${WINDOWS_TASK_NAME}`);
    return {
      platform: 'win32',
      method: 'schtasks',
      taskName: WINDOWS_TASK_NAME,
      installed: null,
      dryRun,
    };
  }

  const result = execute(
    'schtasks',
    ['/query', '/tn', WINDOWS_TASK_NAME, '/fo', 'LIST'],
    { allowFailure: true, logger: log },
  );
  const installed = result.status === 0;

  log.info(`计划任务：${WINDOWS_TASK_NAME}（${installed ? '已注册' : '未注册'}）`);
  if (installed && result.stdout) {
    const statusLine = result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => /^(Status|状态)[:：]/i.test(line));
    if (statusLine) log.info(statusLine);
  }

  return {
    platform: 'win32',
    method: 'schtasks',
    taskName: WINDOWS_TASK_NAME,
    installed,
    dryRun,
  };
}

// ---------------------------------------------------------------------------
// 对外接口
// ---------------------------------------------------------------------------

export async function installService({
  root,
  platform,
  nodePath,
  logger,
  dryRun = false,
} = {}) {
  const log = createLogger(logger);
  const target = normalizePlatform(platform);
  const resolvedRoot = resolveRoot(root);
  const resolvedNode = resolveNodePath(nodePath, log);

  if (target === 'linux') {
    return installLinux({ root: resolvedRoot, nodePath: resolvedNode, log, dryRun });
  }
  if (target === 'darwin') {
    return installMacos({ root: resolvedRoot, nodePath: resolvedNode, log, dryRun });
  }
  return installWindows({ root: resolvedRoot, nodePath: resolvedNode, log, dryRun });
}

export async function uninstallService({ root, platform, logger, dryRun = false } = {}) {
  const log = createLogger(logger);
  const target = normalizePlatform(platform);

  if (target === 'linux') return uninstallLinux({ root, log, dryRun });
  if (target === 'darwin') return uninstallMacos({ root, log, dryRun });
  return uninstallWindows({ root, log, dryRun });
}

export async function serviceStatus({ platform, logger, dryRun = false } = {}) {
  const log = createLogger(logger);
  const target = normalizePlatform(platform);

  if (target === 'linux') return statusLinux({ log, dryRun });
  if (target === 'darwin') return statusMacos({ log, dryRun });
  return statusWindows({ log, dryRun });
}
