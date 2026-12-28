import { api, connectEvents } from './api-client.js';
import { applyM3Theme, SEED_PRESETS, resolveIsDark } from './m3-theme.js';
import { icon } from './m3-icons.js';
import { PRESET_CATEGORIES, SERVICE_PRESETS } from './presets.js';
import { buildTopologyModel, renderTopologySvg, renderNodeInspector } from './topology.js';
import {
  esc,
  initRipple,
  showSnackbar,
  copyText,
  formatDuration,
  formatCountdown,
  formatClock,
  formatDateTime,
  statusMeta,
  protoBadgeClass,
  protoLabel,
  logLevelMeta,
  downloadJson,
} from './m3-ui.js';

const NAV_ITEMS = [
  { id: 'overview', label: '概览', icon: 'dashboard' },
  { id: 'groups', label: '隧道组', icon: 'folder' },
  { id: 'topology', label: '拓扑图', icon: 'topology' },
  { id: 'providers', label: '供应商', icon: 'hub' },
  { id: 'presets', label: '预设', icon: 'apps' },
  { id: 'settings', label: '设置日志', icon: 'tune' },
];

const LEASE_OPTIONS = [
  { label: '永久', value: 0 },
  { label: '1 小时', value: 3600 },
  { label: '6 小时', value: 21600 },
  { label: '24 小时', value: 86400 },
  { label: '7 天', value: 604800 },
];

const GROUP_COLORS = ['#0061A4', '#4355B9', '#006A6A', '#6750A4', '#1B6D38', '#8F4E00', '#B3261E', '#984061'];

const ui = {
  state: null,
  route: 'overview',
  providerSubView: 'list', // list | upnp-panel
  settingsTab: 'appearance',
  tunnelSearch: '',
  tunnelFilter: 'all',
  gatewaySearch: '',
  gatewayFilter: 'all',
  presetCategory: 'all',
  logs: [],
  logFilter: 'all',
  logSearch: '',
  sseStatus: 'connecting',
  detailTunnelId: null,
  busyIds: new Set(),
  manualUrlDraft: '',
  exportIncludeSecrets: false,
  themeAppliedOnce: false,
  // Topology state
  topoGroupFilter: 'all',
  topoSelectedKey: '',
  topoAnimate: true,
  topoZoom: 1,
};

const $ = (id) => document.getElementById(id);
const desktop = window.cievelDesktop || null;

function routeLabel(id) {
  return NAV_ITEMS.find((n) => n.id === id)?.label || '概览';
}

function getCurrentSettings() {
  return ui.state?.settings || { themeMode: 'system', seedColor: '#0061A4', defaultLeaseDuration: 86400 };
}

function updateTheme(settings, localOnly = false) {
  const { isDark } = applyM3Theme({
    seedColor: settings.seedColor || '#0061A4',
    themeMode: settings.themeMode || 'system',
  });
  const btn = $('theme-toggle-btn');
  if (btn) {
    btn.innerHTML = icon(isDark ? 'light_mode' : 'dark_mode', 20);
    btn.title = isDark ? '切换为浅色模式' : '切换为深色模式';
  }
  if (!localOnly) ui.themeAppliedOnce = true;
}

function openExternalUrl(url) {
  if (!url) return;
  if (desktop?.isDesktop) desktop.openExternal(url);
  else window.open(url, '_blank', 'noopener,noreferrer');
}

function setupFramelessTitleBar() {
  if (!desktop?.isDesktop) return;
  document.documentElement.classList.add('desktop-frameless');
  $('win-titlebar').classList.remove('hidden');

  const syncMaxIcon = (isMax) => {
    $('win-max-btn').innerHTML = icon(isMax ? 'win_restore' : 'win_max', 14);
    $('win-max-btn').title = isMax ? '还原窗口' : '最大化';
  };
  $('win-min-btn').innerHTML = icon('win_min', 14);
  $('win-min-btn').title = '最小化';
  $('win-close-btn').innerHTML = icon('win_close', 14);
  $('win-close-btn').title = '关闭';

  desktop.isMaximized().then(syncMaxIcon).catch(() => syncMaxIcon(false));
  desktop.onMaximizedChange(syncMaxIcon);

  $('win-min-btn').addEventListener('click', () => desktop.minimize());
  $('win-max-btn').addEventListener('click', () => desktop.toggleMaximize());
  $('win-close-btn').addEventListener('click', () => desktop.close());
  $('win-titlebar-drag').addEventListener('dblclick', () => desktop.toggleMaximize());
}

function providerBadge(tunnel) {
  if (tunnel.providerType === 'relay') return `<span class="m3-badge m3-badge-secondary">${icon('hub', 12)}${esc(tunnel.providerName)} · 公网中转</span>`;
  if (tunnel.mode === 'config') {
    return `<span class="m3-badge m3-badge-tertiary">${icon('description', 12)}配置文件 · ${esc(tunnel.configEngine)}</span>`;
  }
  if (tunnel.providerType === 'upnp') return `<span class="m3-badge m3-badge-primary">${icon('router', 12)}${esc(tunnel.providerName || 'UPnP')}</span>`;
  if (tunnel.providerType === 'sakurafrp') return `<span class="m3-badge m3-badge-warning">${icon('hub', 12)}${esc(tunnel.providerName || 'SakuraFRP')}</span>`;
  if (tunnel.providerType === 'cloudflare') return `<span class="m3-badge m3-badge-secondary">${icon('cloud', 12)}${esc(tunnel.providerName || 'Cloudflare')}</span>`;
  return `<span class="m3-badge m3-badge-neutral">${esc(tunnel.providerName || '供应商')}</span>`;
}

function tunnelEndpointText(t) {
  if (t.providerType === 'relay') return t.runtime.publicUrl || `未监听 :${t.externalPort}`;
  if (t.mode === 'provider' && t.providerType === 'upnp') {
    return t.runtime.publicUrl || `路由器 :${t.externalPort}`;
  }
  if (t.runtime.publicUrl) return t.runtime.publicUrl;
  if (t.providerType === 'sakurafrp') return t.remoteAddress || `隧道 #${t.remoteTunnelId}`;
  if (t.providerType === 'cloudflare') return t.hostname || (t.cfMode === 'quick' ? 'TryCloudflare 临时域名' : 'Zero Trust Token');
  return t.configMeta?.serverAddr ? `${t.configMeta.serverAddr}:${t.configMeta.remotePort || t.configMeta.serverPort || ''}` : t.configPath ? t.configPath.split(/[\\/]/).pop() : t.configEngine;
}

function tunnelTargetText(t) {
  if (t.mode === 'provider' && t.providerType === 'cloudflare' && t.cfMode === 'quick') return t.localUrl || '—';
  if (t.internalClient && t.internalPort) return `${t.internalClient}:${t.internalPort}`;
  if (t.internalPort) return `:${t.internalPort}`;
  return t.mode === 'config' ? t.configEngine : '远端托管';
}

function renderNav() {
  const activeCount = ui.state?.summary?.activeTunnels || 0;
  const pill = $('win-titlebar-status');
  if (pill) pill.textContent = activeCount > 0 ? `${activeCount} 条运行中` : '';

  $('rail-items').innerHTML = NAV_ITEMS.map((item) => {
    const active = ui.route === item.id;
    const badge = item.id === 'groups' && activeCount > 0 ? `<span class="rail-badge tabular">${activeCount}</span>` : '';
    return `
      <button class="rail-item ${active ? 'active' : ''}" data-nav="${item.id}" type="button">
        <span class="rail-pill">${icon(item.icon, 22)}${badge}</span>
        <span>${item.label}</span>
      </button>
    `;
  }).join('');

  $('bottom-nav').innerHTML = NAV_ITEMS.map((item) => {
    const active = ui.route === item.id;
    return `
      <button class="bottom-nav-item ${active ? 'active' : ''}" data-nav="${item.id}" type="button">
        <span class="rail-pill">${icon(item.icon, 20)}</span>
        <span>${item.label}</span>
      </button>
    `;
  }).join('');

  $('topbar-subtitle').textContent = routeLabel(ui.route);
  $('floating-fab').innerHTML = `${icon('add', 22)}<span>新建隧道</span>`;
  $('top-group-btn').innerHTML = `${icon('folder', 17)}<span>新建隧道组</span>`;
  $('top-new-btn').innerHTML = `${icon('add', 18)}<span>新建隧道</span>`;

  $('topbar-progress').innerHTML =
    ui.state?.scanning || ui.state?.syncing
      ? '<div class="m3-linear-progress indeterminate"><div class="m3-linear-progress-bar"></div></div>'
      : '';

  const sseBadge = $('sse-status');
  sseBadge.querySelector('.sse-dot').className = `sse-dot ${ui.sseStatus}`;
  $('sse-status-text').textContent =
    ui.sseStatus === 'online' ? '实时同步' : ui.sseStatus === 'offline' ? '连接断开' : '连接中';
}

function renderActiveView() {
  if (!ui.state) return;
  let html = '';
  switch (ui.route) {
    case 'groups': html = renderGroupsView(); break;
    case 'topology': html = renderTopologyView(); break;
    case 'providers': html = renderProvidersView(); break;
    case 'presets': html = renderPresetsView(); break;
    case 'settings': html = renderSettingsLogsView(); break;
    case 'overview':
    default: html = renderOverviewView(); break;
  }
  $('main-content').innerHTML = `<div class="view-enter stack-md">${html}</div>`;
  bindViewEvents();
}

function renderWanBadge(gw) {
  if (!gw) return `<span class="m3-badge m3-badge-warning"><span class="m3-badge-dot"></span>未连接网关</span>`;
  const wan = gw.wanStatus || {};
  if (wan.type === 'public') return `<span class="m3-badge m3-badge-success"><span class="m3-badge-dot"></span>公网 IPv4</span>`;
  if (wan.type === 'cgnat') return `<span class="m3-badge m3-badge-warning"><span class="m3-badge-dot"></span>CGNAT 内网</span>`;
  if (wan.type === 'private') return `<span class="m3-badge m3-badge-warning"><span class="m3-badge-dot"></span>双层 NAT</span>`;
  if (wan.type === 'local') return `<span class="m3-badge m3-badge-tertiary"><span class="m3-badge-dot"></span>模拟网关</span>`;
  return `<span class="m3-badge m3-badge-neutral">${esc(wan.label || '未知网络')}</span>`;
}

// ---------- 1. Overview (Provider-agnostic, no UPnP mapping KPI!) ----------

function renderOverviewView() {
  const s = ui.state;
  const sum = s.summary;
  const providers = s.providers || [];
  const groups = s.groups || [];
  const tunnels = s.tunnels || [];

  const providerPills = providers
    .map((p) => {
      let cls = 'm3-badge-neutral';
      let label = '待配置';
      if (p.type === 'upnp') {
        cls = s.activeGateway ? 'm3-badge-success' : 'm3-badge-warning';
        label = s.activeGateway ? '已连接' : '待发现';
      } else if (p.type === 'relay') {
        cls = p.config.hasToken ? 'm3-badge-primary' : 'm3-badge-warning';
        label = p.config.hasToken ? '公网中转' : '待填密钥';
      } else if (p.type === 'sakurafrp') {
        cls = p.config?.hasToken && p.binary?.found ? 'm3-badge-success' : 'm3-badge-neutral';
        label = p.config?.hasToken ? (p.binary?.found ? '已就绪' : '缺 frpc') : '待填 Token';
      } else if (p.type === 'cloudflare') {
        cls = p.binary?.found ? 'm3-badge-success' : 'm3-badge-warning';
        label = p.binary?.found ? '已就绪' : '缺 cloudflared';
      }
      return `
        <button class="hero-ip-chip" style="font-size: 13px; padding: 6px 14px;" data-action="overview-open-provider" data-id="${esc(p.id)}" data-type="${esc(p.type)}" type="button">
          <span>${esc(p.name)}</span>
          <span class="m3-badge ${cls}" style="height: 20px; font-size: 11px;">${label}</span>
        </button>
      `;
    })
    .join('');

  const hero = `
    <section class="hero-gateway">
      <div class="hero-main">
        <div class="hero-meta-row">
          <span class="m3-badge m3-badge-primary">多供应商统一网关</span>
          <span class="m3-badge m3-badge-tertiary">v${esc(s.app.version)}</span>
        </div>
        <h1 class="m3-headline-large" style="margin: 0;">Cievel Remote Gateway</h1>
        <div class="m3-body-medium" style="opacity: 0.88;">
          统一编排供应商隧道与本地配置文件隧道（frp / ngrok / cloudflared），支持按隧道组一键启停与实时拓扑监控。
        </div>
        <div class="hero-actions" style="margin-top: 6px;">
          <button class="m3-btn m3-btn-filled" data-action="open-create-tunnel">${icon('add', 18)}<span>新建隧道</span></button>
          <button class="m3-btn m3-btn-tonal" data-nav="topology">${icon('topology', 18)}<span>打开拓扑图</span></button>
          <button class="m3-btn m3-btn-text" data-nav="providers" style="color: var(--md-sys-color-on-primary-container);">${icon('hub', 18)}<span>管理供应商</span></button>
        </div>
      </div>
      <div class="hero-side" style="align-items: flex-start; min-width: 220px;">
        <div class="m3-label-medium" style="opacity: 0.8;">已添加供应商 (${providers.length})</div>
        <div class="stack-sm" style="gap: 8px; width: 100%;">${providerPills}</div>
      </div>
    </section>
  `;

  const kpis = `
    <section class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-top"><span class="m3-label-large muted">运行中隧道</span><span class="kpi-icon-wrap primary">${icon('alt_route', 20)}</span></div>
        <div class="kpi-value tabular">${sum.activeTunnels}<span class="m3-title-medium muted"> / ${sum.totalTunnels}</span></div>
        <div class="kpi-sub">${sum.errorTunnels > 0 ? `${sum.errorTunnels} 条异常或冲突` : sum.pendingTunnels > 0 ? `${sum.pendingTunnels} 条等待连接` : '全部运行状态正常'}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-top"><span class="m3-label-large muted">隧道组</span><span class="kpi-icon-wrap tertiary">${icon('folder', 20)}</span></div>
        <div class="kpi-value tabular">${sum.totalGroups}</div>
        <div class="kpi-sub">支持按组一键启动 / 停止</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-top"><span class="m3-label-large muted">本地监听就绪</span><span class="kpi-icon-wrap success">${icon('check_circle', 20)}</span></div>
        <div class="kpi-value tabular">${sum.localReady}</div>
        <div class="kpi-sub">目标内网 TCP 服务已响应</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-top"><span class="m3-label-large muted">已配置供应商</span><span class="kpi-icon-wrap">${icon('hub', 20)}</span></div>
        <div class="kpi-value tabular">${sum.totalProviders}</div>
        <div class="kpi-sub">配置文件隧道 ${sum.configTunnels} 条</div>
      </div>
    </section>
  `;

  const groupRows = groups
    .map(
      (g) => `
      <div class="quick-rule-row" style="border-left: 4px solid ${esc(g.color || '#0061A4')};">
        <div class="stack-sm" style="gap: 2px; min-width: 0; flex: 1;">
          <button class="rule-name-btn" data-nav="groups">
            <span class="m3-title-small">${esc(g.name)}</span>
            <span class="m3-body-small muted tabular">${g.activeCount} / ${g.tunnelCount} 条运行中${g.autoStart ? ' · 自动启动' : ''}</span>
          </button>
        </div>
        <div class="row-center" style="flex-shrink: 0;">
          <button class="m3-btn m3-btn-tonal m3-btn-sm" data-action="start-group" data-id="${esc(g.id)}" ${g.tunnelCount === 0 ? 'disabled' : ''}>${icon('play', 15)}<span>启动组</span></button>
          <button class="m3-btn m3-btn-outlined m3-btn-sm" data-action="stop-group" data-id="${esc(g.id)}" ${g.activeCount === 0 ? 'disabled' : ''}>${icon('stop', 15)}<span>停止</span></button>
        </div>
      </div>
    `
    )
    .join('');

  const quickTunnels = tunnels.slice(0, 6);
  const tunnelRows =
    quickTunnels.length > 0
      ? quickTunnels
          .map((t) => {
            const meta = statusMeta(t.runtime.status);
            const busy = ui.busyIds.has(t.id);
            return `
              <div class="quick-rule-row">
                <div class="row-center" style="min-width: 0; flex: 1;">
                  <span class="proto-pill ${protoBadgeClass(t.protocol)}">${protoLabel(t.protocol)}</span>
                  <button class="rule-name-btn" data-action="open-detail" data-id="${esc(t.id)}" style="flex: 1;">
                    <span class="rule-name" style="font-size: 14px;">${esc(t.name)}</span>
                    <span class="m3-body-small muted mono">${esc(tunnelEndpointText(t))} · ${esc(t.groupName)}</span>
                  </button>
                </div>
                <div class="row-center" style="flex-shrink: 0;">
                  <span class="m3-badge ${meta.badgeClass}"><span class="m3-badge-dot"></span>${meta.label}</span>
                  <label class="m3-switch">
                    <input type="checkbox" data-action="toggle-tunnel" data-id="${esc(t.id)}" ${t.enabled ? 'checked' : ''} ${busy ? 'disabled' : ''} />
                    <span class="m3-switch-track"><span class="m3-switch-thumb">${icon('check', 13)}</span></span>
                  </label>
                </div>
              </div>
            `;
          })
          .join('')
      : `
          <div class="empty-state" style="padding: 32px 20px;">
            <div class="empty-icon-circle">${icon('alt_route', 28)}</div>
            <div class="m3-title-medium">还没有创建任何隧道</div>
            <div class="m3-body-small muted">可选择已添加的供应商，或通过配置文件模式生成 frp / ngrok / cloudflared 配置启动。</div>
            <button class="m3-btn m3-btn-filled m3-btn-sm" data-action="open-create-tunnel">${icon('add', 16)}<span>创建第一条隧道</span></button>
          </div>
        `;

  return `
    ${hero}
    ${kpis}
    <section class="overview-grid">
      <div class="stack-sm" style="gap: 12px;">
        <div class="section-header">
          <h2 class="m3-title-large" style="margin: 0;">隧道组快捷启停</h2>
          <button class="m3-btn m3-btn-text m3-btn-sm" data-nav="groups"><span>管理全部</span>${icon('chevron_right', 16)}</button>
        </div>
        <div class="stack-sm">${groupRows}</div>
      </div>

      <div class="stack-sm" style="gap: 12px;">
        <div class="section-header">
          <h2 class="m3-title-large" style="margin: 0;">最近隧道</h2>
          <button class="m3-btn m3-btn-text m3-btn-sm" data-action="probe-all">${icon('radar', 16)}<span>探测本地</span></button>
        </div>
        <div class="stack-sm">${tunnelRows}</div>
      </div>
    </section>
  `;
}

