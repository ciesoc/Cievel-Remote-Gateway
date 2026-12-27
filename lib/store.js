import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { normalizeLoadedProviders, stripProviderSecrets } from './providers.js';

export const DEFAULT_SETTINGS = {
  preferredInterface: '',
  manualGatewayUrls: [],
  activeGatewayId: '',
  defaultLeaseDuration: 86400,
  autoRenew: true,
  renewLeadSeconds: 300,
  autoFallbackPermanent: true,
  autoRestoreOnStart: true,
  cleanupOnExit: false,
  asciiSafeDescription: false,
  // Desktop system settings
  launchAtStartup: false,
  startMinimized: false,
  closeToTray: true,
  enableNotifications: true,
  // Material You theme
  themeMode: 'system',
  seedColor: '#0061A4',
};

export const DEFAULT_GROUP_ID = 'default-group';

function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

function writeJsonAtomic(filePath, data) {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

export class Store {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.configsDir = path.join(dataDir, 'configs');
    this.groupsFile = path.join(dataDir, 'groups.json');
    this.tunnelsFile = path.join(dataDir, 'tunnels.json');
    this.legacyRulesFile = path.join(dataDir, 'rules.json');
    this.providersFile = path.join(dataDir, 'providers.json');
    this.settingsFile = path.join(dataDir, 'settings.json');
    ensureDir(dataDir);
    ensureDir(this.configsDir);

    this.settings = this._loadSettings();
    this.providers = normalizeLoadedProviders(readJsonSafe(this.providersFile, []));
    this.groups = this._loadGroups();
    this.tunnels = this._loadTunnelsWithMigration();
  }

  _loadSettings() {
    const raw = readJsonSafe(this.settingsFile, {});
    return {
      ...DEFAULT_SETTINGS,
      ...(raw && typeof raw === 'object' ? raw : {}),
      manualGatewayUrls: Array.isArray(raw?.manualGatewayUrls)
        ? raw.manualGatewayUrls.filter((u) => typeof u === 'string' && u.trim())
        : [],
    };
  }

  _loadGroups() {
    const raw = readJsonSafe(this.groupsFile, null);
    if (Array.isArray(raw) && raw.length > 0) return raw;
    const now = new Date().toISOString();
    const initial = [
      {
        id: DEFAULT_GROUP_ID,
        name: '默认隧道组',
        description: '默认分组，可自由新建多个隧道组对服务进行一键启停',
        color: '#0061A4',
        autoStart: false,
        collapsed: false,
        createdAt: now,
        updatedAt: now,
      },
    ];
    writeJsonAtomic(this.groupsFile, initial);
    return initial;
  }

  _loadTunnelsWithMigration() {
    const rawTunnels = readJsonSafe(this.tunnelsFile, null);
    if (Array.isArray(rawTunnels)) return rawTunnels;

    const legacy = readJsonSafe(this.legacyRulesFile, []);
    if (!Array.isArray(legacy) || legacy.length === 0) return [];

    const migrated = legacy.map((r) => ({
      id: r.id || crypto.randomUUID(),
      groupId: DEFAULT_GROUP_ID,
      name: r.name || '未命名隧道',
      description: r.description || r.name || 'Cievel',
      mode: 'provider',
      providerId: 'upnp',
      protocol: String(r.protocol || 'TCP').toUpperCase(),
      externalPort: Number(r.externalPort) || 0,
      internalPort: Number(r.internalPort) || 0,
      internalClient: r.internalClient || '',
      leaseDuration: Number(r.leaseDuration ?? 86400),
      autoRenew: r.autoRenew !== false,
      notes: r.notes || '',
      enabled: Boolean(r.enabled),
      createdAt: r.createdAt || new Date().toISOString(),
      updatedAt: r.updatedAt || new Date().toISOString(),
    }));
    writeJsonAtomic(this.tunnelsFile, migrated);
    return migrated;
  }

  saveGroups() { writeJsonAtomic(this.groupsFile, this.groups); }
  saveTunnels() { writeJsonAtomic(this.tunnelsFile, this.tunnels); }
  saveProviders() { writeJsonAtomic(this.providersFile, this.providers); }
  saveSettings() { writeJsonAtomic(this.settingsFile, this.settings); }

  saveConfigContent(tunnelId, ext = '.conf', content = '') {
    ensureDir(this.configsDir);
    const safeExt = /^\.[a-z0-9]{1,8}$/i.test(ext) ? ext.toLowerCase() : '.conf';
    const filePath = path.join(this.configsDir, `${tunnelId}${safeExt}`);
    fs.writeFileSync(filePath, String(content ?? ''), 'utf8');
    return filePath;
  }

  readConfigContent(filePath) {
    try {
      if (!filePath || !fs.existsSync(filePath)) return '';
      return fs.readFileSync(filePath, 'utf8');
    } catch {
      return '';
    }
  }

  deleteConfigFile(filePath) {
    if (!filePath) return;
    try {
      const resolved = path.resolve(filePath);
      const rel = path.relative(this.configsDir, resolved);
      if (!rel.startsWith('..') && !path.isAbsolute(rel) && fs.existsSync(resolved)) {
        fs.unlinkSync(resolved);
      }
    } catch {
      // ignore
    }
  }

  getGroups() { return this.groups; }
  getGroup(id) { return this.groups.find((g) => g.id === id) || null; }
  upsertGroup(group) {
    const idx = this.groups.findIndex((g) => g.id === group.id);
    if (idx >= 0) this.groups[idx] = group;
    else this.groups.push(group);
    this.saveGroups();
    return group;
  }
  deleteGroup(id) {
    const idx = this.groups.findIndex((g) => g.id === id);
    if (idx < 0) return null;
    const [removed] = this.groups.splice(idx, 1);
    this.saveGroups();
    return removed;
  }

  getTunnels() { return this.tunnels; }
  getTunnel(id) { return this.tunnels.find((t) => t.id === id) || null; }
  upsertTunnel(tunnel) {
    const idx = this.tunnels.findIndex((t) => t.id === tunnel.id);
    if (idx >= 0) this.tunnels[idx] = tunnel;
    else this.tunnels.push(tunnel);
    this.saveTunnels();
    return tunnel;
  }
  deleteTunnel(id) {
    const idx = this.tunnels.findIndex((t) => t.id === id);
    if (idx < 0) return null;
    const [removed] = this.tunnels.splice(idx, 1);
    this.saveTunnels();
    return removed;
  }

  getProviders() { return this.providers; }
  getProvider(id) { return this.providers.find((p) => p.id === id) || null; }
  addProvider(provider) {
    this.providers.push(provider);
    this.saveProviders();
    return provider;
  }
  updateProvider(id, patch) {
    const existing = this.getProvider(id);
    if (!existing) return null;
    const updated = {
      ...existing,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.dashboardUrl !== undefined ? { dashboardUrl: patch.dashboardUrl } : {}),
      enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : existing.enabled,
      config: {
        ...existing.config,
        ...(patch.config && typeof patch.config === 'object' ? patch.config : {}),
      },
    };
    const idx = this.providers.findIndex((p) => p.id === id);
    this.providers[idx] = updated;
    this.saveProviders();
    return updated;
  }
  deleteProvider(id) {
    const idx = this.providers.findIndex((p) => p.id === id);
    if (idx < 0) return null;
    const [removed] = this.providers.splice(idx, 1);
    this.saveProviders();
    return removed;
  }

  getSettings() { return { ...this.settings }; }
  updateSettings(patch) {
    this.settings = { ...this.settings, ...patch };
    this.saveSettings();
    return this.getSettings();
  }

  exportPayload({ includeSecrets = false } = {}) {
    const providersOut = includeSecrets ? this.providers : stripProviderSecrets(this.providers);
    const tunnelsOut = this.tunnels.map((t) => {
      const copy = structuredClone(t);
      if (!includeSecrets && copy.cloudflareToken) copy.cloudflareToken = '';
      if (copy.mode === 'config' && copy.configPath && !copy.configContent) {
        copy.configContent = this.readConfigContent(copy.configPath);
      }
      return copy;
    });
    return {
      app: 'Cievel Remote Gateway',
      version: 2,
      exportedAt: new Date().toISOString(),
      includesSecrets: Boolean(includeSecrets),
      settings: this.getSettings(),
      providers: providersOut,
      groups: this.groups,
      tunnels: tunnelsOut,
    };
  }
}
