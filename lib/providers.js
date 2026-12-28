import { detectBinary, probeBinaryVersion } from './bin-detect.js';

export const ADDABLE_PROVIDER_TYPES = [
  {
    type: 'relay',
    label: 'Cievel 公网中转（NAT1–4）',
    defaultDashboardUrl: '',
    supportedProtocols: ['TCP', 'UDP', 'BOTH'],
    binaryEngine: null,
  },
  {
    type: 'sakurafrp',
    label: 'SakuraFRP',
    defaultDashboardUrl: 'https://www.natfrp.com/user/',
    supportedProtocols: ['TCP', 'UDP', 'HTTP', 'HTTPS'],
    binaryEngine: 'frpc',
  },
  {
    type: 'cloudflare',
    label: 'Cloudflare Tunnel',
    defaultDashboardUrl: 'https://one.dash.cloudflare.com/',
    supportedProtocols: ['HTTP', 'HTTPS', 'TCP', 'SSH', 'RDP', 'SMB'],
    binaryEngine: 'cloudflared',
  },
];

export const CONFIG_ENGINES = [
  { id: 'frpc', label: 'FRP (frpc)', defaultExt: '.toml', defaultArgs: '-c {config}' },
  { id: 'ngrok', label: 'ngrok', defaultExt: '.yml', defaultArgs: 'start --all --config {config}' },
  { id: 'cloudflared', label: 'Cloudflare (cloudflared)', defaultExt: '.yml', defaultArgs: 'tunnel --config {config} run' },
  { id: 'custom', label: '自定义命令', defaultExt: '.conf', defaultArgs: '{config}' },
];

export function createDefaultUpnpProvider() {
  return {
    id: 'upnp',
    type: 'upnp',
    name: 'UPnP',
    description: '内置局域网 UPnP IGD 网关发现与端口转发，支持多网卡 SSDP 与自动续租。',
    editable: true,
    deletable: false,
    builtIn: true,
    enabled: true,
    dashboardUrl: '',
    supportedProtocols: ['TCP', 'UDP', 'BOTH'],
    config: {},
  };
}

export function getProviderTypeMeta(type) {
  if (type === 'upnp') {
    return {
      type: 'upnp',
      label: 'UPnP',
      defaultDashboardUrl: '',
      supportedProtocols: ['TCP', 'UDP', 'BOTH'],
      binaryEngine: null,
    };
  }
  return ADDABLE_PROVIDER_TYPES.find((t) => t.type === type) || null;
}

export function normalizeLoadedProviders(savedList) {
  const result = [];
  let savedUpnp = null;

  if (Array.isArray(savedList)) {
    for (const item of savedList) {
      if (!item || !item.type) continue;
      if (item.id === 'upnp' || item.type === 'upnp') {
        savedUpnp = item;
        continue;
      }
      // Clean up legacy untouched default stubs from v2.0 so fresh installs only display UPnP by default
      const isLegacyStub =
        item.builtIn === true &&
        (item.id === 'sakurafrp' || item.id === 'cloudflare') &&
        !item.config?.token &&
        !item.config?.defaultToken &&
        !item.config?.binaryPath &&
        !(Array.isArray(item.config?.cachedTunnels) && item.config.cachedTunnels.length > 0);
      if (isLegacyStub) continue;

      const meta = getProviderTypeMeta(item.type);
      if (!meta) continue;
      result.push({
        id: item.id,
        type: item.type,
        name: String(item.name || meta.label).trim() || meta.label,
        description: String(item.description || '').trim(),
        editable: true,
        deletable: true,
        builtIn: false,
        enabled: item.enabled !== undefined ? Boolean(item.enabled) : true,
        dashboardUrl: String(item.dashboardUrl || meta.defaultDashboardUrl || '').trim(),
        supportedProtocols: meta.supportedProtocols,
        config: { ...(item.config && typeof item.config === 'object' ? item.config : {}) },
      });
    }
  }

  const upnp = createDefaultUpnpProvider();
  if (savedUpnp) {
    upnp.name = String(savedUpnp.name || upnp.name).trim() || upnp.name;
    upnp.description = savedUpnp.description !== undefined ? String(savedUpnp.description).trim() : upnp.description;
    upnp.enabled = savedUpnp.enabled !== undefined ? Boolean(savedUpnp.enabled) : true;
    upnp.config = { ...(savedUpnp.config && typeof savedUpnp.config === 'object' ? savedUpnp.config : {}) };
  }

  return [upnp, ...result];
}