// ---------- 2. Tunnel Groups View ----------

function renderProbeBadge(probe) {
  if (!probe) return `<span class="m3-badge m3-badge-neutral">未探测</span>`;
  if (probe.reason === 'udp-unverified') return `<span class="m3-badge m3-badge-tertiary">UDP 免探测</span>`;
  if (probe.open) return `<span class="m3-badge m3-badge-success">监听中 ${probe.latencyMs}ms</span>`;
  return `<span class="m3-badge m3-badge-warning">未监听</span>`;
}

function tunnelMatchesFilter(t) {
  const q = ui.tunnelSearch.trim().toLowerCase();
  if (q) {
    const hay = `${t.name} ${t.description} ${t.protocol} ${t.providerName || ''} ${t.configEngine || ''} ${t.externalPort || ''} ${t.internalPort || ''} ${t.internalClient || ''} ${t.groupName}`.toLowerCase();
    if (!hay.includes(q)) return false;
  }
  switch (ui.tunnelFilter) {
    case 'active': return t.runtime.status === 'active';
    case 'stopped': return t.runtime.status === 'stopped';
    case 'error': return ['error', 'conflict', 'partial', 'pending'].includes(t.runtime.status);
    case 'provider': return t.mode === 'provider';
    case 'config': return t.mode === 'config';
    default: return true;
  }
}

function renderGroupsView() {
  const s = ui.state;
  const groups = s.groups || [];
  const allTunnels = s.tunnels || [];

  const filterChips = [
    { id: 'all', label: `全部 (${allTunnels.length})` },
    { id: 'active', label: '运行中' },
    { id: 'stopped', label: '已停止' },
    { id: 'error', label: '异常/等待' },
    { id: 'provider', label: '供应商隧道' },
    { id: 'config', label: '配置文件隧道' },
  ]
    .map((c) => `<button class="m3-chip ${ui.tunnelFilter === c.id ? 'selected' : ''}" data-action="set-tunnel-filter" data-filter="${c.id}" type="button">${ui.tunnelFilter === c.id ? icon('check', 14) : ''}${esc(c.label)}</button>`)
    .join('');

  const groupCards = groups
    .map((g) => {
      const members = allTunnels.filter((t) => t.groupId === g.id && tunnelMatchesFilter(t));
      const cardsHtml =
        members.length > 0
          ? `<div class="rules-grid">${members
              .map((t) => {
                const meta = statusMeta(t.runtime.status);
                const busy = ui.busyIds.has(t.id);
                const endpoint = tunnelEndpointText(t);
                const target = tunnelTargetText(t);
                return `
                  <article class="rule-card status-${esc(t.runtime.status)}">
                    <div class="rule-card-head">
                      <div class="rule-title-group">
                        <button class="rule-name-btn" data-action="open-detail" data-id="${esc(t.id)}">
                          <span class="rule-name">${esc(t.name)}</span>
                          <span class="m3-body-small muted">${esc(t.description || t.name)}</span>
                        </button>
                      </div>
                      <label class="m3-switch" title="${t.enabled ? '停止隧道' : '启动隧道'}">
                        <input type="checkbox" data-action="toggle-tunnel" data-id="${esc(t.id)}" ${t.enabled ? 'checked' : ''} ${busy ? 'disabled' : ''} />
                        <span class="m3-switch-track"><span class="m3-switch-thumb">${icon('check', 13)}</span></span>
                      </label>
                    </div>
                    <div class="rule-mapping-route mono">
                      <span class="proto-pill ${protoBadgeClass(t.protocol)}">${protoLabel(t.protocol)}</span>
                      <button class="route-endpoint" data-copy="${esc(endpoint)}" title="点击复制入口地址" ${['relay', 'upnp'].includes(t.providerType) && !t.runtime.publicUrl ? 'disabled' : ''}>
                        <span>${esc(endpoint)}</span>
                        ${icon('copy', 13)}
                      </button>
                      <span class="muted">${icon('arrow_forward', 14)}</span>
                      <span class="m3-body-small" style="font-weight: 600;">${esc(target)}</span>
                    </div>
                    ${t.runtime.error ? `<div class="rule-error-note">${esc(t.runtime.error)}</div>` : ''}
                    ${t.runtime.warning ? `<div class="m3-body-small muted">${esc(t.runtime.warning)}</div>` : ''}
                    <div class="rule-card-meta">
                      ${providerBadge(t)}
                      <span class="m3-badge ${meta.badgeClass}"><span class="m3-badge-dot"></span>${meta.label}</span>
                      ${t.internalPort > 0 ? renderProbeBadge(t.runtime.localProbe) : ''}
                      ${t.runtime.pid ? `<span class="m3-badge m3-badge-neutral mono">PID ${t.runtime.pid}</span>` : ''}
                    </div>
                    <div class="rule-card-foot">
                      <button class="m3-btn m3-btn-text m3-btn-sm" data-action="open-detail" data-id="${esc(t.id)}">详情与日志</button>
                      <div class="row-center" style="gap: 2px;">
                        ${t.internalPort > 0 ? `<button class="m3-icon-btn m3-icon-btn-sm" data-action="probe-tunnel" data-id="${esc(t.id)}" title="探测本地端口">${icon('radar', 18)}</button>` : ''}
                        <button class="m3-icon-btn m3-icon-btn-sm" data-action="edit-tunnel" data-id="${esc(t.id)}" title="编辑">${icon('edit', 18)}</button>
                        <button class="m3-icon-btn m3-icon-btn-sm m3-icon-btn-danger" data-action="delete-tunnel" data-id="${esc(t.id)}" title="删除">${icon('delete', 18)}</button>
                      </div>
                    </div>
                  </article>
                `;
              })
              .join('')}</div>`
          : `<div class="m3-body-small muted" style="padding: 12px 6px;">${allTunnels.some((t) => t.groupId === g.id) ? '当前筛选条件下此组无匹配隧道。' : '该隧道组为空，点击「新增隧道」添加。'}</div>`;

      return `
        <section class="group-card" style="--group-accent: ${esc(g.color || '#0061A4')};">
          <div class="group-header">
            <button class="group-title-btn" data-action="toggle-group-collapse" data-id="${esc(g.id)}" type="button">
              ${icon(g.collapsed ? 'chevron_right' : 'expand_more', 22)}
              <span class="group-color-dot"></span>
              <div class="stack-sm" style="gap: 2px;">
                <div class="row-center" style="gap: 8px; flex-wrap: wrap;">
                  <span class="m3-title-medium">${esc(g.name)}</span>
                  <span class="m3-badge m3-badge-neutral tabular">${g.activeCount} / ${g.tunnelCount} 运行中</span>
                  ${g.autoStart ? '<span class="m3-badge m3-badge-primary">自动启动</span>' : ''}
                  ${g.errorCount > 0 ? `<span class="m3-badge m3-badge-error">${g.errorCount} 异常</span>` : ''}
                </div>
                ${g.description ? `<span class="m3-body-small muted">${esc(g.description)}</span>` : ''}
              </div>
            </button>
            <div class="row-center" style="flex-wrap: wrap;">
              <button class="m3-btn m3-btn-tonal m3-btn-sm" data-action="start-group" data-id="${esc(g.id)}" ${g.tunnelCount === 0 ? 'disabled' : ''}>${icon('play', 15)}<span>启动组</span></button>
              <button class="m3-btn m3-btn-outlined m3-btn-sm" data-action="stop-group" data-id="${esc(g.id)}" ${g.activeCount === 0 ? 'disabled' : ''}>${icon('stop', 15)}<span>停止组</span></button>
              <button class="m3-btn m3-btn-filled m3-btn-sm" data-action="open-create-tunnel" data-group="${esc(g.id)}">${icon('add', 16)}<span>新增隧道</span></button>
              <button class="m3-icon-btn m3-icon-btn-sm" data-action="edit-group" data-id="${esc(g.id)}" title="编辑隧道组">${icon('edit', 18)}</button>
              ${groups.length > 1 ? `<button class="m3-icon-btn m3-icon-btn-sm m3-icon-btn-danger" data-action="delete-group" data-id="${esc(g.id)}" title="删除隧道组">${icon('delete', 18)}</button>` : ''}
            </div>
          </div>
          ${g.collapsed ? '' : `<div class="group-body">${cardsHtml}</div>`}
        </section>
      `;
    })
    .join('');

  return `
    <div class="section-header">
      <div class="stack-sm" style="gap: 2px;">
        <h1 class="m3-headline-medium" style="margin: 0;">隧道组管理</h1>
        <span class="m3-body-small muted">在隧道组内编排并一键启停不同供应商或配置文件启动的隧道。</span>
      </div>
      <div class="row-center" style="flex-wrap: wrap;">
        <button class="m3-btn m3-btn-tonal m3-btn-sm" data-nav="topology">${icon('topology', 16)}<span>查看拓扑图</span></button>
        <button class="m3-btn m3-btn-outlined m3-btn-sm" data-action="open-create-group">${icon('folder', 16)}<span>新建隧道组</span></button>
        <button class="m3-btn m3-btn-filled m3-btn-sm" data-action="open-create-tunnel">${icon('add', 16)}<span>新建隧道</span></button>
      </div>
    </div>
    <div class="rules-toolbar">
      <div class="m3-search-bar">${icon('search', 18)}<input id="tunnel-search-input" type="search" placeholder="搜索隧道名称、端口或供应商… (Ctrl+K)" value="${esc(ui.tunnelSearch)}" /></div>
    </div>
    <div class="m3-chip-group">${filterChips}</div>
    <div class="stack-md">${groupCards}</div>
  `;
}

// ---------- 3. Interactive Animated Network Topology View ----------

function renderTopologyView() {
  const s = ui.state;
  const model = buildTopologyModel(s, { groupFilter: ui.topoGroupFilter });
  const selectedNode = model.nodes.find((n) => n.key === ui.topoSelectedKey) || null;

  return `
    <div class="section-header">
      <div class="stack-sm" style="gap: 2px;">
        <h1 class="m3-headline-medium" style="margin: 0;">网络拓扑图</h1>
        <span class="m3-body-small muted">悬停任意节点高亮完整转发链路，点击节点可执行控制面板、启停组、探测或查看日志等操作。</span>
      </div>
      <div class="row-center" style="flex-wrap: wrap;">
        <select id="topo-group-filter" class="m3-field-select m3-pill-select" aria-label="按组筛选">
          <option value="all" ${ui.topoGroupFilter === 'all' ? 'selected' : ''}>全部隧道组</option>
          ${s.groups.map((g) => `<option value="${esc(g.id)}" ${ui.topoGroupFilter === g.id ? 'selected' : ''}>${esc(g.name)}</option>`).join('')}
        </select>
        <button class="m3-btn m3-btn-tonal m3-btn-sm" data-action="topo-toggle-anim">${icon(ui.topoAnimate ? 'pause' : 'play', 16)}<span>${ui.topoAnimate ? '暂停动画' : '播放动画'}</span></button>
        <button class="m3-icon-btn m3-icon-btn-sm" data-action="topo-zoom-out" title="缩小">${icon('zoom_out', 20)}</button>
        <span class="m3-label-medium tabular" style="min-width: 44px; text-align: center;">${Math.round(ui.topoZoom * 100)}%</span>
        <button class="m3-icon-btn m3-icon-btn-sm" data-action="topo-zoom-in" title="放大">${icon('zoom_in', 20)}</button>
        <button class="m3-icon-btn m3-icon-btn-sm" data-action="topo-zoom-reset" title="重置视图">${icon('fit', 19)}</button>
      </div>
    </div>

    <div class="topo-shell">
      <div class="topo-svg-wrap" id="topo-svg-wrap">
        ${renderTopologySvg(model, { selectedKey: ui.topoSelectedKey, animate: ui.topoAnimate, zoom: ui.topoZoom })}
      </div>
      ${selectedNode ? renderNodeInspector(selectedNode) : ''}
    </div>

    <div class="row-center muted m3-body-small" style="flex-wrap: wrap; gap: 16px;">
      <span class="row-center" style="gap:6px;"><span class="m3-badge-dot" style="background:var(--md-sys-color-success);width:9px;height:9px;border-radius:50%;display:inline-block;"></span>运行中（流动数据包）</span>
      <span class="row-center" style="gap:6px;"><span class="m3-badge-dot" style="background:var(--md-sys-color-warning);width:9px;height:9px;border-radius:50%;display:inline-block;"></span>等待 / 部分生效</span>
      <span class="row-center" style="gap:6px;"><span class="m3-badge-dot" style="background:var(--md-sys-color-error);width:9px;height:9px;border-radius:50%;display:inline-block;"></span>异常 / 冲突</span>
      <span class="row-center" style="gap:6px;"><span class="m3-badge-dot" style="background:var(--md-sys-color-outline);width:9px;height:9px;border-radius:50%;display:inline-block;"></span>已停止</span>
    </div>
  `;
}

// ---------- 4. Providers View (Multi-instance, UPnP default + editable, Control Panel button, no Add Tunnel!) ----------

