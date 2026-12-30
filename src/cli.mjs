import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const isWin = process.platform === 'win32';
const entry = fileURLToPath(new URL('../node_modules/@deepseek-ai/dsh/lib/bin.js', import.meta.url));
const MAX_CAPTURE_BYTES = 8 * 1024 * 1024;

// 不向 DSH 传递其他服务的凭据、Node 注入参数或外部权限配置。
function childEnv(mode, needsKey) {
  const env = {
    DSH_HOME: path.join(homedir(), '.deepseek-mcp'),
    DSH_PERMISSION_MODE: mode,
  };
  for (const key of ['PATH', 'PATHEXT', 'SystemRoot', 'WINDIR', 'ComSpec', 'HOME', 'USERPROFILE',
    'LOCALAPPDATA', 'APPDATA', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'ProgramFiles']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  if (needsKey && process.env.DEEPSEEK_API_KEY) env.DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY;
  return env;
}

const TASKKILL_PATH = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');

function waitExit(proc, ms) {
  return new Promise((resolve) => {
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
      resolve(true);
      return;
    }
    const timer = setTimeout(() => resolve(false), ms);
    const settle = () => {
      clearTimeout(timer);
      resolve(true);
    };
    proc.once('close', settle);
    proc.once('error', settle);
  });
}

function killTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ ok: true, note: undefined });
  }

  if (isWin && child.pid) {
    return new Promise((resolve) => {
      let settled = false;
      let degraded = false;
      let graceTimer = null;

      const done = (result) => {
        if (settled) return;
        settled = true;
        if (graceTimer) clearTimeout(graceTimer);
        resolve(result);
      };

      const childGone = () => child.exitCode !== null || child.signalCode !== null;

      // 降级：最多一次，且只在确认 taskkill 不在运行时才会真正动 child
      const degrade = (note, { killChild = true } = {}) => {
        if (degraded) return;
        degraded = true;
        if (killChild && !childGone()) {
          try {
            child.kill();
          } catch {
            /* 已退出 */
          }
        }
        done({ ok: false, note });
      };

      let killer;
      try {
        killer = spawn(TASKKILL_PATH, ['/pid', String(child.pid), '/t', '/f'], {
          windowsHide: true,
          stdio: 'ignore',
          cwd: process.env.SystemRoot || process.env.windir || undefined,
        });
      } catch (error) {
        // taskkill 根本没起来，确定没人在跑，可以安全降级
        degrade(`taskkill 启动失败（${error.message}），已退化为结束直接子进程，孙进程可能残留`);
        return;
      }

      /** 确保 taskkill 已退出；返回 true=已确认退出 */
      const ensureTaskkillGone = async () => {
        if (killer.exitCode !== null || killer.signalCode !== null) return true;
        try {
          killer.kill();
        } catch {
          /* 可能已退出 */
        }
        return waitExit(killer, 2_000);
      };

      /**
       * 统一失败处理：只有确认 taskkill 已退出（或从未运行）才降级。
       * 迟到的回调会因 settled/degraded 直接返回。
       */
      const onFailure = async (note) => {
        if (settled || degraded) return;
        const gone = await ensureTaskkillGone();
        if (settled || degraded) return;
        if (!gone) {
          degrade(`${note}；且无法确认 taskkill 已退出，未执行降级终止，孙进程状态不确定`, { killChild: false });
          return;
        }
        if (childGone()) {
          done({ ok: false, note: `${note}；直接子进程已退出，但无法确认孙进程是否结束` });
          return;
        }
        degrade(`${note}；已退化为结束直接子进程，孙进程可能残留`);
      };

      graceTimer = setTimeout(() => {
        graceTimer = null;
        void onFailure('taskkill 超时未返回');
      }, 5_000);
      if (typeof graceTimer.unref === 'function') graceTimer.unref();

      killer.on('error', () => {
        void onFailure('taskkill 执行出错');
      });

      killer.on('close', (code) => {
        if (settled || degraded) return;
        if (code === 0) {
          done({ ok: true, note: undefined });
          return;
        }
        // close 说明它已经退出，onFailure 里会立刻确认到“已退出”
        void onFailure(`taskkill 退出码 ${code}`);
      });
    });
  }

  // POSIX 子进程使用独立进程组。
  try {
    process.kill(-child.pid, 'SIGKILL');
    return Promise.resolve({ ok: true });
  } catch {
    return Promise.resolve({ ok: false });
  }
}

// binary 仅供离线测试注入，MCP 参数不能选择入口或附加 CLI 标志。
export function runCli({ args, input, cwd, mode = 'read-only', timeoutMs, signal }, binary = entry) {
  if (signal?.aborted) return Promise.resolve({ status: 'cancelled' });
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [binary, ...args], {
      cwd, env: childEnv(mode, input !== undefined),
      shell: false, windowsHide: true, detached: !isWin,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const chunks = [];
    let size = 0;
    let termination;
    let fallback;
    let settled = false;
    const timer = setTimeout(() => stop('timeout'), timeoutMs);
    const cancel = () => stop('cancelled');
    signal?.addEventListener('abort', cancel, { once: true });

    function stop(status) {
      if (settled || termination) return;
      termination = killTree(child).then(({ ok }) => ({ status, cleanup_confirmed: ok }));
      fallback = setTimeout(() => {
        child.stdin.destroy();
        child.stdout.destroy();
        child.unref();
        finish(null);
      }, 8000);
    }

    function finish(code, failed = false) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(fallback);
      signal?.removeEventListener('abort', cancel);
      resolve(termination ?? (failed ? { status: 'spawn_error' }
        : { code, stdout: Buffer.concat(chunks).toString('utf8') }));
    }

    child.stdout.on('data', (buf) => {
      if (termination) return;
      size += buf.length;
      if (size > MAX_CAPTURE_BYTES) stop('output_limit');
      else chunks.push(buf);
    });
    child.on('error', () => finish(null, true));
    child.on('close', (code) => finish(code));
    child.stdin.on('error', () => {}); // 子进程提前退出时可能 EPIPE
    child.stdin.end(input, 'utf8');
  });
}
