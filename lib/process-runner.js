import { spawn, execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';

const MAX_LINES = 160;
const PUBLIC_URL_RE = /(https?:\/\/[a-z0-9.-]+\.(?:trycloudflare\.com|ngrok-free\.app|ngrok\.app|ngrok\.io|natfrp\.cloud|sakurafrp\.com)(?::\d+)?)/i;
const FRP_REMOTE_RE = /(?:映射启动成功|start proxy success|远程地址[：:]\s*|连接地址[：:]\s*)([a-z0-9.-]+:\d{2,5})/i;

export class ProcessRunner extends EventEmitter {
  constructor(logger) {
    super();
    this.logger = logger;
    this.procs = new Map(); // tunnelId -> { child, startedAt, lines, publicUrl, stopping, exitCode, lastError, pid }
  }

  getInfo(tunnelId) {
    const entry = this.procs.get(tunnelId);
    if (!entry) return null;
    return {
      running: Boolean(entry.child && entry.child.exitCode === null && !entry.stopping),
      pid: entry.pid || null,
      startedAt: entry.startedAt,
      publicUrl: entry.publicUrl || '',
      exitCode: entry.exitCode,
      lastError: entry.lastError || '',
      recentLogs: entry.lines.slice(-60),
    };
  }

  isRunning(tunnelId) {
    const entry = this.procs.get(tunnelId);
    return Boolean(entry && entry.child && entry.child.exitCode === null && !entry.stopping);
  }

  _appendLine(tunnelId, tunnelName, stream, line) {
    const entry = this.procs.get(tunnelId);
    if (!entry) return;
    const text = String(line || '').trim();
    if (!text) return;

    const item = { time: new Date().toISOString(), stream, text: text.slice(0, 500) };
    entry.lines.push(item);
    if (entry.lines.length > MAX_LINES) {
      entry.lines.splice(0, entry.lines.length - MAX_LINES);
    }

    const urlMatch = text.match(PUBLIC_URL_RE);
    if (urlMatch && !entry.publicUrl) {
      entry.publicUrl = urlMatch[1];
      this.logger.success('tunnel', `「${tunnelName}」已获取公网入口: ${entry.publicUrl}`);
      this.emit('update', { tunnelId, publicUrl: entry.publicUrl });
    } else {
      const frpMatch = text.match(FRP_REMOTE_RE);
      if (frpMatch && !entry.publicUrl) {
        entry.publicUrl = frpMatch[1];
        this.emit('update', { tunnelId, publicUrl: entry.publicUrl });
      }
    }

    if (/error|failed|fatal|unauthorized|invalid token|拒绝|失败/i.test(text) && stream === 'stderr') {
      entry.lastError = text.slice(0, 220);
    }

    this.emit('output', { tunnelId, item });
  }

  start({ tunnelId, tunnelName, command, args = [], cwd, env = {} }) {
    if (this.isRunning(tunnelId)) {
      return this.getInfo(tunnelId);
    }

    const entry = {
      child: null,
      pid: null,
      startedAt: new Date().toISOString(),
      lines: [],
      publicUrl: '',
      stopping: false,
      exitCode: null,
      lastError: '',
    };
    this.procs.set(tunnelId, entry);

    let child;
    try {
      child = spawn(command, args, {
        cwd: cwd || undefined,
        env: { ...process.env, ...env },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      entry.exitCode = -1;
      entry.lastError = err.message;
      throw err;
    }

    entry.child = child;
    entry.pid = child.pid || null;

    const attachPipe = (readable, stream) => {
      let buffer = '';
      readable.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        const parts = buffer.split(/\r?\n/);
        buffer = parts.pop() || '';
        for (const line of parts) {
          this._appendLine(tunnelId, tunnelName, stream, line);
        }
      });
      readable.on('end', () => {
        if (buffer.trim()) {
          this._appendLine(tunnelId, tunnelName, stream, buffer);
        }
      });
    };

    attachPipe(child.stdout, 'stdout');
    attachPipe(child.stderr, 'stderr');

    child.on('error', (err) => {
      entry.lastError = err.message;
      entry.exitCode = -1;
      this.logger.error('tunnel', `「${tunnelName}」进程启动错误: ${err.message}`);
      this.emit('exit', { tunnelId, code: -1, error: err.message, expected: entry.stopping });
    });

    child.on('close', (code) => {
      entry.exitCode = code ?? 0;
      const expected = entry.stopping;
      entry.child = null;
      if (!expected) {
        if (code === 0) {
          this.logger.info('tunnel', `「${tunnelName}」进程已退出 (code 0)`);
        } else {
          this.logger.error('tunnel', `「${tunnelName}」异常退出 (code ${code})${entry.lastError ? `: ${entry.lastError}` : ''}`);
        }
      }
      this.emit('exit', { tunnelId, code: entry.exitCode, error: entry.lastError, expected });
    });

    return this.getInfo(tunnelId);
  }

  async stop(tunnelId) {
    const entry = this.procs.get(tunnelId);
    if (!entry || !entry.child) return false;
    entry.stopping = true;
    const child = entry.child;

    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        finish();
      }, 3000);
      timer.unref?.();

      child.once('close', () => {
        clearTimeout(timer);
        finish();
      });

      if (process.platform === 'win32' && child.pid) {
        execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {
          try {
            child.kill();
          } catch {
            // ignore
          }
        });
      } else {
        try {
          child.kill('SIGTERM');
        } catch {
          finish();
        }
      }
    });

    return true;
  }

  async stopAll() {
    const ids = Array.from(this.procs.keys()).filter((id) => this.isRunning(id));
    await Promise.all(ids.map((id) => this.stop(id)));
  }

  clearLogs(tunnelId) {
    const entry = this.procs.get(tunnelId);
    if (entry) entry.lines = [];
  }
}

export function splitCommandArgs(template, configPath) {
  const raw = String(template || '{config}').replace(/\{config\}/g, configPath);
  const args = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match;
  while ((match = re.exec(raw)) !== null) {
    args.push(match[1] ?? match[2] ?? match[3]);
  }
  return args;
}