function renderProvidersView() {
  if (ui.providerSubView === 'upnp-panel') {
    return renderUpnpControlPanel();
  }

  const s = ui.state;
  const providers = s.providers || [];

  const cards = providers
    .map((p) => {
      const icClass = p.type === 'sakurafrp' ? 'sakura' : p.type === 'cloudflare' ? 'cloudflare' : '';
      const icName = p.type === 'upnp' ? 'router' : p.type === 'sakurafrp' ? 'hub' : 'cloud';
      const typeLabel = p.type === 'upnp' ? 'UPnP（内置默认）' : s.providerTypes.find(type => type.type === p.type)?.label;

      let statusBadge = `<span class="m3-badge m3-badge-neutral">待配置</span>`;
      if (p.type === 'upnp') {
        statusBadge = s.activeGateway
          ? `<span class="m3-badge m3-badge-success"><span class="m3-badge-dot"></span>已连接 ${esc(s.activeGateway.host)}</span>`
          : `<span class="m3-badge m3-badge-warning"><span class="m3-badge-dot"></span>未发现网关</span>`;
      } else if (p.type === 'relay') {
        statusBadge = `<span class="m3-badge m3-badge-neutral">${p.config.hasToken ? '已配置' : '待填密钥'}</span>`;
      } else if (p.type === 'sakurafrp') {
        statusBadge = p.config?.hasToken
          ? p.binary?.found
            ? `<span class="m3-badge m3-badge-success"><span class="m3-badge-dot"></span>frpc 就绪</span>`
            : `<span class="m3-badge m3-badge-warning"><span class="m3-badge-dot"></span>缺少 frpc</span>`
          : `<span class="m3-badge m3-badge-neutral">未配置 Token</span>`;
      } else if (p.type === 'cloudflare') {
        statusBadge = p.binary?.found
          ? `<span class="m3-badge m3-badge-success"><span class="m3-badge-dot"></span>cloudflared 就绪</span>`
          : `<span class="m3-badge m3-badge-warning"><span class="m3-badge-dot"></span>缺少 cloudflared</span>`;
      }

      const panelBtn =
        p.type === 'relay'
          ? `<button class="m3-btn m3-btn-filled m3-btn-sm" data-action="open-create-tunnel" data-provider="${esc(p.id)}">新建隧道</button>`
          : p.type === 'upnp'
          ? `<button class="m3-btn m3-btn-filled m3-btn-sm" data-action="open-upnp-panel">${icon('router', 15)}<span>控制面板</span></button>`
          : `<button class="m3-btn m3-btn-filled m3-btn-sm" data-action="open-provider-dashboard" data-id="${esc(p.id)}" ${p.dashboardUrl ? '' : 'disabled'}>${icon('open_in_new', 15)}<span>控制面板</span></button>`;

      return `
        <div class="provider-card">
          <div class="row-between" style="align-items: flex-start;">
            <div class="row-center" style="gap: 12px;">
              <div class="provider-icon-box ${icClass}">${icon(icName, 24)}</div>
              <div class="stack-sm" style="gap: 2px;">
                <span class="m3-title-medium">${esc(p.name)}</span>
                <span class="m3-body-small muted">${esc(typeLabel)} · ${p.activeCount}/${p.tunnelCount} 条运行</span>
              </div>
            </div>
            ${statusBadge}
          </div>

          <div class="m3-body-small muted" style="flex: 1;">${esc(p.description || '暂无备注描述')}</div>

          ${
            p.type === 'relay'
              ? `<div class="m3-body-small mono muted">TLS · ${esc(p.config.host)}:${esc(p.config.port)}</div>`
              : p.type === 'cloudflare' || p.type === 'sakurafrp'
              ? `<div class="m3-body-small mono muted" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${esc(p.binary?.path || '')}">
                   可执行文件：${p.binary?.found ? esc(p.binary.path) : '未检测到'}
                 </div>`
              : `<div class="m3-body-small muted">WAN IP：<span class="mono">${esc(s.activeGateway?.externalIp || '未获取')}</span> · 路由表 ${s.routerMappings.length} 条映射</div>`
          }

          <div class="row-between" style="padding-top: 10px; border-top: 1px solid color-mix(in srgb, var(--md-sys-color-outline-variant) 42%, transparent);">
            <div class="row-center" style="gap: 4px;">
              <button class="m3-btn m3-btn-tonal m3-btn-sm" data-action="edit-provider" data-id="${esc(p.id)}">${icon('edit', 15)}<span>编辑</span></button>
              ${p.type !== 'upnp' ? `<button class="m3-btn m3-btn-text m3-btn-sm" data-action="test-provider" data-id="${esc(p.id)}">检测</button>` : ''}
              ${p.deletable ? `<button class="m3-icon-btn m3-icon-btn-sm m3-icon-btn-danger" data-action="delete-provider" data-id="${esc(p.id)}" title="删除供应商">${icon('delete', 17)}</button>` : ''}
            </div>
            ${panelBtn}
          </div>
        </div>
      `;
    })
    .join('');

  return `
    <div class="section-header">
      <div class="stack-sm" style="gap: 2px;">
        <h1 class="m3-headline-medium" style="margin: 0;">供应商</h1>
        <span class="m3-body-small muted">没有公网 IPv4？可添加 Cievel 公网中转、SakuraFRP 或 Cloudflare Tunnel。</span>
      </div>
      <div class="row-center">
        <button class="m3-btn m3-btn-filled m3-btn-sm" data-action="open-add-provider">${icon('add', 17)}<span>添加供应商</span></button>
      </div>
    </div>
    <div class="providers-grid">${cards}</div>
  `;
}

function renderUpnpControlPanel() {
  const s = ui.state;
  const gw = s.activeGateway;
  const allMappings = s.routerMappings || [];
  const q = ui.gatewaySearch.trim().toLowerCase();

  let mappings = allMappings;
  if (ui.gatewayFilter === 'managed') mappings = mappings.filter((m) => m.managed);
  if (ui.gatewayFilter === 'external') mappings = mappings.filter((m) => !m.managed);
  if (q) {
    mappings = mappings.filter(
      (m) =>
        (m.description || '').toLowerCase().includes(q) ||
        String(m.externalPort).includes(q) ||
        String(m.internalPort).includes(q) ||
        (m.internalClient || '').includes(q)
    );
  }

  const localIp = s.preferredInterface?.address || '127.0.0.1';
  const localName = s.preferredInterface?.name || '本机网卡';

  const devicesHtml =
    s.gateways.length > 0
      ? s.gateways
          .map(
            (g) => `
          <button class="gw-device-item ${gw?.id === g.id ? 'active' : ''}" data-action="select-gateway" data-id="${esc(g.id)}" type="button">
            <div class="row-between" style="width: 100%;">
              <span class="m3-title-small">${esc(g.friendlyName)}</span>
              <span class="m3-badge ${g.source === 'manual' ? 'm3-badge-tertiary' : 'm3-badge-primary'}">${g.source === 'manual' ? '手动' : 'SSDP'}</span>
            </div>
            <span class="m3-body-small muted mono">${esc(g.host)} · WAN ${esc(g.externalIp || '未获取')}</span>
          </button>
        `
          )
          .join('')
      : `<div class="m3-body-small muted">尚未发现网关，请点击重新扫描或手动添加描述 URL。</div>`;

  const manualUrlsHtml = s.settings.manualGatewayUrls
    .map(
      (u) => `
      <div class="row-between">
        <span class="m3-body-small mono" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(u)}</span>
        <button class="m3-icon-btn m3-icon-btn-sm m3-icon-btn-danger" data-action="remove-manual-gw" data-url="${esc(u)}">${icon('close', 15)}</button>
      </div>
    `
    )
    .join('');

  const tableHtml = !gw
    ? `<div class="empty-state"><div class="empty-icon-circle">${icon('router', 28)}</div><div class="m3-title-medium">尚未连接 UPnP 网关</div></div>`
    : mappings.length === 0
      ? `<div class="empty-state"><div class="m3-body-medium muted">当前路由器映射表为空</div></div>`
      : `
        <div class="m3-table-wrap">
          <table class="m3-table">
            <thead>
              <tr><th>#</th><th>来源</th><th>协议</th><th>外网端口</th><th>内网目标</th><th>描述</th><th>租期</th><th style="text-align:right;">操作</th></tr>
            </thead>
            <tbody>
              ${mappings
                .map(
                  (m) => `
                <tr>
                  <td class="tabular muted">${m.index}</td>
                  <td>${m.managed ? '<span class="m3-badge m3-badge-primary">本程序</span>' : '<span class="m3-badge m3-badge-neutral">外部</span>'}</td>
                  <td><span class="proto-pill ${protoBadgeClass(m.protocol)}">${m.protocol}</span></td>
                  <td class="mono" style="font-weight:600;">${m.externalPort}</td>
                  <td class="mono">${esc(m.internalClient)}:${m.internalPort}</td>
                  <td class="wrap-cell">${esc(m.description || '—')}</td>
                  <td class="tabular muted">${m.leaseDuration === 0 ? '永久' : formatDuration(m.leaseDuration)}</td>
                  <td style="text-align:right;">
                    <div class="row-center" style="justify-content:flex-end;gap:4px;">
                      ${!m.managed ? `<button class="m3-btn m3-btn-tonal m3-btn-sm" data-action="adopt-mapping" data-index="${m.index}">${icon('import_rule', 14)}<span>纳管</span></button>` : `<button class="m3-btn m3-btn-text m3-btn-sm" data-action="open-detail" data-id="${esc(m.tunnelId)}">详情</button>`}
                      <button class="m3-icon-btn m3-icon-btn-sm m3-icon-btn-danger" data-action="delete-raw-mapping" data-port="${m.externalPort}" data-proto="${m.protocol}" title="删除映射">${icon('delete', 17)}</button>
                    </div>
                  </td>
                </tr>
              `
                )
                .join('')}
            </tbody>
          </table>
        </div>
      `;

  return `
    <div class="section-header">
      <div class="row-center" style="gap: 10px;">
        <button class="m3-icon-btn m3-icon-btn-tonal" data-action="close-upnp-panel" title="返回供应商列表">${icon('back', 20)}</button>
        <div class="stack-sm" style="gap: 2px;">
          <h1 class="m3-headline-medium" style="margin: 0;">UPnP 控制面板</h1>
          <span class="m3-body-small muted">直接在应用内管理路由器发现、WAN IP 诊断与全部 UPnP 映射表。</span>
        </div>
      </div>
      <div class="row-center">
        <button class="m3-btn m3-btn-outlined m3-btn-sm" data-action="edit-provider" data-id="upnp">${icon('tune', 16)}<span>UPnP 策略设置</span></button>
      </div>
    </div>

    <div class="gateway-panel-stack">
      <section class="hero-gateway">
        <div class="hero-main">
          <div class="hero-meta-row">
            ${renderWanBadge(gw)}
            ${gw?.isIgd2 ? '<span class="m3-badge m3-badge-tertiary">IGD v2</span>' : gw ? '<span class="m3-badge m3-badge-neutral">IGD v1</span>' : ''}
          </div>
          <h2 class="m3-headline-medium" style="margin: 0;">${gw ? esc(gw.friendlyName) : '暂未发现 UPnP 网关'}</h2>
          <div class="m3-body-medium" style="opacity: 0.88;">
            ${
              gw
                ? `${esc(gw.manufacturer || 'UPnP 路由器')} ${esc(gw.modelName || '')} · 管理地址 <span class="mono">${esc(gw.host)}</span> · <span style="white-space:nowrap;">本机 <span class="mono">${esc(localIp)}</span> (${esc(localName)})</span>`
                : `请确认路由器已开启 UPnP，或在下方手动填写描述文件 URL。`
            }
          </div>
          <div class="hero-actions" style="margin-top: 4px;">
            <button class="m3-btn m3-btn-filled m3-btn-sm" data-action="scan-gateways">${icon('radar', 17, s.scanning ? 'spin' : '')}<span>${s.scanning ? '扫描中…' : '重新扫描网关'}</span></button>
            <button class="m3-btn m3-btn-tonal m3-btn-sm" data-action="sync-gateway" ${gw ? '' : 'disabled'}>${icon('sync', 17)}<span>同步路由表</span></button>
            ${!gw?.wanStatus?.routable ? '<button class="m3-btn m3-btn-tonal m3-btn-sm" data-action="add-relay">添加公网中转</button>' : ''}
          </div>
        </div>
        <div class="hero-side">
          <div class="m3-label-medium" style="opacity: 0.78;">当前 WAN 出口 IP</div>
          <button class="hero-ip-chip mono" data-copy="${esc(gw?.externalIp || '')}" ${gw?.externalIp ? '' : 'disabled'}>
            ${icon('globe', 18)}
            <span>${esc(gw?.externalIp || '— . — . — . —')}</span>
            ${gw?.externalIp ? icon('copy', 15) : ''}
          </button>
          ${gw?.statusInfo?.uptime ? `<div class="m3-body-small tabular" style="opacity: 0.82;">网关已运行 ${formatDuration(gw.statusInfo.uptime)}</div>` : ''}
        </div>
      </section>

      ${
        gw?.wanStatus && (gw.wanStatus.type === 'cgnat' || gw.wanStatus.type === 'private')
          ? `<div class="notice-banner warning">${icon('warning', 20)}<div class="stack-sm" style="gap:2px;"><strong>${esc(gw.wanStatus.label)}</strong><span class="m3-body-small">${esc(gw.wanStatus.advice)}</span></div></div>`
          : ''
      }

      <div class="gateway-top-grid">
        <div class="settings-card">
          <div class="m3-title-medium">已发现的网关 (${s.gateways.length})</div>
          <div class="stack-sm">${devicesHtml}</div>
        </div>
        <div class="settings-card">
          <div class="m3-title-medium">手动连接描述文件 URL</div>
          <div class="row-center">
            <input id="manual-gw-input" class="m3-field-input" style="height: 40px;" placeholder="http://192.168.1.1:5000/rootDesc.xml" value="${esc(ui.manualUrlDraft)}" />
            <button class="m3-btn m3-btn-filled m3-btn-sm" data-action="add-manual-gw">连接</button>
          </div>
          ${manualUrlsHtml}
          <div class="m3-body-small muted">最近同步：${formatDateTime(s.lastSyncAt)}</div>
        </div>
      </div>

      <div class="rules-toolbar">
        <div class="m3-search-bar">${icon('search', 18)}<input id="gw-search-input" type="search" placeholder="筛选路由器端口映射…" value="${esc(ui.gatewaySearch)}" /></div>
        <div class="m3-chip-group">
          ${[
            { id: 'all', label: `全部 (${allMappings.length})` },
            { id: 'managed', label: '本程序' },
            { id: 'external', label: '外部创建' },
          ]
            .map((c) => `<button class="m3-chip ${ui.gatewayFilter === c.id ? 'selected' : ''}" data-action="set-gw-filter" data-filter="${c.id}" type="button">${esc(c.label)}</button>`)
            .join('')}
        </div>
      </div>
      ${tableHtml}
    </div>
  `;
}

// ---------- 5. Presets ----------

function renderPresetsView() {
  const filtered = ui.presetCategory === 'all' ? SERVICE_PRESETS : SERVICE_PRESETS.filter((p) => p.category === ui.presetCategory);
  return `
    <div class="section-header">
      <div class="stack-sm" style="gap:2px;">
        <h1 class="m3-headline-medium" style="margin:0;">常用服务预设</h1>
        <span class="m3-body-small muted">一键预填端口与名称。</span>
      </div>
    </div>
    <div class="m3-chip-group">
      ${PRESET_CATEGORIES.map((c) => `<button class="m3-chip ${ui.presetCategory === c.id ? 'selected' : ''}" data-action="set-preset-cat" data-cat="${c.id}" type="button">${ui.presetCategory === c.id ? icon('check', 14) : ''}${esc(c.label)}</button>`).join('')}
    </div>
    <div class="presets-grid">
      ${filtered
        .map(
          (p) => `
        <div class="preset-card">
          <div class="row-between"><span class="preset-icon-pill">${icon(p.icon, 22)}</span><span class="proto-pill ${protoBadgeClass(p.protocol)}">${protoLabel(p.protocol)}</span></div>
          <div class="stack-sm" style="gap:4px;flex:1;"><div class="m3-title-medium">${esc(p.name)}</div><div class="m3-body-small muted">${esc(p.summary)}</div></div>
          <div class="row-between" style="padding-top:8px;border-top:1px solid color-mix(in srgb,var(--md-sys-color-outline-variant) 42%,transparent);">
            <span class="mono m3-label-large">:${p.externalPort} → :${p.internalPort}</span>
            <button class="m3-btn m3-btn-tonal m3-btn-sm" data-action="use-preset" data-preset="${p.id}">立即使用</button>
          </div>
        </div>
      `
        )
        .join('')}
    </div>
  `;
}

