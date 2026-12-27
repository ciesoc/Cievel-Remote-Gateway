import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const CANDIDATE_NAMES = {
  frpc: process.platform === 'win32'
    ? ['frpc.exe', 'frpc_windows_amd64.exe', 'natfrp_frpc.exe']
    : ['frpc', 'frpc_linux_amd64', 'natfrp_frpc'],
  cloudflared: process.platform === 'win32' ? ['cloudflared.exe'] : ['cloudflared'],
  ngrok: process.platform === 'win32' ? ['ngrok.exe'] : ['ngrok'],
};

function extraSearchDirs() {
  const dirs = [];
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const pfx86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const local = process.env.LOCALAPPDATA || '';
    const appData = process.env.APPDATA || '';
    const home = process.env.USERPROFILE || '';
    dirs.push(
      path.join(pfx86, 'cloudflared'),
      path.join(pf, 'cloudflared'),
      path.join(local, 'Microsoft', 'WinGet', 'Links'),
      path.join(home, 'scoop', 'shims'),
      path.join(appData, 'SakuraFrpService'),
      path.join(pf, 'SakuraFrpLauncher'),
      path.join(pfx86, 'SakuraFrpLauncher'),
      path.join(local, 'Programs', 'ngrok'),
      path.join(home, 'bin')
    );
  } else {
    const home = process.env.HOME || '';
    dirs.push('/usr/local/bin', '/usr/bin', '/snap/bin', path.join(home, '.local', 'bin'), path.join(home, 'bin'));
  }
  return dirs;
}

function isExecutableFile(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (process.platform !== 'win32') {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function isDirectory(targetPath) {
  try {
    return fs.statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

export function detectBinary(engine, configuredPath = '') {
  const trimmed = String(configuredPath || '').trim();
  const names = CANDIDATE_NAMES[engine] || [];

  if (trimmed) {
    if (isExecutableFile(trimmed)) {
      return { found: true, path: trimmed, dir: path.dirname(trimmed), source: 'configured' };
    }
    if (isDirectory(trimmed)) {
      for (const name of names) {
        const candidate = path.join(trimmed, name);
        if (isExecutableFile(candidate)) {
          return { found: true, path: candidate, dir: trimmed, source: 'configured-dir' };
        }
      }
      return {
        found: false,
        path: trimmed,
        dir: trimmed,
        source: 'configured-dir',
        error: `目录中未找到 ${names.join(' / ') || engine}`,
      };
    }
    return {
      found: false,
      path: trimmed,
      dir: '',
      source: 'configured',
      error: '指定的路径不存在或不可执行',
    };
  }

  if (names.length === 0) {
    return { found: false, path: '', dir: '', source: 'unknown' };
  }

  const pathEnv = process.env.PATH || '';
  const sep = process.platform === 'win32' ? ';' : ':';
  const searchDirs = [...pathEnv.split(sep).filter(Boolean), ...extraSearchDirs()];

  for (const dir of searchDirs) {
    for (const name of names) {
      const full = path.join(dir, name);
      if (isExecutableFile(full)) {
        return { found: true, path: full, dir, source: 'auto' };
      }
    }
  }
  return { found: false, path: '', dir: '', source: 'auto' };
}

export async function probeBinaryVersion(binaryPath, engine) {
  if (!binaryPath || !isExecutableFile(binaryPath)) {
    return { ok: false, version: '', error: '可执行文件不存在' };
  }
  const args = engine === 'cloudflared' ? ['--version'] : engine === 'ngrok' ? ['version'] : ['-v'];
  try {
    const { stdout, stderr } = await execFileAsync(binaryPath, args, {
      timeout: 4000,
      windowsHide: true,
    });
    const text = `${stdout || ''}\n${stderr || ''}`.trim().split(/\r?\n/)[0] || '';
    return { ok: true, version: text.slice(0, 120) };
  } catch (err) {
    return { ok: false, version: '', error: err.message };
  }
}

export function detectAllBinaries(providerList = []) {
  const list = Array.isArray(providerList) ? providerList : Object.values(providerList || {});
  const byId = {};
  for (const p of list) {
    if (!p) continue;
    if (p.type === 'sakurafrp') byId[p.id] = detectBinary('frpc', p.config?.binaryPath || '');
    if (p.type === 'cloudflare') byId[p.id] = detectBinary('cloudflared', p.config?.binaryPath || '');
  }
  return {
    frpc: detectBinary('frpc', ''),
    cloudflared: detectBinary('cloudflared', ''),
    ngrok: detectBinary('ngrok', ''),
    byProvider: byId,
  };
}
