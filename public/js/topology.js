import { esc, statusMeta } from './m3-ui.js';

function statusStrokeClass(status) {
  if (status === 'active') return 'active';
  if (status === 'pending' || status === 'partial') return 'pending';
  if (status === 'error' || status === 'conflict') return 'error';
  return 'stopped';
}

function worstStatus(statuses) {
  if (statuses.some((s) => s === 'active')) return 'active';
  if (statuses.some((s) => s === 'error' || s === 'conflict')) return 'error';
  if (statuses.some((s) => s === 'pending' || s === 'partial')) return 'pending';
  return 'stopped';
}

function bezier(x1, y1, x2, y2) {
  const dx = Math.max(40, Math.abs(x2 - x1) * 0.5);
  return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
}

function truncate(text, max = 18) {
  const s = String(text || '');
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export function buildTopologyModel(state, { groupFilter = 'all' } = {}) {
  const allTunnels = state?.tunnels || [];
  const tunnels = groupFilter === 'all' ? allTunnels : allTunnels.filter((t) => t.groupId === groupFilter);
  const groups = (state?.groups || []).filter((g) => groupFilter === 'all' || g.id === groupFilter);
  const providers = state?.providers || [];

  const nodes = [];
  const links = [];

  // Column X positions
  const COL = { internet: 80, provider: 300, group: 550, target: 800 };
  const NW = { internet: 132, provider: 168, group: 164, target: 210 };
  const NH = 56;
  const GAP_Y = 22;

  // Build provider/engine nodes
  const providerEntries = providers.map((p) => ({
    key: `prov:${p.id}`,
    kind: 'provider',
    id: p.id,
    title: p.name,
    sub: p.type === 'upnp' ? (state.activeGateway ? state.activeGateway.externalIp || state.activeGateway.host : '未连接网关')
      : p.type === 'relay' ? p.config.host : p.type === 'sakurafrp' ? 'SakuraFRP' : 'Cloudflare',
    status: p.type === 'upnp' ? (state.activeGateway ? 'active' : 'pending') : p.activeCount > 0 ? 'active' : 'stopped',
    providerType: p.type,
    dashboardUrl: p.dashboardUrl || '',
  }));

  const usedEngines = new Set(tunnels.filter((t) => t.mode === 'config').map((t) => t.configEngine || 'frpc'));
  for (const eng of usedEngines) {
    const memberStatuses = tunnels.filter((t) => t.mode === 'config' && t.configEngine === eng).map((t) => t.runtime.status);
    providerEntries.push({
      key: `eng:${eng}`,
      kind: 'engine',
      id: eng,
      title: `配置文件 · ${eng}`,
      sub: '本地托管引擎',
      status: worstStatus(memberStatuses),
    });
  }

  // Group entries
  const groupEntries = groups.map((g) => {
    const members = tunnels.filter((t) => t.groupId === g.id);
    return {
      key: `grp:${g.id}`,
      kind: 'group',
      id: g.id,
      title: g.name,
      sub: `${members.filter((m) => m.runtime.status === 'active').length}/${members.length} 运行中`,
      color: g.color || '#0061A4',
      status: members.length ? worstStatus(members.map((m) => m.runtime.status)) : 'stopped',
      tunnelCount: members.length,
      activeCount: members.filter((m) => m.runtime.status === 'active').length,
    };
  });

  // Tunnel/Target entries
  const tunnelEntries = tunnels.map((t) => ({
    key: `tun:${t.id}`,
    kind: 'tunnel',
    id: t.id,
    title: t.name,
    sub:
      t.mode === 'provider' && t.providerId === 'upnp'
        ? `:${t.externalPort} → ${t.internalClient}:${t.internalPort}`
        : t.runtime.publicUrl || (t.internalPort ? `${t.internalClient || '127.0.0.1'}:${t.internalPort}` : t.providerName),
    status: t.runtime.status,
    sourceKey: t.mode === 'config' ? `eng:${t.configEngine || 'frpc'}` : `prov:${t.providerId}`,
    groupKey: `grp:${t.groupId}`,
    tunnel: t,
  }));

  const maxRows = Math.max(2, providerEntries.length, groupEntries.length, tunnelEntries.length);
  const canvasHeight = Math.max(500, 96 + maxRows * (NH + GAP_Y));

  const placeColumn = (items, x, width) => {
    const totalH = items.length * NH + Math.max(0, items.length - 1) * GAP_Y;
    const startY = Math.max(44, (canvasHeight - totalH) / 2);
    return items.map((item, idx) => ({
      ...item,
      x,
      y: startY + idx * (NH + GAP_Y),
      w: width,
      h: NH,
    }));
  };

  const internetNode = {
    key: 'internet',
    kind: 'internet',
    id: 'internet',
    title: '公网 / 客户端',
    sub: state.activeGateway?.wanStatus?.routable ? state.activeGateway.externalIp : 'Internet',
    status: tunnels.some((t) => t.runtime.status === 'active') ? 'active' : 'stopped',
    x: COL.internet - NW.internet / 2 + 20,
    y: canvasHeight / 2 - 34,
    w: NW.internet,
    h: 68,
  };
  nodes.push(internetNode);

  const pNodes = placeColumn(providerEntries, COL.provider - NW.provider / 2 + 20, NW.provider);
  const gNodes = placeColumn(groupEntries, COL.group - NW.group / 2 + 20, NW.group);
  const tNodes = placeColumn(tunnelEntries, COL.target - NW.target / 2 + 20, NW.target);
  nodes.push(...pNodes, ...gNodes, ...tNodes);

  const byKey = new Map(nodes.map((n) => [n.key, n]));

  // Internet -> Provider/Engine links
  for (const pn of pNodes) {
    const relatedTunnels = tunnelEntries.filter((t) => t.sourceKey === pn.key);
    const st = relatedTunnels.length ? worstStatus(relatedTunnels.map((t) => t.status)) : pn.status === 'active' ? 'stopped' : pn.status;
    links.push({
      id: `l:net:${pn.key}`,
      from: 'internet',
      to: pn.key,
      status: st,
      d: bezier(internetNode.x + internetNode.w, internetNode.y + internetNode.h / 2, pn.x, pn.y + pn.h / 2),
      chain: ['internet', pn.key, ...relatedTunnels.map((t) => t.key)],
    });
  }

  // Provider/Engine -> Group links (deduplicated per pair)
  const pairSet = new Set();
  for (const tn of tNodes) {
    const pairKey = `${tn.sourceKey}|${tn.groupKey}`;
    if (pairSet.has(pairKey)) continue;
    pairSet.add(pairKey);
    const fromN = byKey.get(tn.sourceKey);
    const toN = byKey.get(tn.groupKey);
    if (!fromN || !toN) continue;
    const members = tNodes.filter((x) => x.sourceKey === tn.sourceKey && x.groupKey === tn.groupKey);
    links.push({
      id: `l:${pairKey}`,
      from: fromN.key,
      to: toN.key,
      status: worstStatus(members.map((m) => m.status)),
      d: bezier(fromN.x + fromN.w, fromN.y + fromN.h / 2, toN.x, toN.y + toN.h / 2),
      chain: ['internet', fromN.key, toN.key, ...members.map((m) => m.key)],
    });
  }

  // Group -> Tunnel links
  for (const tn of tNodes) {
    const fromN = byKey.get(tn.groupKey);
    if (!fromN) continue;
    links.push({
      id: `l:${fromN.key}:${tn.key}`,
      from: fromN.key,
      to: tn.key,
      status: tn.status,
      d: bezier(fromN.x + fromN.w, fromN.y + fromN.h / 2, tn.x, tn.y + tn.h / 2),
      chain: ['internet', tn.sourceKey, fromN.key, tn.key],
    });
  }

  return { nodes, links, width: 960, height: canvasHeight };
}

function statusDotColor(status) {
  if (status === 'active') return 'var(--md-sys-color-success)';
  if (status === 'pending' || status === 'partial') return 'var(--md-sys-color-warning)';
  if (status === 'error' || status === 'conflict') return 'var(--md-sys-color-error)';
  return 'var(--md-sys-color-outline)';
}

export function renderTopologySvg(model, { selectedKey = '', hoveredKey = '', animate = true, zoom = 1 } = {}) {
  const focusKey = hoveredKey || selectedKey;
  const activeSet = new Set();
  if (focusKey) {
    activeSet.add(focusKey);
    for (const l of model.links) {
      if (l.chain.includes(focusKey)) {
        activeSet.add(l.from);
        activeSet.add(l.to);
      }
    }
  }

  const colHeaders = [
    { x: 100, label: '公网入口' },
    { x: 320, label: '供应商 / 引擎' },
    { x: 570, label: '隧道组' },
    { x: 820, label: '隧道与本地目标' },
  ]
    .map(
      (c) =>
        `<text x="${c.x}" y="26" text-anchor="middle" fill="var(--md-sys-color-on-surface-variant)" font-size="11.5" font-weight="600" letter-spacing="0.06em">${c.label}</text>`
    )
    .join('');

  const linksSvg = model.links
    .map((l) => {
      const cls = ['topo-link', statusStrokeClass(l.status)];
      if (!animate) cls.push('paused');
      if (focusKey) {
        if (l.chain.includes(focusKey)) cls.push('highlighted');
        else cls.push('dimmed');
      }
      return `<path class="${cls.join(' ')}" d="${l.d}" data-link="${esc(l.id)}" />`;
    })
    .join('');

  const nodesSvg = model.nodes
    .map((n) => {
      const cls = ['topo-node'];
      if (selectedKey === n.key) cls.push('selected');
      if (focusKey && !activeSet.has(n.key)) cls.push('dimmed');
      const dotColor = statusDotColor(n.status);
      const accent = n.kind === 'group' ? n.color : dotColor;
      const pulse =
        animate && n.status === 'active'
          ? `<circle class="topo-pulse" cx="${n.x + 16}" cy="${n.y + n.h / 2}" r="5.5" fill="${dotColor}" opacity="0.55" />`
          : '';
      return `
        <g class="${cls.join(' ')}" data-topo-node="${esc(n.key)}">
          <rect class="node-body" x="${n.x}" y="${n.y}" width="${n.w}" height="${n.h}" rx="16" />
          <rect x="${n.x}" y="${n.y + 12}" width="4" height="${n.h - 24}" rx="2" fill="${esc(accent)}" />
          ${pulse}
          <circle cx="${n.x + 16}" cy="${n.y + n.h / 2}" r="5" fill="${dotColor}" />
          <text x="${n.x + 28}" y="${n.y + n.h / 2 - 4}" fill="var(--md-sys-color-on-surface)" font-size="13" font-weight="600">${esc(truncate(n.title, n.kind === 'tunnel' ? 20 : 14))}</text>
          <text x="${n.x + 28}" y="${n.y + n.h / 2 + 13}" fill="var(--md-sys-color-on-surface-variant)" font-size="11" font-family="var(--md-sys-typescale-mono)">${esc(truncate(n.sub, n.kind === 'tunnel' ? 24 : 18))}</text>
        </g>
      `;
    })
    .join('');

  return `
    <svg class="topo-svg" viewBox="0 0 ${model.width} ${model.height}" style="transform: scale(${zoom});">
      ${colHeaders}
      <g>${linksSvg}</g>
      <g>${nodesSvg}</g>
    </svg>
  `;
}

export function renderNodeInspector(node) {
  if (!node) return '';
  const meta = statusMeta(node.status);
  let actions = '';
  if (node.kind === 'provider') {
    if (node.providerType === 'upnp') {
      actions = `
        <button class="m3-btn m3-btn-filled m3-btn-sm" data-action="open-upnp-panel">控制面板</button>
        <button class="m3-btn m3-btn-tonal m3-btn-sm" data-action="scan-gateways">扫描网关</button>
      `;
    } else {
      actions = `
        ${node.dashboardUrl ? `<button class="m3-btn m3-btn-filled m3-btn-sm" data-action="open-provider-dashboard" data-id="${esc(node.id)}">网页后台</button>` : ''}
        <button class="m3-btn m3-btn-tonal m3-btn-sm" data-action="edit-provider" data-id="${esc(node.id)}">编辑</button>
      `;
    }
  } else if (node.kind === 'group') {
    actions = `
      <button class="m3-btn m3-btn-filled m3-btn-sm" data-action="start-group" data-id="${esc(node.id)}">启动整组</button>
      <button class="m3-btn m3-btn-outlined m3-btn-sm" data-action="stop-group" data-id="${esc(node.id)}">停止整组</button>
    `;
  } else if (node.kind === 'tunnel') {
    const t = node.tunnel;
    actions = `
      <button class="m3-btn ${t.enabled ? 'm3-btn-tonal' : 'm3-btn-filled'} m3-btn-sm" data-action="topo-toggle-tunnel" data-id="${esc(t.id)}">${t.enabled ? '停止隧道' : '启动隧道'}</button>
      <button class="m3-btn m3-btn-outlined m3-btn-sm" data-action="open-detail" data-id="${esc(t.id)}">详情与日志</button>
    `;
  } else {
    actions = `<span class="m3-body-small muted">点击任意供应商、隧道组或隧道节点查看操作</span>`;
  }

  return `
    <div class="topo-inspector">
      <div class="row-between">
        <span class="m3-title-small">${esc(node.title)}</span>
        <span class="m3-badge ${meta.badgeClass}"><span class="m3-badge-dot"></span>${meta.label}</span>
      </div>
      <div class="m3-body-small muted mono" style="word-break: break-all;">${esc(node.sub)}</div>
      <div class="row-center" style="flex-wrap: wrap;">${actions}</div>
    </div>
  `;
}