// ---------- 6. Settings & Logs (UPnP strategy moved into UPnP Provider edit modal!) ----------

function renderSettingsLogsView() {
  const tabHeader = `
    <div class="stack-sm" style="gap:2px;">
      <h1 class="m3-headline-medium" style="margin:0;">设置与运行日志</h1>
      <span class="m3-body-small muted">外观主题、桌面系统操作、全量配置导入导出与实时日志（UPnP 转发策略已归入「供应商 → UPnP → 编辑」）。</span>
    </div>
    <div class="m3-tabs" role="tablist">
      <button class="m3-tab ${ui.settingsTab === 'appearance' ? 'active' : ''}" data-action="set-settings-tab" data-tab="appearance" role="tab">${icon('palette', 18)}<span>主题与系统设置</span></button>
      <button class="m3-tab ${ui.settingsTab === 'logs' ? 'active' : ''}" data-action="set-settings-tab" data-tab="logs" role="tab">${icon('terminal', 18)}<span>实时运行日志 (${ui.logs.length})</span></button>
    </div>
  `;

  if (ui.settingsTab === 'logs') {
    const q = ui.logSearch.trim().toLowerCase();
    const list = ui.logs.filter((l) => (ui.logFilter === 'all' || l.level === ui.logFilter) && (!q || `${l.message} ${l.category}`.toLowerCase().includes(q)));
    return `
      ${tabHeader}
      <div class="rules-toolbar">
        <div class="rules-toolbar-left">
          <div class="m3-search-bar">${icon('search', 18)}<input id="log-search-input" type="search" placeholder="搜索日志…" value="${esc(ui.logSearch)}" /></div>
          <div class="m3-chip-group">
            ${[{ id: 'all', label: '全部' }, { id: 'info', label: '信息' }, { id: 'success', label: '成功' }, { id: 'warn', label: '警告' }, { id: 'error', label: '错误' }]
              .map((c) => `<button class="m3-chip ${ui.logFilter === c.id ? 'selected' : ''}" data-action="set-log-filter" data-filter="${c.id}" type="button">${esc(c.label)}</button>`)
              .join('')}
          </div>
        </div>
        <div class="row-center">
          <button class="m3-btn m3-btn-outlined m3-btn-sm" data-action="copy-logs">${icon('copy', 16)}<span>复制</span></button>
          <button class="m3-btn m3-btn-danger-tonal m3-btn-sm" data-action="clear-logs">${icon('delete', 16)}<span>清空</span></button>
        </div>
      </div>
      <div class="log-list">
        ${list.length ? list.map((l) => { const lv = logLevelMeta(l.level); return `<div class="log-row"><span class="log-time mono">${formatClock(l.time)}</span><span class="m3-badge ${lv.cls}" style="height:20px;font-size:11px;justify-content:center;">${lv.label}</span><span class="log-cat">${esc(l.category)}</span><span style="word-break:break-word;">${esc(l.message)}</span></div>`; }).join('') : `<div class="empty-state" style="border:none;"><span class="muted">暂无日志</span></div>`}
      </div>
    `;
  }

  const s = ui.state;
  const st = s.settings;
  const swatches = SEED_PRESETS.map((p) => {
    const selected = p.hex.toLowerCase() === (st.seedColor || '#0061A4').toLowerCase();
    return `<button type="button" class="seed-swatch ${selected ? 'selected' : ''}" style="background:${p.hex};" data-action="set-seed-color" data-color="${p.hex}" title="${p.name}">${selected ? icon('check', 18) : ''}</button>`;
  }).join('');

  return `
    ${tabHeader}
    <div class="settings-grid">
      <section class="settings-card">
        <div class="row-center">${icon('palette', 20)}<span class="m3-title-medium">Material You 动态主题</span></div>
        <div class="m3-segmented">
          ${[{ id: 'light', label: '浅色', ic: 'light_mode' }, { id: 'system', label: '跟随系统', ic: 'auto_mode' }, { id: 'dark', label: '深色', ic: 'dark_mode' }]
            .map((m) => `<button class="m3-segmented-btn ${st.themeMode === m.id ? 'selected' : ''}" data-action="set-theme-mode" data-mode="${m.id}" type="button">${icon(m.ic, 16)}<span>${m.label}</span></button>`)
            .join('')}
        </div>
        <div class="swatch-grid">${swatches}<input type="color" id="custom-seed-input" class="seed-color-picker" value="${esc(st.seedColor || '#0061A4')}" /></div>
        <div class="palette-preview">
          <div class="palette-chip" style="background:var(--md-sys-color-primary);color:var(--md-sys-color-on-primary);">Primary</div>
          <div class="palette-chip" style="background:var(--md-sys-color-secondary-container);color:var(--md-sys-color-on-secondary-container);">Secondary</div>
          <div class="palette-chip" style="background:var(--md-sys-color-tertiary-container);color:var(--md-sys-color-on-tertiary-container);">Tertiary</div>
          <div class="palette-chip" style="background:var(--md-sys-color-primary-container);color:var(--md-sys-color-on-primary-container);">Container</div>
        </div>
      </section>

      <section class="settings-card">
        <div class="row-center">${icon('desktop', 20)}<span class="m3-title-medium">桌面与系统集成</span></div>
        ${[
          { key: 'launchAtStartup', title: '开机自动启动', desc: '登录系统后自动启动 Cievel Remote Gateway' },
          { key: 'startMinimized', title: '启动时最小化到托盘', desc: '后台安静托管隧道' },
          { key: 'closeToTray', title: '关闭窗口时最小化到托盘', desc: '防止误点关闭中断所有隧道' },
          { key: 'enableNotifications', title: '隧道异常桌面通知', desc: '隧道异常退出时弹出系统通知' },
        ]
          .map(
            (row) => `<div class="setting-row"><div class="setting-row-copy"><span class="m3-body-medium" style="font-weight:500;">${row.title}</span><span class="m3-body-small muted">${row.desc}</span></div><label class="m3-switch"><input type="checkbox" data-setting="${row.key}" ${st[row.key] ? 'checked' : ''} /><span class="m3-switch-track"><span class="m3-switch-thumb">${icon('check', 13)}</span></span></label></div>`
          )
          .join('')}
      </section>

      <section class="settings-card">
        <div class="row-center">${icon('download', 20)}<span class="m3-title-medium">全量配置导入导出</span></div>
        <div class="m3-body-small muted">备份与恢复隧道组、隧道、多供应商配置及系统设置。</div>
        <label class="row-center" style="cursor:pointer;">
          <span class="m3-checkbox" style="width:28px;height:28px;"><input type="checkbox" id="export-include-secrets" ${ui.exportIncludeSecrets ? 'checked' : ''} /></span>
          <span class="m3-body-small">导出包含敏感 Token / 密钥</span>
        </label>
        <div class="row-center" style="flex-wrap:wrap;">
          <button class="m3-btn m3-btn-tonal" data-action="export-config">${icon('download', 18)}<span>导出配置</span></button>
          <button class="m3-btn m3-btn-outlined" data-action="import-config">${icon('upload', 18)}<span>导入（合并）</span></button>
          <button class="m3-btn m3-btn-outlined" data-action="import-config-replace">${icon('upload', 18)}<span>导入（覆盖）</span></button>
          <input type="file" id="import-file-input" accept="application/json,.json" class="hidden" data-mode="merge" />
        </div>
        <div style="border-top:1px solid var(--md-sys-color-outline-variant);padding-top:12px;" class="row-between">
          <span class="m3-body-small muted mono">v${esc(s.app.version)} · ${esc(s.app.platform)}/${esc(s.app.arch)}</span>
          <button class="m3-btn m3-btn-danger-tonal m3-btn-sm" data-action="shutdown-server">${icon('power', 16)}<span>彻底退出</span></button>
        </div>
      </section>
    </div>
  `;
}

// ---------- Dialogs ----------

function closeOverlay() {
  $('overlay-root').innerHTML = '';
  ui.detailTunnelId = null;
}

function openConfirmDialog({ title, message, confirmLabel = '确定', danger = false, onConfirm }) {
  $('overlay-root').innerHTML = `
    <div class="m3-scrim" id="dialog-scrim">
      <div class="m3-dialog" style="max-width:420px;" role="dialog" aria-modal="true">
        <div class="m3-dialog-header"><h2 class="m3-headline-small" style="margin:0;">${esc(title)}</h2></div>
        <div class="m3-dialog-body"><div class="m3-body-medium muted">${esc(message)}</div></div>
        <div class="m3-dialog-footer">
          <button class="m3-btn m3-btn-text" id="confirm-cancel">取消</button>
          <button class="m3-btn ${danger ? 'm3-btn-danger' : 'm3-btn-filled'}" id="confirm-ok">${esc(confirmLabel)}</button>
        </div>
      </div>
    </div>
  `;
  $('dialog-scrim').addEventListener('click', (e) => { if (e.target.id === 'dialog-scrim') closeOverlay(); });
  $('confirm-cancel').addEventListener('click', closeOverlay);
  $('confirm-ok').addEventListener('click', async () => { closeOverlay(); await onConfirm(); });
}

function openGroupDialog(group = null) {
  const isEdit = Boolean(group);
  let selectedColor = group?.color || '#0061A4';
  const root = $('overlay-root');
  root.innerHTML = `
    <div class="m3-scrim" id="dialog-scrim">
      <form class="m3-dialog" id="group-form" style="max-width:460px;" role="dialog" aria-modal="true">
        <div class="m3-dialog-header">
          <h2 class="m3-headline-small" style="margin:0;">${isEdit ? '编辑隧道组' : '新建隧道组'}</h2>
          <button type="button" class="m3-icon-btn" id="dialog-close">${icon('close', 20)}</button>
        </div>
        <div class="m3-dialog-body">
          <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="gf-name">隧道组名称 *</label><input id="gf-name" class="m3-field-input" required maxlength="40" placeholder="例如：开发环境 / 常用服务" value="${esc(group?.name || '')}" /></div></div>
          <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="gf-desc">说明（可选）</label><input id="gf-desc" class="m3-field-input" maxlength="120" value="${esc(group?.description || '')}" /></div></div>
          <div class="stack-sm"><span class="m3-label-medium muted">色标</span><div class="swatch-grid" id="gf-colors">${GROUP_COLORS.map((c) => `<button type="button" class="seed-swatch ${c.toLowerCase() === selectedColor.toLowerCase() ? 'selected' : ''}" style="background:${c};width:34px;height:34px;" data-color="${c}">${c.toLowerCase() === selectedColor.toLowerCase() ? icon('check', 16) : ''}</button>`).join('')}</div></div>
          <div class="setting-row"><span class="m3-body-medium">随启动自动拉起整组</span><label class="m3-switch"><input type="checkbox" id="gf-autostart" ${group?.autoStart ? 'checked' : ''} /><span class="m3-switch-track"><span class="m3-switch-thumb">${icon('check', 13)}</span></span></label></div>
          <div id="gf-error" class="rule-error-note hidden"></div>
        </div>
        <div class="m3-dialog-footer">
          <button type="button" class="m3-btn m3-btn-text" id="gf-cancel">取消</button>
          <button type="submit" class="m3-btn m3-btn-filled">${icon('check', 17)}<span>${isEdit ? '保存' : '创建'}</span></button>
        </div>
      </form>
    </div>
  `;
  root.querySelectorAll('#gf-colors button').forEach((btn) => {
    btn.addEventListener('click', () => {
      selectedColor = btn.dataset.color;
      root.querySelectorAll('#gf-colors button').forEach((b) => {
        const sel = b.dataset.color === selectedColor;
        b.classList.toggle('selected', sel);
        b.innerHTML = sel ? icon('check', 16) : '';
      });
    });
  });
  $('dialog-scrim').addEventListener('click', (e) => { if (e.target.id === 'dialog-scrim') closeOverlay(); });
  $('dialog-close').addEventListener('click', closeOverlay);
  $('gf-cancel').addEventListener('click', closeOverlay);
  $('group-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const payload = { name: $('gf-name').value.trim(), description: $('gf-desc').value.trim(), color: selectedColor, autoStart: $('gf-autostart').checked };
      const res = isEdit ? await api.updateGroup(group.id, payload) : await api.createGroup(payload);
      ui.state = res.state;
      closeOverlay();
      renderAll();
      showSnackbar(`已${isEdit ? '更新' : '创建'}隧道组「${res.group.name}」`);
    } catch (err) {
      $('gf-error').textContent = err.message;
      $('gf-error').classList.remove('hidden');
    }
  });
}

