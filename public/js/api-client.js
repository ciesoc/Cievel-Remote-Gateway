async function request(url, options = {}) {
  const opts = {
    method: options.method || 'GET',
    headers: {
      ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  };

  const res = await fetch(url, opts);
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    throw new Error(data?.error || `请求失败 (HTTP ${res.status})`);
  }
  return data;
}

export const api = {
  getState: () => request('/api/state'),

  // Providers (multi-instance)
  addProvider: (payload) => request('/api/providers', { method: 'POST', body: payload }),
  updateProvider: (id, payload) => request(`/api/providers/${encodeURIComponent(id)}`, { method: 'PUT', body: payload }),
  deleteProvider: (id) => request(`/api/providers/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  testProvider: (id) => request(`/api/providers/${encodeURIComponent(id)}/test`, { method: 'POST' }),
  detectBinary: (engine, customPath = '') =>
    request('/api/binaries/detect', { method: 'POST', body: { engine, customPath } }),

  // UPnP Gateways
  scanGateways: () => request('/api/gateways/scan', { method: 'POST' }),
  addManualGateway: (url) => request('/api/gateways/manual', { method: 'POST', body: { url } }),
  removeManualGateway: (url) => request('/api/gateways/manual', { method: 'DELETE', body: { url } }),
  selectGateway: (gatewayId) => request('/api/gateways/select', { method: 'POST', body: { gatewayId } }),
  syncGateway: () => request('/api/gateways/sync', { method: 'POST' }),
  adoptMapping: (mapping) => request('/api/gateways/mappings/adopt', { method: 'POST', body: mapping }),
  deleteRawMapping: (externalPort, protocol) =>
    request('/api/gateways/mappings', { method: 'DELETE', body: { externalPort, protocol } }),

  // Tunnel Groups
  createGroup: (payload) => request('/api/groups', { method: 'POST', body: payload }),
  updateGroup: (id, payload) => request(`/api/groups/${encodeURIComponent(id)}`, { method: 'PUT', body: payload }),
  deleteGroup: (id, deleteTunnels = false) =>
    request(`/api/groups/${encodeURIComponent(id)}?deleteTunnels=${deleteTunnels ? 'true' : 'false'}`, { method: 'DELETE' }),
  startGroup: (id) => request(`/api/groups/${encodeURIComponent(id)}/start`, { method: 'POST' }),
  stopGroup: (id) => request(`/api/groups/${encodeURIComponent(id)}/stop`, { method: 'POST' }),

  // Tunnels
  suggestPort: (protocol = 'TCP') => request(`/api/tunnels/suggest-port?protocol=${encodeURIComponent(protocol)}`),
  createTunnel: (payload) => request('/api/tunnels', { method: 'POST', body: payload }),
  updateTunnel: (id, payload) => request(`/api/tunnels/${encodeURIComponent(id)}`, { method: 'PUT', body: payload }),
  deleteTunnel: (id) => request(`/api/tunnels/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  startTunnel: (id) => request(`/api/tunnels/${encodeURIComponent(id)}/start`, { method: 'POST' }),
  stopTunnel: (id) => request(`/api/tunnels/${encodeURIComponent(id)}/stop`, { method: 'POST' }),
  renewTunnel: (id) => request(`/api/tunnels/${encodeURIComponent(id)}/renew`, { method: 'POST' }),
  probeTunnel: (id) => request(`/api/tunnels/${encodeURIComponent(id)}/probe`, { method: 'POST' }),
  probeAll: () => request('/api/tunnels/probe-all', { method: 'POST' }),
  getTunnelLogs: (id) => request(`/api/tunnels/${encodeURIComponent(id)}/logs`),
  batchTunnels: (ids, action) => request('/api/tunnels/batch', { method: 'POST', body: { ids, action } }),

  // Settings / Backup / Logs
  updateSettings: (patch) => request('/api/settings', { method: 'PUT', body: patch }),
  exportConfig: (includeSecrets = false) => request(`/api/export?includeSecrets=${includeSecrets ? '1' : '0'}`),
  importConfig: (payload, mode = 'merge') => request('/api/import', { method: 'POST', body: { payload, mode } }),
  getLogs: (level = 'all', limit = 200) =>
    request(`/api/logs?level=${encodeURIComponent(level)}&limit=${limit}`),
  clearLogs: () => request('/api/logs', { method: 'DELETE' }),
  shutdown: () => request('/api/system/shutdown', { method: 'POST' }),
};

export function connectEvents({ onState, onLog, onLogClear, onTunnelLog, onStatus }) {
  let source = null;
  let retryTimer = null;
  let closed = false;

  const connect = () => {
    if (closed) return;
    onStatus?.('connecting');
    source = new EventSource('/api/events');

    source.addEventListener('open', () => onStatus?.('online'));
    source.addEventListener('state', (event) => {
      try {
        const data = JSON.parse(event.data);
        if (data?.state) onState?.(data.state);
      } catch {
        // ignore
      }
    });
    source.addEventListener('log', (event) => {
      try {
        onLog?.(JSON.parse(event.data));
      } catch {
        // ignore
      }
    });
    source.addEventListener('tunnel-log', (event) => {
      try {
        onTunnelLog?.(JSON.parse(event.data));
      } catch {
        // ignore
      }
    });
    source.addEventListener('log-clear', () => onLogClear?.());

    source.addEventListener('error', () => {
      onStatus?.('offline');
      source.close();
      if (!closed) {
        retryTimer = setTimeout(connect, 2500);
      }
    });
  };

  connect();

  return () => {
    closed = true;
    clearTimeout(retryTimer);
    source?.close();
  };
}