export async function testSakuraFrpProvider(provider) {
  const token = String(provider?.config?.token || '').trim();
  const baseUrl = String(provider?.config?.apiBaseUrl || 'https://api.natfrp.com/v4').replace(/\/+$/, '');
  const bin = detectBinary('frpc', provider?.config?.binaryPath || '');
  const binVersion = bin.found ? await probeBinaryVersion(bin.path, 'frpc') : { ok: false, version: '' };

  if (!token) {
    return {
      ok: false,
      message: '请先填写访问密钥 (Token / Access Key)',
      binary: { ...bin, version: binVersion.version },
      tunnels: [],
    };
  }

  try {
    const res = await fetch(`${baseUrl}/tunnels`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'User-Agent': 'Cievel-Remote-Gateway/2.2',
      },
      signal: AbortSignal.timeout(7000),
    });
    const text = await res.text();
    let payload = null;
    try { payload = text ? JSON.parse(text) : null; } catch { payload = null; }

    if (!res.ok) {
      const errMsg = payload?.msg || payload?.message || payload?.error || `HTTP ${res.status}`;
      return {
        ok: false,
        message: `SakuraFRP API 验证失败: ${errMsg}`,
        binary: { ...bin, version: binVersion.version },
        tunnels: [],
      };
    }

    const rawList = Array.isArray(payload) ? payload : Array.isArray(payload?.data) ? payload.data : [];
    const tunnels = rawList.map((t) => ({
      id: t.id ?? t.tunnel_id ?? '',
      name: t.name || `隧道 #${t.id}`,
      type: String(t.type || 'TCP').toUpperCase(),
      node: t.node || t.node_name || '',
      localIp: t.local_ip || '127.0.0.1',
      localPort: Number(t.local_port || 0),
      remote: t.remote || t.domain || '',
      online: Boolean(t.online || t.status === 'online'),
    }));

    return {
      ok: true,
      message: `连接成功，读取到 ${tunnels.length} 条远端隧道`,
      binary: { ...bin, version: binVersion.version },
      tunnels,
    };
  } catch (err) {
    return {
      ok: false,
      message: `无法连接 SakuraFRP API (${baseUrl}): ${err.message}`,
      binary: { ...bin, version: binVersion.version },
      tunnels: [],
    };
  }
}

export async function testCloudflareProvider(provider) {
  const bin = detectBinary('cloudflared', provider?.config?.binaryPath || '');
  if (!bin.found) {
    return {
      ok: false,
      message: bin.error || '未检测到 cloudflared 可执行文件，请在编辑中指定目录或可执行文件路径。',
      binary: bin,
    };
  }
  const version = await probeBinaryVersion(bin.path, 'cloudflared');
  if (!version.ok) {
    return {
      ok: false,
      message: `cloudflared 校验失败: ${version.error}`,
      binary: bin,
    };
  }
  const hasToken = Boolean(String(provider?.config?.defaultToken || '').trim());
  return {
    ok: true,
    message: hasToken
      ? `已就绪：${version.version}（已配置默认 Tunnel Token）`
      : `已就绪：${version.version}（可使用免登录 Quick Tunnel 或在隧道中填 Token）`,
    binary: { ...bin, version: version.version },
  };
}

export function stripProviderSecrets(providers) {
  return providers.map((p) => {
    const copy = structuredClone(p);
    if (copy.type === 'relay') delete copy.config.token;
    if (copy.type === 'sakurafrp' && copy.config) {
      copy.config.token = '';
      copy.config.cachedTunnels = [];
    }
    if (copy.type === 'cloudflare' && copy.config) {
      copy.config.defaultToken = '';
    }
    return copy;
  });
}

export function maskProviderSecrets(providers) {
  return providers.map((p) => {
    const copy = structuredClone(p);
    if ((copy.type === 'relay' || copy.type === 'sakurafrp') && copy.config) {
      copy.config.hasToken = Boolean(copy.config.token);
      delete copy.config.token;
    }
    if (copy.type === 'cloudflare' && copy.config) {
      copy.config.hasDefaultToken = Boolean(copy.config.defaultToken);
      delete copy.config.defaultToken;
    }
    return copy;
  });
}