function openProviderDialog(provider = null, initialType = 'sakurafrp') {
  const s = ui.state;
  const st = s.settings;
  const isEdit = Boolean(provider);
  const isUpnp = provider?.type === 'upnp';
  let selType = provider?.type || initialType;

  const root = $('overlay-root');
  root.innerHTML = `
    <div class="m3-scrim" id="dialog-scrim">
      <form class="m3-dialog" id="provider-form" style="max-width: 580px;" role="dialog" aria-modal="true">
        <div class="m3-dialog-header">
          <h2 class="m3-headline-small" style="margin:0;">${isEdit ? `编辑供应商：${esc(provider.name)}` : '添加供应商'}</h2>
          <button type="button" class="m3-icon-btn" id="dialog-close">${icon('close', 20)}</button>
        </div>
        <div class="m3-dialog-body">
          <div class="form-row-2">
            <div class="m3-field">
              <div class="m3-field-box">
                <label class="m3-field-label" for="pf-name">名称 *</label>
                <input id="pf-name" class="m3-field-input" required maxlength="48" placeholder="${isUpnp ? 'UPnP' : '例如：主节点 / 备用线路'}" value="${esc(provider?.name || '')}" />
              </div>
            </div>
            <div class="m3-field">
              <div class="m3-field-box">
                <label class="m3-field-label" for="pf-type">供应商类型</label>
                <select id="pf-type" class="m3-field-select" ${isEdit ? 'disabled' : ''}>
                  ${
                    isUpnp
                      ? '<option value="upnp" selected>UPnP（内置默认）</option>'
                      : s.providerTypes.map((t) => `<option value="${esc(t.type)}" ${t.type === selType ? 'selected' : ''}>${esc(t.label)}</option>`).join('')
                  }
                </select>
              </div>
            </div>
          </div>

          <div class="m3-field">
            <div class="m3-field-box">
              <label class="m3-field-label" for="pf-desc">描述（备注）</label>
              <input id="pf-desc" class="m3-field-input" maxlength="160" placeholder="记录用途或账号说明" value="${esc(provider?.description || '')}" />
            </div>
          </div>

          <div id="pf-dynamic" class="stack-md"></div>
          <div id="pf-error" class="rule-error-note hidden"></div>
        </div>
        <div class="m3-dialog-footer">
          <button type="button" class="m3-btn m3-btn-text" id="pf-cancel">取消</button>
          <button type="submit" class="m3-btn m3-btn-filled">${icon('check', 17)}<span>${isEdit ? '保存' : '添加'}</span></button>
        </div>
      </form>
    </div>
  `;

  const renderDynamic = async () => {
    const box = $('pf-dynamic');
    if (selType === 'relay') {
      const cfg = provider?.config || {};
      box.innerHTML = `
        <div class="m3-body-medium">先在有公网 IPv4 的服务器上运行本项目的 relay.js。本机通过 TLS 主动连出，访客直接连接服务器开放的端口。无需 UPnP 或额外客户端。</div>
        <div class="form-row-2">
          <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="pf-host">服务器域名 / IPv4 *</label><input id="pf-host" required class="m3-field-input mono" placeholder="relay.example.com" value="${esc(cfg.host || '')}" /></div></div>
          <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="pf-port">TLS 控制端口 *</label><input id="pf-port" required type="number" min="1" max="65535" class="m3-field-input mono" value="${esc(cfg.port || 8443)}" /></div></div>
        </div>
        <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="pf-token">中转密钥</label><input id="pf-token" type="password" class="m3-field-input mono" ${cfg.hasToken ? '' : 'required'} placeholder="${cfg.hasToken ? '留空保留原密钥，换服务器时请重新输入' : '与 CIEVEL_RELAY_TOKEN 一致'}" /></div></div>
        <div class="stack-sm"><label class="m3-label-medium" for="pf-ca">自签名证书或 CA（PEM，使用公共 CA 时留空）</label><textarea class="m3-field-textarea mono" rows="3" id="pf-ca" placeholder="只粘贴公开证书，请勿填写私钥">${esc(cfg.ca || '')}</textarea></div>
      `;
      return;
    }
    if (selType === 'upnp') {
      const ifaceOpts = [
        `<option value="" ${!st.preferredInterface ? 'selected' : ''}>自动选择最佳局域网网卡 (${esc(s.preferredInterface?.address || '')})</option>`,
        ...s.interfaces.map((i) => `<option value="${esc(i.address)}" ${st.preferredInterface === i.address ? 'selected' : ''}>${esc(i.name)} — ${esc(i.address)}${i.isVirtual ? ' [虚拟/VPN]' : ''}</option>`),
      ].join('');
      box.innerHTML = `
        <div class="m3-title-small muted">UPnP 转发策略</div>
        <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="up-iface">首选局域网网卡</label><select id="up-iface" class="m3-field-select">${ifaceOpts}</select></div></div>
        <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="up-lease">默认租期</label><select id="up-lease" class="m3-field-select">${LEASE_OPTIONS.map((o) => `<option value="${o.value}" ${Number(st.defaultLeaseDuration) === o.value ? 'selected' : ''}>${o.label}</option>`).join('')}</select></div></div>
        ${[
          { id: 'up-renew', label: '到期前自动续租', checked: st.autoRenew },
          { id: 'up-fallback', label: '智能协商租期（兼容错误 725）', checked: st.autoFallbackPermanent },
          { id: 'up-ascii', label: 'ASCII 安全描述（兼容旧固件）', checked: st.asciiSafeDescription },
          { id: 'up-restore', label: '启动时自动恢复已启用隧道', checked: st.autoRestoreOnStart },
          { id: 'up-cleanup', label: '彻底退出时清理 UPnP 映射', checked: st.cleanupOnExit },
        ]
          .map((r) => `<div class="setting-row"><span class="m3-body-medium">${r.label}</span><label class="m3-switch"><input type="checkbox" id="${r.id}" ${r.checked ? 'checked' : ''} /><span class="m3-switch-track"><span class="m3-switch-thumb">${icon('check', 13)}</span></span></label></div>`)
          .join('')}
      `;
      return;
    }

    const meta = s.providerTypes.find((t) => t.type === selType) || s.providerTypes[0];
    const engine = selType === 'sakurafrp' ? 'frpc' : 'cloudflared';
    const currentBinPath = provider?.config?.binaryPath || '';
    const autoHint = s.binaries?.[engine] || {};

    box.innerHTML = `
      <div class="m3-field">
        <div class="m3-field-box">
          <label class="m3-field-label" for="pf-dash">控制面板 URL（点击卡片控制面板将在浏览器打开）</label>
          <input id="pf-dash" class="m3-field-input mono" value="${esc(provider?.dashboardUrl || meta.defaultDashboardUrl)}" />
        </div>
      </div>

      <div class="settings-card" style="padding:14px;">
        <div class="row-between">
          <span class="m3-title-small">${engine} 可执行文件 / 目录</span>
          <div class="row-center" style="gap:4px;">
            <button type="button" class="m3-btn m3-btn-text m3-btn-sm" id="pf-detect-bin">${icon('radar', 14)}<span>重新检测</span></button>
            ${desktop?.isDesktop ? `<button type="button" class="m3-btn m3-btn-tonal m3-btn-sm" id="pf-pick-dir">选目录</button><button type="button" class="m3-btn m3-btn-outlined m3-btn-sm" id="pf-pick-file">选文件</button>` : ''}
          </div>
        </div>
        <div class="m3-field">
          <div class="m3-field-box">
            <label class="m3-field-label" for="pf-bin">留空自动查找；可填目录或可执行文件路径</label>
            <input id="pf-bin" class="m3-field-input mono" value="${esc(currentBinPath)}" placeholder="${autoHint.found ? esc(autoHint.path) : `自动搜索 ${engine}`}" />
          </div>
        </div>
        <div id="pf-bin-status" class="m3-body-small muted mono">正在检测…</div>
      </div>

      ${
        selType === 'sakurafrp'
          ? `
        <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="pf-api">API Base URL</label><input id="pf-api" class="m3-field-input mono" value="${esc(provider?.config?.apiBaseUrl || 'https://api.natfrp.com/v4')}" /></div></div>
        <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="pf-token">访问密钥 (Token)</label><input id="pf-token" class="m3-field-input mono" type="password" placeholder="${provider?.config?.hasToken ? '留空保持当前已保存密钥' : '填写 SakuraFRP Access Key'}" /></div></div>
      `
          : `
        <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="pf-token">默认 Tunnel Token（可选，Zero Trust 用）</label><input id="pf-token" class="m3-field-input mono" type="password" placeholder="${provider?.config?.hasDefaultToken ? '留空保持当前 Token' : '不填也可使用 Quick Tunnel'}" /></div></div>
        <div class="form-row-2">
          <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="pf-host">默认域名备注</label><input id="pf-host" class="m3-field-input mono" value="${esc(provider?.config?.defaultHostname || '')}" placeholder="app.example.com" /></div></div>
          <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="pf-proto">传输协议</label><select id="pf-proto" class="m3-field-select"><option value="auto" ${provider?.config?.protocol === 'auto' ? 'selected' : ''}>自动</option><option value="http2" ${provider?.config?.protocol === 'http2' ? 'selected' : ''}>HTTP/2</option><option value="quic" ${provider?.config?.protocol === 'quic' ? 'selected' : ''}>QUIC</option></select></div></div>
        </div>
      `
      }
      <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="pf-args">额外启动参数（可选）</label><input id="pf-args" class="m3-field-input mono" value="${esc(provider?.config?.extraArgs || '')}" /></div></div>
    `;

    const refreshDetect = async () => {
      const statusEl = $('pf-bin-status');
      if (!statusEl) return;
      statusEl.textContent = `正在检测 ${engine}…`;
      try {
        const res = await api.detectBinary(engine, $('pf-bin').value.trim());
        if (res.found) {
          statusEl.textContent = `已找到：${res.path}${res.version ? `（${res.version}）` : ''}`;
          statusEl.style.color = 'var(--md-sys-color-success)';
        } else {
          statusEl.textContent = res.error || `未检测到 ${engine}，可点击「选目录 / 选文件」手动指定`;
          statusEl.style.color = 'var(--md-sys-color-warning)';
        }
      } catch (err) {
        statusEl.textContent = err.message;
      }
    };
    refreshDetect();
    $('pf-detect-bin').addEventListener('click', refreshDetect);
    $('pf-pick-dir')?.addEventListener('click', async () => {
      const dir = await desktop.pickDirectory({ title: `选择包含 ${engine} 的目录` });
      if (dir) { $('pf-bin').value = dir; refreshDetect(); }
    });
    $('pf-pick-file')?.addEventListener('click', async () => {
      const file = await desktop.pickFile({ title: `选择 ${engine} 可执行文件` });
      if (file) { $('pf-bin').value = file; refreshDetect(); }
    });
  };

  renderDynamic();
  $('pf-type')?.addEventListener('change', (e) => { selType = e.target.value; renderDynamic(); });
  $('dialog-scrim').addEventListener('click', (e) => { if (e.target.id === 'dialog-scrim') closeOverlay(); });
  $('dialog-close').addEventListener('click', closeOverlay);
  $('pf-cancel').addEventListener('click', closeOverlay);

  $('provider-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const name = $('pf-name').value.trim();
      const description = $('pf-desc').value.trim();
      let res;
      if (isUpnp) {
        res = await api.updateProvider('upnp', {
          name,
          description,
          upnpSettings: {
            preferredInterface: $('up-iface').value,
            defaultLeaseDuration: Number($('up-lease').value),
            autoRenew: $('up-renew').checked,
            autoFallbackPermanent: $('up-fallback').checked,
            asciiSafeDescription: $('up-ascii').checked,
            autoRestoreOnStart: $('up-restore').checked,
            cleanupOnExit: $('up-cleanup').checked,
          },
        });
      } else if (selType === 'relay') {
        const token = $('pf-token').value.trim();
        const config = {
          host: $('pf-host').value.trim(),
          port: Number($('pf-port').value),
          ca: $('pf-ca').value.trim(),
          ...(token ? { token } : {}),
        };
        res = isEdit ? await api.updateProvider(provider.id, { name, description, config })
          : await api.addProvider({ type: selType, name, description, config });
      } else {
        const tokenVal = $('pf-token').value.trim();
        const dashboardUrl = $('pf-dash').value.trim();
        const config =
          selType === 'sakurafrp'
            ? {
                apiBaseUrl: $('pf-api').value.trim() || 'https://api.natfrp.com/v4',
                binaryPath: $('pf-bin').value.trim(),
                extraArgs: $('pf-args').value.trim(),
                ...(tokenVal ? { token: tokenVal } : {}),
              }
            : {
                binaryPath: $('pf-bin').value.trim(),
                defaultHostname: $('pf-host').value.trim(),
                protocol: $('pf-proto').value,
                extraArgs: $('pf-args').value.trim(),
                ...(tokenVal ? { defaultToken: tokenVal } : {}),
              };
        res = isEdit
          ? await api.updateProvider(provider.id, { name, description, dashboardUrl, config })
          : await api.addProvider({ type: selType, name, description, dashboardUrl, config });
      }
      ui.state = res.state;
      closeOverlay();
      renderAll();
      showSnackbar(`已${isEdit ? '保存' : '添加'}供应商「${name}」`);
    } catch (err) {
      $('pf-error').textContent = err.message;
      $('pf-error').classList.remove('hidden');
    }
  });
}

