// Shared Material Design 3 UI helpers (ripple, snackbar, escape, formatting).

export function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function initRipple() {
  document.addEventListener('pointerdown', (e) => {
    const host = e.target.closest('.m3-ripple-host, .m3-btn, .m3-icon-btn, .m3-fab, .m3-chip, .m3-segmented-btn');
    if (!host || host.disabled) return;
    const rect = host.getBoundingClientRect();
    const size = Math.max(rect.width, rect.height) * 2.1;
    const wave = document.createElement('span');
    wave.className = 'm3-ripple-wave';
    wave.style.width = `${size}px`;
    wave.style.height = `${size}px`;
    wave.style.left = `${e.clientX - rect.left - size / 2}px`;
    wave.style.top = `${e.clientY - rect.top - size / 2}px`;
    host.appendChild(wave);
    wave.addEventListener('animationend', () => wave.remove(), { once: true });
    setTimeout(() => wave.remove(), 600);
  });
}

export function showSnackbar(message, { actionLabel = '', onAction = null, duration = 3600 } = {}) {
  const host = document.getElementById('snackbar-host');
  if (!host) return;
  // Keep at most 2 snackbars stacked cleanly
  while (host.children.length >= 2) {
    host.firstElementChild.remove();
  }
  const el = document.createElement('div');
  el.className = 'm3-snackbar';
  el.innerHTML = `<span>${esc(message)}</span>`;
  if (actionLabel && typeof onAction === 'function') {
    const btn = document.createElement('button');
    btn.className = 'm3-snackbar-action';
    btn.type = 'button';
    btn.textContent = actionLabel;
    btn.addEventListener('click', () => {
      onAction();
      el.remove();
    });
    el.appendChild(btn);
  }
  host.appendChild(el);
  setTimeout(() => {
    el.style.transition = 'opacity 180ms ease, transform 180ms ease';
    el.style.opacity = '0';
    el.style.transform = 'translateY(8px)';
    setTimeout(() => el.remove(), 200);
  }, duration);
}

export async function copyText(text, label = '已复制到剪贴板') {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    showSnackbar(`${label}: ${text.length > 42 ? `${text.slice(0, 42)}…` : text}`);
  } catch {
    showSnackbar('复制失败，请手动选中复制');
  }
}

export function formatDuration(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  if (s === 0) return '永久';
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (d > 0) return h > 0 ? `${d}天 ${h}小时` : `${d}天`;
  if (h > 0) return m > 0 ? `${h}小时 ${m}分` : `${h}小时`;
  if (m > 0) return `${m}分 ${rem}秒`;
  return `${rem}秒`;
}

export function formatCountdown(isoTime) {
  if (!isoTime) return '永久有效';
  const ms = Date.parse(isoTime) - Date.now();
  if (!Number.isFinite(ms)) return '未知';
  if (ms <= 0) return '即将续租';
  return formatDuration(ms / 1000);
}

export function formatClock(isoTime) {
  if (!isoTime) return '--:--:--';
  const d = new Date(isoTime);
  if (Number.isNaN(d.getTime())) return '--:--:--';
  return d.toLocaleTimeString('zh-CN', { hour12: false });
}

export function formatDateTime(isoTime) {
  if (!isoTime) return '—';
  const d = new Date(isoTime);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('zh-CN', { hour12: false });
}

export function statusMeta(status) {
  switch (status) {
    case 'active':
      return { label: '运行中', badgeClass: 'm3-badge-success' };
    case 'partial':
      return { label: '部分生效', badgeClass: 'm3-badge-warning' };
    case 'pending':
      return { label: '等待网关', badgeClass: 'm3-badge-warning' };
    case 'conflict':
      return { label: '端口冲突', badgeClass: 'm3-badge-error' };
    case 'error':
      return { label: '启动失败', badgeClass: 'm3-badge-error' };
    case 'stopped':
    default:
      return { label: '已停止', badgeClass: 'm3-badge-neutral' };
  }
}

export function protoBadgeClass(proto) {
  const p = String(proto || '').toUpperCase();
  if (p === 'TCP') return 'tcp';
  if (p === 'UDP') return 'udp';
  return 'both';
}

export function protoLabel(proto) {
  const p = String(proto || '').toUpperCase();
  return p === 'BOTH' ? 'TCP+UDP' : p;
}

export function logLevelMeta(level) {
  switch (level) {
    case 'success':
      return { label: '成功', cls: 'm3-badge-success' };
    case 'warn':
      return { label: '警告', cls: 'm3-badge-warning' };
    case 'error':
      return { label: '错误', cls: 'm3-badge-error' };
    case 'info':
    default:
      return { label: '信息', cls: 'm3-badge-primary' };
  }
}

export function downloadJson(filename, data) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