function generateConfigPreview(engine, meta) {
  if (engine === 'frpc') {
    const lines = [];
    if (meta.serverAddr) lines.push(`serverAddr = "${meta.serverAddr}"`);
    if (meta.serverPort) lines.push(`serverPort = ${Number(meta.serverPort) || 7000}`);
    if (meta.authToken) lines.push(`auth.token = "${meta.authToken}"`);
    lines.push('');
    lines.push('[[proxies]]');
    lines.push(`name = "${meta.proxyName || 'tunnel'}"`);
    lines.push(`type = "${meta.proxyType || 'tcp'}"`);
    lines.push(`localIP = "${meta.localIP || '127.0.0.1'}"`);
    if (meta.localPort) lines.push(`localPort = ${Number(meta.localPort)}`);
    if (meta.remotePort && ['tcp', 'udp'].includes(meta.proxyType || 'tcp')) {
      lines.push(`remotePort = ${Number(meta.remotePort)}`);
    }
    if (meta.customDomains && ['http', 'https'].includes(meta.proxyType)) {
      lines.push(`customDomains = ["${meta.customDomains}"]`);
    }
    return lines.join('\n');
  }
  if (engine === 'ngrok') {
    const lines = ['version: "3"'];
    if (meta.authToken) lines.push(`agent:\n  authtoken: "${meta.authToken}"`);
    lines.push('tunnels:');
    lines.push(`  ${meta.proxyName || 'tunnel'}:`);
    lines.push(`    proto: ${meta.proxyType || 'http'}`);
    lines.push(`    addr: ${meta.localPort || meta.localIP || ''}`);
    if (meta.customDomains) lines.push(`    domain: ${meta.customDomains}`);
    return lines.join('\n');
  }
  if (engine === 'cloudflared') {
    const lines = [];
    if (meta.tunnelId) lines.push(`tunnel: ${meta.tunnelId}`);
    if (meta.credentialsFile) lines.push(`credentials-file: ${meta.credentialsFile}`);
    lines.push('ingress:');
    if (meta.customDomains) lines.push(`  - hostname: ${meta.customDomains}`);
    lines.push(`    service: ${meta.localUrl || (meta.localPort ? `http://${meta.localIP || '127.0.0.1'}:${meta.localPort}` : '')}`);
    lines.push('  - service: http_status:404');
    return lines.join('\n');
  }
  return '';
}

function openTunnelDialog({ tunnel = null, groupId = '', preset = null, providerId = '' } = {}) {
  const s = ui.state;
  const preferredIp = s.preferredInterface?.address || '127.0.0.1';
  const defaultLease = s.settings.defaultLeaseDuration ?? 86400;
  const isEdit = Boolean(tunnel);

  let mode = tunnel?.mode || 'provider';
  let selProviderId = tunnel?.providerId || providerId || s.providers[0]?.id || 'upnp';
  if (!s.providers.some((p) => p.id === selProviderId)) selProviderId = s.providers[0]?.id || 'upnp';
  let selGroupId = tunnel?.groupId || groupId || s.groups[0]?.id || '';
  let selProtocol = preset?.protocol || tunnel?.protocol || 'TCP';
  let selLease = Number(tunnel?.leaseDuration ?? defaultLease);
  let selCfMode = tunnel?.cfMode || 'quick';
  let selEngine = tunnel?.configEngine || 'frpc';
  let manualConfigEdited = Boolean(tunnel?.configContent);

  const root = $('overlay-root');
  root.innerHTML = `
    <div class="m3-scrim" id="dialog-scrim">
      <form class="m3-dialog" id="tunnel-form" style="max-width: 640px;" role="dialog" aria-modal="true">
        <div class="m3-dialog-header">
          <div class="stack-sm" style="gap: 2px;">
            <h2 class="m3-headline-small" style="margin:0;">${isEdit ? '编辑隧道' : '新建隧道'}</h2>
            <span class="m3-body-small muted">供应商模式仅展示该供应商支持的选项；配置文件模式填写基本信息即可实时预览配置。</span>
          </div>
          <button type="button" class="m3-icon-btn" id="dialog-close">${icon('close', 20)}</button>
        </div>

        <div class="m3-dialog-body">
          <div class="form-row-2">
            <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="tf-name">隧道名称 *</label><input id="tf-name" class="m3-field-input" required maxlength="48" placeholder="例如：我的 Web 服务 / 游戏联机" value="${esc(preset?.name || tunnel?.name || '')}" /></div></div>
            <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="tf-group">所属隧道组</label><select id="tf-group" class="m3-field-select">${s.groups.map((g) => `<option value="${esc(g.id)}" ${g.id === selGroupId ? 'selected' : ''}>${esc(g.name)}</option>`).join('')}</select></div></div>
          </div>

          <div class="m3-segmented" id="tf-mode-seg">
            <button type="button" class="m3-segmented-btn ${mode === 'provider' ? 'selected' : ''}" data-mode="provider">${mode === 'provider' ? icon('check', 15) : ''}<span>供应商</span></button>
            <button type="button" class="m3-segmented-btn ${mode === 'config' ? 'selected' : ''}" data-mode="config">${mode === 'config' ? icon('check', 15) : ''}<span>配置文件</span></button>
          </div>

          <div id="tf-provider-picker" class="m3-field ${mode === 'provider' ? '' : 'hidden'}">
            <div class="m3-field-box">
              <label class="m3-field-label" for="tf-provider">选择供应商</label>
              <select id="tf-provider" class="m3-field-select">
                ${s.providers.map((p) => `<option value="${esc(p.id)}" ${p.id === selProviderId ? 'selected' : ''}>${esc(p.name)}（${esc(s.providerTypes.find(type => type.type === p.type)?.label || 'UPnP')}）</option>`).join('')}
              </select>
            </div>
          </div>

          <div id="tf-dynamic-fields" class="stack-md"></div>

          <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="tf-notes">备注（可选）</label><input id="tf-notes" class="m3-field-input" maxlength="240" value="${esc(tunnel?.notes || '')}" /></div></div>

          ${!isEdit ? `<div class="setting-row"><span class="m3-body-medium" style="font-weight:500;">创建后立即启动</span><label class="m3-switch"><input type="checkbox" id="tf-start-now" checked /><span class="m3-switch-track"><span class="m3-switch-thumb">${icon('check', 13)}</span></span></label></div>` : ''}
          <div id="tf-error" class="rule-error-note hidden"></div>
        </div>

        <div class="m3-dialog-footer">
          <button type="button" class="m3-btn m3-btn-text" id="tf-cancel">取消</button>
          <button type="submit" class="m3-btn m3-btn-filled" id="tf-submit">${icon('check', 17)}<span>${isEdit ? '保存' : '创建隧道'}</span></button>
        </div>
      </form>
    </div>
  `;

  const renderDynamicFields = () => {
    const box = $('tf-dynamic-fields');
    if (mode === 'config') {
      const m = tunnel?.configMeta || {};
      const engMeta = s.configEngines.find((e) => e.id === selEngine) || s.configEngines[0];
      box.innerHTML = `
        <div class="form-row-2">
          <div class="m3-field">
            <div class="m3-field-box">
              <label class="m3-field-label" for="tf-engine">配置类型</label>
              <select id="tf-engine" class="m3-field-select">
                ${s.configEngines.map((e) => `<option value="${esc(e.id)}" ${e.id === selEngine ? 'selected' : ''}>${esc(e.label)}</option>`).join('')}
              </select>
            </div>
          </div>
          <div class="m3-field">
            <div class="m3-field-box">
              <label class="m3-field-label" for="tf-bin-path">可执行文件 / 目录（留空自动查找）</label>
              <input id="tf-bin-path" class="m3-field-input mono" value="${esc(tunnel?.customBinaryPath || '')}" />
            </div>
          </div>
        </div>

        <div id="tf-cfg-form" class="stack-md"></div>

        <div class="stack-sm" style="gap: 6px;">
          <div class="row-between">
            <span class="m3-label-medium muted">配置文件预览（可直接编辑）</span>
            <div class="row-center" style="gap: 4px;">
              ${desktop?.isDesktop ? `<button type="button" class="m3-btn m3-btn-text m3-btn-sm" id="tf-pick-cfg">${icon('folder_open', 14)}<span>导入本地文件</span></button>` : ''}
              <button type="button" class="m3-btn m3-btn-text m3-btn-sm" id="tf-regen-cfg">按上方信息重新生成</button>
            </div>
          </div>
          <textarea id="tf-cfg-content" class="m3-field-textarea mono" rows="7">${esc(tunnel?.configContent || '')}</textarea>
          <input id="tf-cfg-path" type="hidden" value="${esc(tunnel?.configPath || '')}" />
        </div>

        <div class="m3-field">
          <div class="m3-field-box">
            <label class="m3-field-label" for="tf-args">启动参数模板（{config} 会替换为文件路径）</label>
            <input id="tf-args" class="m3-field-input mono" value="${esc(tunnel?.customArgs || engMeta.defaultArgs)}" />
          </div>
        </div>
      `;

      const collectMeta = () => ({
        serverAddr: $('cm-server')?.value?.trim() || '',
        serverPort: $('cm-server-port')?.value?.trim() || '',
        authToken: $('cm-token')?.value?.trim() || '',
        proxyName: $('cm-proxy-name')?.value?.trim() || '',
        proxyType: $('cm-proxy-type')?.value || 'tcp',
        localIP: $('cm-local-ip')?.value?.trim() || '',
        localPort: $('cm-local-port')?.value?.trim() || '',
        remotePort: $('cm-remote-port')?.value?.trim() || '',
        customDomains: $('cm-domain')?.value?.trim() || '',
        tunnelId: $('cm-tunnel-id')?.value?.trim() || '',
        credentialsFile: $('cm-creds')?.value?.trim() || '',
        localUrl: $('cm-local-url')?.value?.trim() || '',
      });

      const syncPreview = (force = false) => {
        if (force) manualConfigEdited = false;
        if (!manualConfigEdited && selEngine !== 'custom') {
          $('tf-cfg-content').value = generateConfigPreview(selEngine, collectMeta());
        }
      };

      const renderEngineFields = () => {
        const area = $('tf-cfg-form');
        if (selEngine === 'frpc') {
          area.innerHTML = `
            <div class="form-row-2">
              <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="cm-server">服务器地址</label><input id="cm-server" class="m3-field-input mono" value="${esc(m.serverAddr || '')}" placeholder="frp.example.com" /></div></div>
              <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="cm-server-port">服务器端口</label><input id="cm-server-port" class="m3-field-input mono" type="number" value="${esc(m.serverPort || '7000')}" /></div></div>
            </div>
            <div class="form-row-2">
              <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="cm-token">认证 Token（可选）</label><input id="cm-token" class="m3-field-input mono" type="password" value="${esc(m.authToken || '')}" /></div></div>
              <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="cm-proxy-type">代理类型</label><select id="cm-proxy-type" class="m3-field-select">${['tcp', 'udp', 'http', 'https', 'stcp', 'xtcp', 'sudp'].map((x) => `<option value="${x}" ${(m.proxyType || 'tcp') === x ? 'selected' : ''}>${x.toUpperCase()}</option>`).join('')}</select></div></div>
            </div>
            <div class="form-row-2">
              <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="cm-local-ip">本地 IP</label><input id="cm-local-ip" class="m3-field-input mono" value="${esc(m.localIP || '127.0.0.1')}" /></div></div>
              <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="cm-local-port">本地端口</label><input id="cm-local-port" class="m3-field-input mono" type="number" value="${esc(m.localPort || preset?.internalPort || '')}" /></div></div>
            </div>
            <div class="form-row-2">
              <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="cm-remote-port">远端端口（TCP/UDP）</label><input id="cm-remote-port" class="m3-field-input mono" type="number" value="${esc(m.remotePort || '')}" /></div></div>
              <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="cm-domain">自定义域名（HTTP/HTTPS）</label><input id="cm-domain" class="m3-field-input mono" value="${esc(m.customDomains || '')}" /></div></div>
            </div>
            <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="cm-proxy-name">代理名称</label><input id="cm-proxy-name" class="m3-field-input mono" value="${esc(m.proxyName || 'web')}" /></div></div>
          `;
        } else if (selEngine === 'ngrok') {
          area.innerHTML = `
            <div class="form-row-2">
              <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="cm-token">Authtoken（可选）</label><input id="cm-token" class="m3-field-input mono" type="password" value="${esc(m.authToken || '')}" /></div></div>
              <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="cm-proxy-type">隧道类型</label><select id="cm-proxy-type" class="m3-field-select">${['http', 'tcp', 'tls'].map((x) => `<option value="${x}" ${(m.proxyType || 'http') === x ? 'selected' : ''}>${x.toUpperCase()}</option>`).join('')}</select></div></div>
            </div>
            <div class="form-row-2">
              <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="cm-local-port">本地端口或地址</label><input id="cm-local-port" class="m3-field-input mono" value="${esc(m.localPort || preset?.internalPort || '')}" placeholder="8080" /></div></div>
              <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="cm-domain">绑定域名（可选）</label><input id="cm-domain" class="m3-field-input mono" value="${esc(m.customDomains || '')}" /></div></div>
            </div>
            <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="cm-proxy-name">隧道名称</label><input id="cm-proxy-name" class="m3-field-input mono" value="${esc(m.proxyName || 'app')}" /></div></div>
          `;
        } else if (selEngine === 'cloudflared') {
          area.innerHTML = `
            <div class="form-row-2">
              <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="cm-tunnel-id">Tunnel ID</label><input id="cm-tunnel-id" class="m3-field-input mono" value="${esc(m.tunnelId || '')}" /></div></div>
              <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="cm-creds">凭证 JSON 路径</label><input id="cm-creds" class="m3-field-input mono" value="${esc(m.credentialsFile || '')}" /></div></div>
            </div>
            <div class="form-row-2">
              <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="cm-domain">访问域名</label><input id="cm-domain" class="m3-field-input mono" value="${esc(m.customDomains || '')}" placeholder="app.example.com" /></div></div>
              <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="cm-local-url">本地服务地址</label><input id="cm-local-url" class="m3-field-input mono" value="${esc(m.localUrl || (preset?.internalPort ? `http://127.0.0.1:${preset.internalPort}` : ''))}" placeholder="http://127.0.0.1:8080" /></div></div>
            </div>
          `;
        } else {
          area.innerHTML = `<div class="m3-body-small muted">自定义命令模式：填写可执行文件路径、参数模板和下方配置文件内容即可启动。</div>`;
        }
        area.querySelectorAll('input, select').forEach((el) => {
          el.addEventListener('input', () => syncPreview(false));
          el.addEventListener('change', () => syncPreview(false));
        });
        syncPreview(false);
      };

      renderEngineFields();
      $('tf-engine').addEventListener('change', (e) => {
        selEngine = e.target.value;
        const meta2 = s.configEngines.find((x) => x.id === selEngine);
        if (meta2) $('tf-args').value = meta2.defaultArgs;
        manualConfigEdited = false;
        renderEngineFields();
      });
      $('tf-cfg-content').addEventListener('input', () => { manualConfigEdited = true; });
      $('tf-regen-cfg').addEventListener('click', () => syncPreview(true));
      $('tf-pick-cfg')?.addEventListener('click', async () => {
        const picked = await desktop.pickFile({ title: '选择本地配置文件' });
        if (picked) { $('tf-cfg-path').value = picked; showSnackbar(`已关联配置文件: ${picked}`); }
      });
      return;
    }

    // Provider mode — strictly tailored to selected provider instance!
    const provider = s.providers.find((p) => p.id === selProviderId) || s.providers[0];
    if (provider.type === 'relay') {
      if (!provider.supportedProtocols.includes(selProtocol)) selProtocol = 'TCP';
      box.innerHTML = `
        <div class="notice-banner warning">${icon('warning', 20)}<div>启动后，任何人都可以通过 ${esc(provider.config.host)} 的公网端口访问目标服务。请确认服务已开启必要的身份验证。</div></div>
        <div class="form-row-2">
          <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="tf-proto">转发协议</label><select id="tf-proto" class="m3-field-select">${provider.supportedProtocols.map(p => `<option value="${p}" ${p === selProtocol ? 'selected' : ''}>${protoLabel(p)}</option>`).join('')}</select></div></div>
          <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="tf-ext-port">公网端口 *</label><input id="tf-ext-port" class="m3-field-input mono" type="number" required min="1" max="65535" value="${esc(preset?.externalPort || tunnel?.externalPort || '')}" /></div></div>
        </div>
        <div class="form-row-2">
          <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="tf-client">目标 IPv4 *</label><input id="tf-client" class="m3-field-input mono" required value="${esc(tunnel?.internalClient || '127.0.0.1')}" /></div></div>
          <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="tf-int-port">目标端口 *</label><input id="tf-int-port" class="m3-field-input mono" type="number" required min="1" max="65535" value="${esc(preset?.internalPort || tunnel?.internalPort || '')}" /></div></div>
        </div>
        <span class="m3-body-small muted">公网端口需在中转服务器的允许列表和防火墙中放行。转发到本机时可填 127.0.0.1。</span>`;
      return;
    }
    if (!provider) {
      box.innerHTML = `<div class="notice-banner warning">暂无可用供应商，请先前往「供应商」页面添加。</div>`;
      return;
    }

    if (provider.type === 'upnp') {
      if (!provider.supportedProtocols.includes(selProtocol)) selProtocol = 'TCP';
      const ipList = s.interfaces.map((i) => `<option value="${esc(i.address)}">${esc(i.name)}</option>`).join('');
      const extVal = preset?.externalPort ?? tunnel?.externalPort ?? '';
      const intVal = preset?.internalPort ?? tunnel?.internalPort ?? extVal;
      box.innerHTML = `
        <div class="stack-sm" style="gap:6px;">
          <span class="m3-label-medium muted">转发协议</span>
          <div class="m3-chip-group" id="tf-upnp-proto">
            ${provider.supportedProtocols.map((pr) => `<button type="button" class="m3-chip ${selProtocol === pr ? 'selected' : ''}" data-proto="${pr}">${selProtocol === pr ? icon('check', 14) : ''}${protoLabel(pr)}</button>`).join('')}
          </div>
        </div>
        <div class="form-row-2">
          <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="tf-ext-port">外网端口 *</label><input id="tf-ext-port" class="m3-field-input mono" style="padding-right:44px;" type="number" min="1" max="65535" required value="${esc(extVal)}" /><div class="m3-field-suffix"><button type="button" class="m3-icon-btn m3-icon-btn-sm" id="tf-rand-port" title="随机空闲端口">${icon('dice', 18)}</button></div></div></div>
          <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="tf-int-port">内网端口 *</label><input id="tf-int-port" class="m3-field-input mono" type="number" min="1" max="65535" required value="${esc(intVal)}" /></div></div>
        </div>
        <div class="form-row-2">
          <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="tf-client">内网目标 IPv4 *</label><input id="tf-client" class="m3-field-input mono" required list="local-ip-list" value="${esc(tunnel?.internalClient || preferredIp)}" /><datalist id="local-ip-list">${ipList}</datalist></div></div>
          <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="tf-desc">路由器描述</label><input id="tf-desc" class="m3-field-input" maxlength="63" value="${esc(preset?.description || tunnel?.description || '')}" /></div></div>
        </div>
        <div id="tf-client-warn" class="notice-banner warning hidden" style="padding:10px 14px;align-items:center;">
          ${icon('warning', 18)}
          <span class="m3-body-small" style="flex:1;">不能填写回环地址 <strong>127.0.0.1</strong>（部分路由器固件可能误报 718）。</span>
          <button type="button" class="m3-btn m3-btn-tonal m3-btn-sm" id="tf-fix-ip">填入 ${esc(preferredIp)}</button>
        </div>
        <div class="stack-sm" style="gap:6px;"><span class="m3-label-medium muted">租期</span><div class="m3-chip-group" id="tf-lease-chips">${LEASE_OPTIONS.map((o) => `<button type="button" class="m3-chip ${selLease === o.value ? 'selected' : ''}" data-lease="${o.value}">${o.label}</button>`).join('')}</div></div>
      `;
      box.querySelectorAll('#tf-upnp-proto button').forEach((btn) => btn.addEventListener('click', () => { selProtocol = btn.dataset.proto; renderDynamicFields(); }));
      const syncWarn = () => $('tf-client-warn').classList.toggle('hidden', Boolean(s.activeGateway?.isMock) || !$('tf-client').value.trim().startsWith('127.'));
      syncWarn();
      $('tf-client').addEventListener('input', syncWarn);
      $('tf-fix-ip').addEventListener('click', () => { $('tf-client').value = preferredIp; syncWarn(); });
      $('tf-rand-port').addEventListener('click', async () => {
        const { port } = await api.suggestPort(selProtocol);
        $('tf-ext-port').value = String(port);
        if (!$('tf-int-port').value) $('tf-int-port').value = String(port);
      });
      box.querySelectorAll('#tf-lease-chips button').forEach((btn) => btn.addEventListener('click', () => {
        selLease = Number(btn.dataset.lease);
        box.querySelectorAll('#tf-lease-chips button').forEach((b) => b.classList.toggle('selected', Number(b.dataset.lease) === selLease));
      }));
      return;
    }

    if (provider.type === 'sakurafrp') {
      if (!provider.supportedProtocols.includes(selProtocol)) selProtocol = 'TCP';
      const cached = provider.config?.cachedTunnels || [];
      box.innerHTML = `
        <div class="m3-chip-group" id="tf-sakura-proto">${provider.supportedProtocols.map((pr) => `<button type="button" class="m3-chip ${selProtocol === pr ? 'selected' : ''}" data-proto="${pr}">${selProtocol === pr ? icon('check', 14) : ''}${pr}</button>`).join('')}</div>
        ${cached.length ? `<div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="tf-sakura-pick">从已同步远端隧道选择</label><select id="tf-sakura-pick" class="m3-field-select"><option value="">— 手动输入 —</option>${cached.map((rt) => `<option value="${esc(rt.id)}">#${esc(rt.id)} ${esc(rt.name)} (${esc(rt.type)})</option>`).join('')}</select></div></div>` : ''}
        <div class="form-row-2">
          <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="tf-remote-id">远端隧道 ID *</label><input id="tf-remote-id" class="m3-field-input mono" required value="${esc(tunnel?.remoteTunnelId || '')}" /></div></div>
          <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="tf-remote-addr">远端地址备注</label><input id="tf-remote-addr" class="m3-field-input mono" value="${esc(tunnel?.remoteAddress || '')}" /></div></div>
        </div>
        <div class="form-row-2">
          <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="tf-client">本地 IP</label><input id="tf-client" class="m3-field-input mono" value="${esc(tunnel?.internalClient || '127.0.0.1')}" /></div></div>
          <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="tf-int-port">本地端口</label><input id="tf-int-port" class="m3-field-input mono" type="number" value="${esc(tunnel?.internalPort || preset?.internalPort || '')}" /></div></div>
        </div>
      `;
      box.querySelectorAll('#tf-sakura-proto button').forEach((btn) => btn.addEventListener('click', () => { selProtocol = btn.dataset.proto; renderDynamicFields(); }));
      $('tf-sakura-pick')?.addEventListener('change', (e) => {
        const picked = cached.find((x) => String(x.id) === e.target.value);
        if (!picked) return;
        $('tf-remote-id').value = String(picked.id);
        $('tf-remote-addr').value = picked.remote || '';
        $('tf-client').value = picked.localIp || '127.0.0.1';
        $('tf-int-port').value = String(picked.localPort || '');
      });
      return;
    }

    if (provider.type === 'cloudflare') {
      if (!provider.supportedProtocols.includes(selProtocol)) selProtocol = 'HTTP';
      box.innerHTML = `
        <div class="m3-segmented" id="tf-cf-mode">
          <button type="button" class="m3-segmented-btn ${selCfMode === 'quick' ? 'selected' : ''}" data-cf="quick">Quick Tunnel (临时域名)</button>
          <button type="button" class="m3-segmented-btn ${selCfMode === 'token' ? 'selected' : ''}" data-cf="token">Zero Trust Token</button>
        </div>
        ${
          selCfMode === 'quick'
            ? `<div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="tf-local-url">本地服务地址 *</label><input id="tf-local-url" class="m3-field-input mono" required value="${esc(tunnel?.localUrl || (preset?.internalPort ? `http://127.0.0.1:${preset.internalPort}` : 'http://127.0.0.1:8080'))}" /></div></div>`
            : `<div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="tf-cf-token">Tunnel Token（留空用供应商默认）</label><input id="tf-cf-token" class="m3-field-input mono" type="password" value="${esc(tunnel?.cloudflareToken || '')}" /></div></div>
               <div class="m3-field"><div class="m3-field-box"><label class="m3-field-label" for="tf-cf-host">域名备注</label><input id="tf-cf-host" class="m3-field-input mono" value="${esc(tunnel?.hostname || '')}" /></div></div>`
        }
      `;
      box.querySelectorAll('#tf-cf-mode button').forEach((btn) => btn.addEventListener('click', () => { selCfMode = btn.dataset.cf; renderDynamicFields(); }));
    }
  };

  renderDynamicFields();
  root.querySelectorAll('#tf-mode-seg button').forEach((btn) => {
    btn.addEventListener('click', () => {
      mode = btn.dataset.mode;
      root.querySelectorAll('#tf-mode-seg button').forEach((b) => {
        const sel = b.dataset.mode === mode;
        b.classList.toggle('selected', sel);
        b.innerHTML = `${sel ? icon('check', 15) : ''}<span>${b.dataset.mode === 'provider' ? '供应商' : '配置文件'}</span>`;
      });
      $('tf-provider-picker').classList.toggle('hidden', mode !== 'provider');
      renderDynamicFields();
    });
  });
  $('tf-provider')?.addEventListener('change', (e) => { selProviderId = e.target.value; renderDynamicFields(); });
  $('dialog-scrim').addEventListener('click', (e) => { if (e.target.id === 'dialog-scrim') closeOverlay(); });
  $('dialog-close').addEventListener('click', closeOverlay);
  $('tf-cancel').addEventListener('click', closeOverlay);

  $('tunnel-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errBox = $('tf-error');
    errBox.classList.add('hidden');
    $('tf-submit').disabled = true;

    const payload = {
      name: $('tf-name').value.trim(),
      groupId: $('tf-group').value,
      mode,
      notes: $('tf-notes').value.trim(),
      ...(!isEdit ? { startNow: $('tf-start-now').checked } : {}),
    };

    if (mode === 'config') {
      payload.configEngine = selEngine;
      payload.customBinaryPath = $('tf-bin-path').value.trim();
      payload.configPath = $('tf-cfg-path').value.trim();
      payload.configContent = $('tf-cfg-content').value;
      payload.customArgs = $('tf-args').value.trim();
      payload.configMeta = {
        serverAddr: $('cm-server')?.value?.trim() || '',
        serverPort: $('cm-server-port')?.value?.trim() || '',
        authToken: $('cm-token')?.value?.trim() || '',
        proxyName: $('cm-proxy-name')?.value?.trim() || '',
        proxyType: $('cm-proxy-type')?.value || '',
        localIP: $('cm-local-ip')?.value?.trim() || '',
        localPort: $('cm-local-port')?.value?.trim() || '',
        remotePort: $('cm-remote-port')?.value?.trim() || '',
        customDomains: $('cm-domain')?.value?.trim() || '',
        tunnelId: $('cm-tunnel-id')?.value?.trim() || '',
        credentialsFile: $('cm-creds')?.value?.trim() || '',
        localUrl: $('cm-local-url')?.value?.trim() || '',
      };
    } else {
      const provider = s.providers.find((p) => p.id === selProviderId);
      payload.providerId = selProviderId;
      payload.protocol = selProtocol;
      if (provider?.type === 'relay') {
        payload.protocol = $('tf-proto').value;
        payload.externalPort = Number($('tf-ext-port').value);
        payload.internalPort = Number($('tf-int-port').value);
        payload.internalClient = $('tf-client').value.trim();
      } else if (provider?.type === 'upnp') {
        payload.externalPort = Number($('tf-ext-port').value);
        payload.internalPort = Number($('tf-int-port').value);
        payload.internalClient = $('tf-client').value.trim();
        payload.description = $('tf-desc').value.trim() || payload.name;
        payload.leaseDuration = selLease;
      } else if (provider?.type === 'sakurafrp') {
        payload.remoteTunnelId = $('tf-remote-id').value.trim();
        payload.remoteAddress = $('tf-remote-addr').value.trim();
        payload.internalClient = $('tf-client').value.trim();
        payload.internalPort = Number($('tf-int-port').value) || 0;
      } else if (provider?.type === 'cloudflare') {
        payload.cfMode = selCfMode;
        if (selCfMode === 'quick') payload.localUrl = $('tf-local-url').value.trim();
        else {
          payload.cloudflareToken = $('tf-cf-token').value.trim();
          payload.hostname = $('tf-cf-host').value.trim();
        }
      }
    }

    try {
      const res = isEdit ? await api.updateTunnel(tunnel.id, payload) : await api.createTunnel(payload);
      ui.state = res.state;
      closeOverlay();
      renderAll();
      showSnackbar(res.tunnel?.runtime?.error ? `提示：${res.tunnel.runtime.error}` : `已${isEdit ? '更新' : '创建'}隧道「${res.tunnel.name}」`);
    } catch (err) {
      errBox.textContent = err.message;
      errBox.classList.remove('hidden');
      $('tf-submit').disabled = false;
    }
  });
}

function openTunnelDetailSheet(tunnelId) {
  const t = ui.state?.tunnels?.find((x) => x.id === tunnelId);
  if (!t) return;
  ui.detailTunnelId = tunnelId;

  const meta = statusMeta(t.runtime.status);
  const endpoint = tunnelEndpointText(t);
  const isUpnp = t.mode === 'provider' && t.providerType === 'upnp';
  const isRelay = t.providerType === 'relay';
  const fw = t.runtime.firewall;
  const procLogs = t.runtime.processLogs || [];

  $('overlay-root').innerHTML = `
    <div class="m3-sheet-scrim" id="sheet-scrim">
      <aside class="m3-side-sheet" role="dialog" aria-modal="true">
        <div class="m3-sheet-header">
          <div class="stack-sm" style="gap:4px;min-width:0;">
            <h2 class="m3-title-large" style="margin:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(t.name)}</h2>
            <div class="row-center" style="flex-wrap:wrap;">${providerBadge(t)}<span class="m3-badge ${meta.badgeClass}"><span class="m3-badge-dot"></span>${meta.label}</span><span class="proto-pill ${protoBadgeClass(t.protocol)}">${protoLabel(t.protocol)}</span></div>
          </div>
          <button class="m3-icon-btn" id="sheet-close">${icon('close', 20)}</button>
        </div>
        <div class="m3-sheet-body">
          <div class="rule-mapping-route mono" style="justify-content:center;">
            <button class="route-endpoint" data-sheet-copy="${esc(endpoint)}" ${(isRelay || isUpnp) && !t.runtime.publicUrl ? 'disabled' : ''}>${esc(endpoint)} ${icon('copy', 13)}</button>
            <span class="muted">${icon('arrow_forward', 14)}</span>
            <span style="font-weight:600;">${esc(tunnelTargetText(t))}</span>
          </div>
          ${t.runtime.error ? `<div class="rule-error-note">${esc(t.runtime.error)}</div>` : ''}
          <div class="row-center" style="flex-wrap:wrap;">
            <button class="m3-btn ${t.enabled ? 'm3-btn-tonal' : 'm3-btn-filled'} m3-btn-sm" id="sheet-toggle">${icon(t.enabled ? 'stop' : 'play', 16)}<span>${t.enabled ? '停止隧道' : '启动隧道'}</span></button>
            ${isUpnp ? `<button class="m3-btn m3-btn-outlined m3-btn-sm" id="sheet-renew" ${t.enabled ? '' : 'disabled'}>${icon('sync', 16)}<span>续租</span></button>` : ''}
            ${t.internalPort > 0 ? `<button class="m3-btn m3-btn-outlined m3-btn-sm" id="sheet-probe">${icon('radar', 16)}<span>探测本地</span></button>` : ''}
            ${/^https?:\/\//i.test(t.runtime.publicUrl || '') ? `<button class="m3-btn m3-btn-tonal m3-btn-sm" id="sheet-open-url">${icon('open_in_new', 16)}<span>打开链接</span></button>` : ''}
          </div>
          <div class="settings-card" style="padding:16px;">
            <div class="kv-list">
              <span class="kv-key">所属隧道组</span><span class="kv-val">${esc(t.groupName)}</span>
              ${t.runtime.pid ? `<span class="kv-key">PID</span><span class="kv-val mono">${t.runtime.pid}</span>` : ''}
              ${isUpnp ? `<span class="kv-key">租期</span><span class="kv-val tabular">${t.runtime.status === 'active' ? (t.runtime.expiresAt ? formatCountdown(t.runtime.expiresAt) : '永久') : formatDuration(t.leaseDuration)}</span>` : ''}
              ${t.internalPort > 0 ? `<span class="kv-key">本地探测</span><span class="kv-val">${renderProbeBadge(t.runtime.localProbe)}</span>` : ''}
              <span class="kv-key">最近应用</span><span class="kv-val tabular">${formatDateTime(t.runtime.lastAppliedAt)}</span>
            </div>
          </div>
          ${t.runtime.warning ? `<div class="notice-banner warning">${esc(t.runtime.warning)}</div>` : ''}
          ${isRelay ? '<div class="m3-body-small muted">运行中表示服务器已绑定公网端口。请从外网连接上方地址验证服务，重连记录见设置日志。</div>' : ''}
          ${!isUpnp && !isRelay ? `<div class="settings-card" style="padding:16px;"><div class="row-between"><span class="m3-title-small">进程输出</span><button class="m3-btn m3-btn-text m3-btn-sm" id="sheet-refresh-logs">刷新</button></div><div class="proc-log-box" id="proc-log-box">${procLogs.length ? procLogs.map((l) => `<div class="${l.stream}">${esc(l.text)}</div>`).join('') : '<span class="muted">暂无输出</span>'}</div></div>` : ''}
          ${fw ? `<div class="settings-card" style="padding:16px;"><div class="row-between"><span class="m3-title-small">Windows 防火墙放行</span><button class="m3-btn m3-btn-text m3-btn-sm" data-sheet-copy="${esc(fw.netsh)}">${icon('copy', 14)}<span>复制</span></button></div><pre class="code-block">${esc(fw.netsh)}</pre></div>` : ''}
          <div class="row-between" style="margin-top:auto;">
            <button class="m3-btn m3-btn-danger-tonal m3-btn-sm" id="sheet-delete">${icon('delete', 16)}<span>删除</span></button>
            <button class="m3-btn m3-btn-filled m3-btn-sm" id="sheet-edit">${icon('edit', 16)}<span>编辑</span></button>
          </div>
        </div>
      </aside>
    </div>
  `;

  $('sheet-scrim').addEventListener('click', (e) => { if (e.target.id === 'sheet-scrim') closeOverlay(); });
  $('sheet-close').addEventListener('click', closeOverlay);
  $('overlay-root').querySelectorAll('[data-sheet-copy]').forEach((el) => el.addEventListener('click', () => copyText(el.dataset.sheetCopy)));
  $('sheet-open-url')?.addEventListener('click', () => openExternalUrl(t.runtime.publicUrl));
  $('sheet-toggle').addEventListener('click', async () => { await toggleTunnel(t.id, !t.enabled); if (ui.detailTunnelId === t.id) openTunnelDetailSheet(t.id); });
  $('sheet-renew')?.addEventListener('click', async () => { const res = await api.renewTunnel(t.id); ui.state = res.state; renderAll(); openTunnelDetailSheet(t.id); });
  $('sheet-probe')?.addEventListener('click', async () => { const res = await api.probeTunnel(t.id); ui.state = res.state; renderAll(); openTunnelDetailSheet(t.id); });
  $('sheet-refresh-logs')?.addEventListener('click', async () => {
    const data = await api.getTunnelLogs(t.id);
    const box = $('proc-log-box');
    if (box) box.innerHTML = data.logs.length ? data.logs.map((l) => `<div class="${l.stream}">${esc(l.text)}</div>`).join('') : '<span class="muted">暂无输出</span>';
  });
  $('sheet-edit').addEventListener('click', () => { closeOverlay(); openTunnelDialog({ tunnel: t }); });
  $('sheet-delete').addEventListener('click', () => {
    closeOverlay();
    openConfirmDialog({
      title: '删除隧道',
      message: `确定删除「${t.name}」吗？`,
      confirmLabel: '删除',
      danger: true,
      onConfirm: async () => { const res = await api.deleteTunnel(t.id); ui.state = res.state; renderAll(); showSnackbar(`已删除「${t.name}」`); },
    });
  });
}

// ---------- Actions ----------

async function toggleTunnel(id, enable) {
  ui.busyIds.add(id);
  renderAll();
  try {
    const res = enable ? await api.startTunnel(id) : await api.stopTunnel(id);
    ui.state = res.state;
    showSnackbar(enable ? (res.tunnel.runtime.error ? `提示：${res.tunnel.runtime.error}` : `已启动「${res.tunnel.name}」`) : `已停止「${res.tunnel.name}」`);
  } catch (err) {
    showSnackbar(`操作失败: ${err.message}`);
  } finally {
    ui.busyIds.delete(id);
    renderAll();
  }
}

async function saveSettingsPatch(patch, toast = '') {
  try {
    const res = await api.updateSettings(patch);
    ui.state = res.state;
    updateTheme(res.settings);
    renderAll();
    if (toast) showSnackbar(toast);
  } catch (err) {
    showSnackbar(`保存失败: ${err.message}`);
  }
}

function navigate(route) {
  if (!NAV_ITEMS.some((n) => n.id === route)) route = 'overview';
  ui.route = route;
  if (route !== 'providers') ui.providerSubView = 'list';
  renderAll();
  window.scrollTo(0, 0);
  document.documentElement.scrollTop = 0;
  document.body.scrollTop = 0;
}

function bindViewEvents() {
  const main = $('main-content');
  main.querySelectorAll('[data-nav]').forEach((el) => el.addEventListener('click', () => navigate(el.dataset.nav)));
  main.querySelectorAll('[data-copy]').forEach((el) => el.addEventListener('click', () => el.dataset.copy && copyText(el.dataset.copy)));
  main.querySelectorAll('[data-action]').forEach((el) => {
    if (el.tagName === 'INPUT') el.addEventListener('change', () => handleAction(el.dataset.action, el));
    else el.addEventListener('click', () => handleAction(el.dataset.action, el));
  });

  // Topology hover & click interactions
  const topoWrap = $('topo-svg-wrap');
  if (topoWrap) {
    topoWrap.querySelectorAll('[data-topo-node]').forEach((nodeEl) => {
      nodeEl.addEventListener('click', (e) => {
        e.stopPropagation();
        ui.topoSelectedKey = nodeEl.dataset.topoNode;
        renderActiveView();
      });
      nodeEl.addEventListener('mouseenter', () => {
        const key = nodeEl.dataset.topoNode;
        const model = buildTopologyModel(ui.state, { groupFilter: ui.topoGroupFilter });
        const related = new Set([key]);
        for (const l of model.links) {
          if (l.chain.includes(key)) { related.add(l.from); related.add(l.to); }
        }
        topoWrap.querySelectorAll('[data-topo-node]').forEach((n) => n.classList.toggle('dimmed', !related.has(n.dataset.topoNode)));
        topoWrap.querySelectorAll('[data-link]').forEach((p) => {
          const link = model.links.find((x) => x.id === p.dataset.link);
          const hit = link && link.chain.includes(key);
          p.classList.toggle('highlighted', Boolean(hit));
          p.classList.toggle('dimmed', !hit);
        });
      });
      nodeEl.addEventListener('mouseleave', () => {
        topoWrap.querySelectorAll('[data-topo-node]').forEach((n) => n.classList.remove('dimmed'));
        topoWrap.querySelectorAll('[data-link]').forEach((p) => { p.classList.remove('highlighted', 'dimmed'); });
      });
    });
    topoWrap.addEventListener('click', () => {
      if (ui.topoSelectedKey) { ui.topoSelectedKey = ''; renderActiveView(); }
    });
  }

  $('topo-group-filter')?.addEventListener('change', (e) => { ui.topoGroupFilter = e.target.value; ui.topoSelectedKey = ''; renderActiveView(); });

  const keepFocusSearch = (id, key) => {
    const el = $(id);
    if (!el) return;
    el.addEventListener('input', (e) => {
      ui[key] = e.target.value;
      const pos = e.target.selectionStart;
      renderActiveView();
      const next = $(id);
      if (next) { next.focus(); next.setSelectionRange(pos, pos); }
    });
  };
  keepFocusSearch('tunnel-search-input', 'tunnelSearch');
  keepFocusSearch('gw-search-input', 'gatewaySearch');
  keepFocusSearch('log-search-input', 'logSearch');

  $('manual-gw-input')?.addEventListener('input', (e) => { ui.manualUrlDraft = e.target.value; });
  $('manual-gw-input')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') handleAction('add-manual-gw', e.target); });

  $('custom-seed-input')?.addEventListener('input', (e) => applyM3Theme({ seedColor: e.target.value, themeMode: getCurrentSettings().themeMode }));
  $('custom-seed-input')?.addEventListener('change', (e) => saveSettingsPatch({ seedColor: e.target.value.toUpperCase() }, '已更新主题色'));
  $('export-include-secrets')?.addEventListener('change', (e) => { ui.exportIncludeSecrets = e.target.checked; });

  main.querySelectorAll('[data-setting]').forEach((inp) => inp.addEventListener('change', () => saveSettingsPatch({ [inp.dataset.setting]: inp.checked }, '设置已保存')));

  $('import-file-input')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      const res = await api.importConfig(parsed, e.target.dataset.mode || 'merge');
      ui.state = res.state;
      renderAll();
      showSnackbar(`导入完成：隧道组 +${res.groupsImported}，隧道 +${res.imported}`);
    } catch (err) {
      showSnackbar(`导入失败: ${err.message}`);
    } finally {
      e.target.value = '';
    }
  });
}

async function handleAction(action, el) {
  switch (action) {
    case 'open-create-group': openGroupDialog(); break;
    case 'edit-group': { const g = ui.state.groups.find((x) => x.id === el.dataset.id); if (g) openGroupDialog(g); break; }
    case 'delete-group': {
      const g = ui.state.groups.find((x) => x.id === el.dataset.id);
      if (!g) return;
      openConfirmDialog({
        title: '删除隧道组',
        message: `确定删除「${g.name}」？组内隧道将自动移至其他组。`,
        confirmLabel: '删除',
        danger: true,
        onConfirm: async () => { const res = await api.deleteGroup(g.id); ui.state = res.state; renderAll(); },
      });
      break;
    }
    case 'toggle-group-collapse': {
      const g = ui.state.groups.find((x) => x.id === el.dataset.id);
      if (g) { const res = await api.updateGroup(g.id, { collapsed: !g.collapsed }); ui.state = res.state; renderActiveView(); }
      break;
    }
    case 'start-group': { const res = await api.startGroup(el.dataset.id); ui.state = res.state; renderAll(); showSnackbar('已启动整组'); break; }
    case 'stop-group': { const res = await api.stopGroup(el.dataset.id); ui.state = res.state; renderAll(); showSnackbar('已停止整组'); break; }
    case 'open-create-tunnel': openTunnelDialog({ groupId: el.dataset.group || '', providerId: el.dataset.provider || '' }); break;
    case 'add-relay': openProviderDialog(null, 'relay'); break;
    case 'edit-tunnel': { const t = ui.state.tunnels.find((x) => x.id === el.dataset.id); if (t) openTunnelDialog({ tunnel: t }); break; }
    case 'delete-tunnel': {
      const t = ui.state.tunnels.find((x) => x.id === el.dataset.id);
      if (t) openConfirmDialog({ title: '删除隧道', message: `确定删除「${t.name}」？`, confirmLabel: '删除', danger: true, onConfirm: async () => { const res = await api.deleteTunnel(t.id); ui.state = res.state; renderAll(); } });
      break;
    }
    case 'toggle-tunnel': await toggleTunnel(el.dataset.id, el.checked); break;
    case 'topo-toggle-tunnel': {
      const t = ui.state.tunnels.find((x) => x.id === el.dataset.id);
      if (t) await toggleTunnel(t.id, !t.enabled);
      break;
    }
    case 'open-detail': openTunnelDetailSheet(el.dataset.id); break;
    case 'probe-tunnel': { const res = await api.probeTunnel(el.dataset.id); ui.state = res.state; renderAll(); showSnackbar(res.probe?.open ? `监听中 (${res.probe.latencyMs}ms)` : `未监听 (${res.probe?.reason || 'timeout'})`); break; }
    case 'probe-all': { const res = await api.probeAll(); ui.state.tunnels = res.tunnels; renderAll(); showSnackbar('探测完成'); break; }
    case 'set-tunnel-filter': ui.tunnelFilter = el.dataset.filter; renderActiveView(); break;
    case 'open-add-provider': openProviderDialog(null); break;
    case 'edit-provider': { const p = ui.state.providers.find((x) => x.id === el.dataset.id); if (p) openProviderDialog(p); break; }
    case 'delete-provider': {
      const p = ui.state.providers.find((x) => x.id === el.dataset.id);
      if (!p) return;
      openConfirmDialog({
        title: '删除供应商',
        message: `确定删除供应商「${p.name}」？`,
        confirmLabel: '删除',
        danger: true,
        onConfirm: async () => {
          try { const res = await api.deleteProvider(p.id); ui.state = res.state; renderAll(); showSnackbar(`已删除「${p.name}」`); }
          catch (err) { showSnackbar(err.message); }
        },
      });
      break;
    }
    case 'test-provider': {
      try { const res = await api.testProvider(el.dataset.id); ui.state = res.state; renderAll(); showSnackbar(res.result.message); }
      catch (err) { showSnackbar(`检测失败: ${err.message}`); }
      break;
    }
    case 'open-upnp-panel':
      ui.route = 'providers';
      ui.providerSubView = 'upnp-panel';
      renderAll();
      break;
    case 'close-upnp-panel':
      ui.providerSubView = 'list';
      renderActiveView();
      break;
    case 'overview-open-provider':
      if (el.dataset.type === 'upnp') { ui.route = 'providers'; ui.providerSubView = 'upnp-panel'; renderAll(); }
      else { ui.route = 'providers'; ui.providerSubView = 'list'; renderAll(); }
      break;
    case 'open-provider-dashboard': {
      const p = ui.state.providers.find((x) => x.id === el.dataset.id);
      if (p?.dashboardUrl) { openExternalUrl(p.dashboardUrl); showSnackbar(`已在浏览器打开 ${p.name} 控制面板`); }
      break;
    }
    case 'topo-toggle-anim': ui.topoAnimate = !ui.topoAnimate; renderActiveView(); break;
    case 'topo-zoom-in': ui.topoZoom = Math.min(1.6, +(ui.topoZoom + 0.15).toFixed(2)); renderActiveView(); break;
    case 'topo-zoom-out': ui.topoZoom = Math.max(0.65, +(ui.topoZoom - 0.15).toFixed(2)); renderActiveView(); break;
    case 'topo-zoom-reset': ui.topoZoom = 1; ui.topoSelectedKey = ''; renderActiveView(); break;
    case 'scan-gateways': { const res = await api.scanGateways(); ui.state = res.state; renderAll(); showSnackbar(res.gateways?.length ? `发现 ${res.gateways.length} 个 UPnP 网关` : '未发现 UPnP 网关'); break; }
    case 'sync-gateway': { const res = await api.syncGateway(); ui.state = res.state; renderAll(); showSnackbar(`已同步 ${res.mappings.length} 条映射`); break; }
    case 'select-gateway': { const res = await api.selectGateway(el.dataset.id); ui.state = res.state; renderAll(); break; }
    case 'add-manual-gw': {
      const url = ui.manualUrlDraft.trim() || $('manual-gw-input')?.value?.trim() || '';
      if (!url) return;
      try { const res = await api.addManualGateway(url); ui.manualUrlDraft = ''; ui.state = res.state; renderAll(); showSnackbar(`已连接 ${res.gateway.friendlyName}`); }
      catch (err) { showSnackbar(`连接失败: ${err.message}`); }
      break;
    }
    case 'remove-manual-gw': { const res = await api.removeManualGateway(el.dataset.url); ui.state = res.state; renderAll(); break; }
    case 'adopt-mapping': {
      const m = ui.state.routerMappings.find((x) => x.index === Number(el.dataset.index));
      if (m) { const res = await api.adoptMapping(m); ui.state = res.state; renderAll(); showSnackbar(`已纳管 :${m.externalPort}`); }
      break;
    }
    case 'delete-raw-mapping': {
      const port = Number(el.dataset.port);
      const proto = el.dataset.proto;
      openConfirmDialog({
        title: '删除路由器映射',
        message: `确定从路由器删除 ${proto} :${port}？`,
        confirmLabel: '删除',
        danger: true,
        onConfirm: async () => { const res = await api.deleteRawMapping(port, proto); ui.state = res.state; renderAll(); },
      });
      break;
    }
    case 'set-gw-filter': ui.gatewayFilter = el.dataset.filter; renderActiveView(); break;
    case 'set-preset-cat': ui.presetCategory = el.dataset.cat; renderActiveView(); break;
    case 'use-preset': openTunnelDialog({ preset: SERVICE_PRESETS.find((x) => x.id === el.dataset.preset) }); break;
    case 'set-settings-tab': ui.settingsTab = el.dataset.tab; renderActiveView(); break;
    case 'set-log-filter': ui.logFilter = el.dataset.filter; renderActiveView(); break;
    case 'copy-logs': copyText(ui.logs.map((l) => `[${formatClock(l.time)}] [${l.level.toUpperCase()}] [${l.category}] ${l.message}`).join('\n') || '无日志', '已复制日志'); break;
    case 'clear-logs': await api.clearLogs(); ui.logs = []; renderActiveView(); break;
    case 'set-theme-mode': await saveSettingsPatch({ themeMode: el.dataset.mode }); break;
    case 'set-seed-color': await saveSettingsPatch({ seedColor: el.dataset.color }, '已切换主题色'); break;
    case 'export-config': downloadJson(`cievel-remote-gateway-backup-${new Date().toISOString().slice(0, 10)}.json`, await api.exportConfig(ui.exportIncludeSecrets)); showSnackbar('已导出配置'); break;
    case 'import-config': { const inp = $('import-file-input'); if (inp) { inp.dataset.mode = 'merge'; inp.click(); } break; }
    case 'import-config-replace': { const inp = $('import-file-input'); if (inp) { inp.dataset.mode = 'replace'; inp.click(); } break; }
    case 'shutdown-server':
      openConfirmDialog({
        title: '彻底退出 Cievel Remote Gateway',
        message: '退出后所有托管子进程隧道将停止。',
        confirmLabel: '退出',
        danger: true,
        onConfirm: async () => { if (desktop?.isDesktop) await desktop.quit(); else await api.shutdown(); },
      });
      break;
  }
}

function renderAll() { renderNav(); renderActiveView(); }

function setupGlobalEvents() {
  initRipple();
  setupFramelessTitleBar();
  document.querySelector('.rail-brand')?.addEventListener('click', () => navigate('overview'));
  $('floating-fab')?.addEventListener('click', () => openTunnelDialog());
  $('top-new-btn')?.addEventListener('click', () => openTunnelDialog());
  $('top-group-btn')?.addEventListener('click', () => openGroupDialog());
  $('theme-toggle-btn')?.addEventListener('click', () => saveSettingsPatch({ themeMode: resolveIsDark(getCurrentSettings().themeMode) ? 'light' : 'dark' }));
  document.addEventListener('click', (e) => { const navBtn = e.target.closest('.nav-rail [data-nav], .bottom-nav [data-nav]'); if (navBtn) navigate(navBtn.dataset.nav); });
  window.addEventListener('scroll', () => $('top-bar')?.classList.toggle('scrolled', window.scrollY > 8), { passive: true });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeOverlay();
    else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'n') { e.preventDefault(); openTunnelDialog(); }
    else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); if (ui.route !== 'groups') navigate('groups'); setTimeout(() => $('tunnel-search-input')?.focus(), 40); }
  });
  window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener('change', () => { if (getCurrentSettings().themeMode === 'system') updateTheme(getCurrentSettings(), true); });
}

async function bootstrap() {
  try { updateTheme(JSON.parse(localStorage.getItem('cievel-gateway-theme') || '{}'), true); } catch { updateTheme({ seedColor: '#0061A4', themeMode: 'system' }, true); }
  setupGlobalEvents();
  try {
    const [state, logRes] = await Promise.all([api.getState(), api.getLogs('all', 200)]);
    ui.state = state;
    ui.logs = logRes.logs || [];
    updateTheme(state.settings);
    renderAll();
  } catch (err) {
    $('main-content').innerHTML = `<div class="empty-state"><div class="m3-title-large">无法连接到后台引擎</div><div class="muted">${esc(err.message)}</div></div>`;
  }
  connectEvents({
    onStatus: (status) => { ui.sseStatus = status; renderNav(); },
    onState: (nextState) => {
      const hadModal = Boolean($('overlay-root').innerHTML);
      const focusedInput = ['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement?.tagName);
      ui.state = nextState;
      if (!ui.themeAppliedOnce) updateTheme(nextState.settings);
      renderNav();
      if (!focusedInput && !hadModal) renderActiveView();
      if (ui.detailTunnelId && $('sheet-scrim') &&
          nextState.tunnels.some(t => t.id === ui.detailTunnelId && t.providerType === 'relay')) {
        openTunnelDetailSheet(ui.detailTunnelId);
      }
    },
    onTunnelLog: ({ tunnelId, item }) => {
      if (ui.detailTunnelId === tunnelId) {
        const box = $('proc-log-box');
        if (box) { const line = document.createElement('div'); line.className = item.stream; line.textContent = item.text; box.appendChild(line); box.scrollTop = box.scrollHeight; }
      }
    },
    onLog: (entry) => { ui.logs.unshift(entry); if (ui.logs.length > 350) ui.logs.length = 350; if (ui.route === 'settings' && ui.settingsTab === 'logs') renderActiveView(); },
    onLogClear: () => { ui.logs = []; if (ui.route === 'settings' && ui.settingsTab === 'logs') renderActiveView(); },
  });
}

bootstrap();
