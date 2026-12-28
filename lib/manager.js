import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { isIPv4 } from 'node:net';
import {
  discoverGateways,
  inspectGatewayUrl,
  refreshGatewayInfo,
  addPortMapping,
  deletePortMapping,
  listPortMappings,
  UpnpError,
} from './upnp-client.js';
import { isValidIpv4, listLocalInterfaces, pickPreferredInterface } from './netinfo.js';
import { probeTcpPort, buildFirewallCommands } from './probe.js';
import { detectAllBinaries, detectBinary, probeBinaryVersion } from './bin-detect.js';
import { ProcessRunner, splitCommandArgs } from './process-runner.js';
import {
  ADDABLE_PROVIDER_TYPES,
  CONFIG_ENGINES,
  getProviderTypeMeta,
  testSakuraFrpProvider,
  testCloudflareProvider,
  maskProviderSecrets,
} from './providers.js';
import { DEFAULT_GROUP_ID } from './store.js';
import { relayConfig, checkRelay, startRelay } from './relay-client.js';

function validatedRelayConfig(input, previous) {
  try { return relayConfig(input, previous); }
  catch (err) { throw new ValidationError(err.message); }
}

function expandProtocols(protocol) {
  return protocol === 'BOTH' ? ['TCP', 'UDP'] : [protocol];
}

function toAsciiSafe(text, fallback = 'Cievel') {
  const cleaned = String(text || '')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return (cleaned || fallback).slice(0, 63);
}

export class ValidationError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = 'ValidationError';
    this.statusCode = statusCode;
  }
}

export class GatewayManager extends EventEmitter {
  constructor(store, logger, { onNotify = null } = {}) {
    super();
    this.store = store;
    this.logger = logger;
    this.onNotify = onNotify;
    this.gateways = [];
    this.activeGatewayId = store.getSettings().activeGatewayId || '';
    this.routerMappings = [];
    this.lastDiscoveryErrors = [];
    this.scanning = false;
    this.syncing = false;
    this.lastSyncAt = null;
    this.runtime = new Map();
    this.relays = new Map();
    this.renewTimer = null;

    this.runner = new ProcessRunner(logger);
    this.runner.on('update', ({ tunnelId, publicUrl }) => {
      const rt = this._getRuntime(tunnelId);
      rt.publicUrl = publicUrl;
      this._emitChange('tunnel-output');
    });
    this.runner.on('exit', ({ tunnelId, code, error, expected }) => {
      const rt = this._getRuntime(tunnelId);
      if (expected || code === 0) {
        rt.status = 'stopped';
        rt.error = '';
      } else {
        rt.status = 'error';
        rt.error = error || `进程异常退出 (exit code ${code})`;
        const t = this.store.getTunnel(tunnelId);
        if (t && this.store.getSettings().enableNotifications) {
          this.onNotify?.({ title: '隧道异常退出', body: `「${t.name}」: ${rt.error}` });
        }
      }
      this._emitChange('tunnels');
    });
    this.runner.on('output', ({ tunnelId, item }) => {
      this.emit('tunnel-log', { tunnelId, item });
    });
  }

  async init() {
    this.logger.info('system', 'Cievel Remote Gateway 正在初始化...');
    this._startRenewalLoop();
    // Relay restoration must not wait for SSDP or slow IGD mapping enumeration.
    const isRelay = t => this.store.getProvider(t.providerId)?.type === 'relay';
    if (this.store.getSettings().autoRestoreOnStart) await this.restoreEnabledTunnels(isRelay);
    await this.scanGateways({ silentEmpty: true }).catch(err => {
      this.logger.warn('gateway', `UPnP 初始化失败，继续恢复其他隧道: ${err.message}`);
    });
    if (this.renewTimer && this.store.getSettings().autoRestoreOnStart) {
      await this.restoreEnabledTunnels(t => !isRelay(t));
    }
  }

  destroy() {
    if (this.renewTimer) {
      clearInterval(this.renewTimer);
      this.renewTimer = null;
    }
  }

  _emitChange(type = 'state') {
    this.emit('change', { type, at: new Date().toISOString() });
  }

  _getRuntime(tunnelId) {
    if (!this.runtime.has(tunnelId)) {
      this.runtime.set(tunnelId, {
        status: 'stopped',
        error: '',
        activeProtocols: [],
        effectiveLease: null,
        expiresAt: null,
        lastAppliedAt: null,
        localProbe: null,
        publicUrl: '',
      });
    }
    return this.runtime.get(tunnelId);
  }

  _startRenewalLoop() {
    if (this.renewTimer) clearInterval(this.renewTimer);
    this.renewTimer = setInterval(() => {
      this._checkRenewals().catch((err) => {
        this.logger.error('renew', `续租巡检异常: ${err.message}`);
      });
    }, 30_000);
    this.renewTimer.unref?.();
  }

  async _checkRenewals() {
    const gateway = this.getActiveGateway();
    if (!gateway) return;
    const settings = this.store.getSettings();
    if (!settings.autoRenew) return;

    const leadMs = Math.max(30, Number(settings.renewLeadSeconds) || 300) * 1000;
    const now = Date.now();

    for (const tunnel of this.store.getTunnels()) {
      if (tunnel.mode !== 'provider' || tunnel.providerId !== 'upnp') continue;
      if (!tunnel.enabled || tunnel.autoRenew === false) continue;
      const rt = this._getRuntime(tunnel.id);
      if (rt.status !== 'active' && rt.status !== 'partial') continue;
      if (!rt.expiresAt) continue;
      const expiresMs = Date.parse(rt.expiresAt);
      if (!Number.isFinite(expiresMs)) continue;
      if (expiresMs - now <= leadMs) {
        this.logger.info('renew', `UPnP 隧道「${tunnel.name}」即将到期，正在自动续租...`);
        await this.startTunnel(tunnel.id, { isRenewal: true });
      }
    }
  }

  // ---------- Multi-Instance Providers ----------

  addProvider(input) {
    const type = String(input?.type || '').toLowerCase();
    if (type === 'upnp') {
      throw new ValidationError('UPnP 为内置默认供应商，不可重复添加');
    }
    const meta = getProviderTypeMeta(type);
    if (!meta) {
      throw new ValidationError(`不支持的供应商类型: ${type}`);
    }
    const name = String(input?.name || '').trim();
    if (!name) throw new ValidationError('请填写供应商名称');
    if (name.length > 48) throw new ValidationError('供应商名称不能超过 48 个字符');

    const description = String(input?.description || '').trim().slice(0, 160);
    const dashboardUrl = String(input?.dashboardUrl || meta.defaultDashboardUrl || '').trim();
    if (dashboardUrl && !/^https?:\/\//i.test(dashboardUrl)) {
      throw new ValidationError('控制面板 URL 必须以 http:// 或 https:// 开头');
    }

    const cfg = input?.config && typeof input.config === 'object' ? { ...input.config } : {};
    const provider = {
      id: `${type}-${crypto.randomUUID().slice(0, 8)}`,
      type,
      name,
      description,
      editable: true,
      deletable: true,
      builtIn: false,
      enabled: true,
      dashboardUrl,
      supportedProtocols: meta.supportedProtocols,
      config: type === 'relay'
        ? validatedRelayConfig(cfg)
        : type === 'sakurafrp'
          ? {
              apiBaseUrl: String(cfg.apiBaseUrl || 'https://api.natfrp.com/v4').trim(),
              token: String(cfg.token || '').trim(),
              binaryPath: String(cfg.binaryPath || '').trim(),
              extraArgs: String(cfg.extraArgs || '').trim(),
              cachedTunnels: [],
            }
          : {
              binaryPath: String(cfg.binaryPath || '').trim(),
              defaultToken: String(cfg.defaultToken || '').trim(),
              defaultHostname: String(cfg.defaultHostname || '').trim(),
              protocol: ['auto', 'http2', 'quic'].includes(cfg.protocol) ? cfg.protocol : 'auto',
              extraArgs: String(cfg.extraArgs || '').trim(),
            },
    };

    this.store.addProvider(provider);
    this.logger.success('provider', `已添加供应商「${provider.name}」(${meta.label})`);
    this._emitChange('providers');
    return type === 'relay' ? maskProviderSecrets([provider])[0] : provider;
  }

  updateProvider(providerId, patch) {
    const provider = this.store.getProvider(providerId);
    if (!provider) throw new ValidationError('供应商不存在', 404);

    const name = patch.name !== undefined ? String(patch.name).trim() : provider.name;
    if (!name) throw new ValidationError('供应商名称不能为空');
    const description = patch.description !== undefined ? String(patch.description).trim().slice(0, 160) : provider.description;

    // UPnP provider edit also manages UPnP strategy settings previously placed in global Settings!
    if (provider.type === 'upnp') {
      if (patch.upnpSettings && typeof patch.upnpSettings === 'object') {
        const u = patch.upnpSettings;
        const settingsPatch = {};
        if (u.preferredInterface !== undefined) settingsPatch.preferredInterface = String(u.preferredInterface);
        if (u.defaultLeaseDuration !== undefined) {
          settingsPatch.defaultLeaseDuration = Math.max(0, Math.min(604800, Number(u.defaultLeaseDuration) || 0));
        }
        if (u.renewLeadSeconds !== undefined) {
          settingsPatch.renewLeadSeconds = Math.max(30, Math.min(86400, Number(u.renewLeadSeconds) || 300));
        }
        for (const key of ['autoRenew', 'autoFallbackPermanent', 'asciiSafeDescription', 'autoRestoreOnStart', 'cleanupOnExit']) {
          if (u[key] !== undefined) settingsPatch[key] = Boolean(u[key]);
        }
        this.store.updateSettings(settingsPatch);
      }
      const updated = this.store.updateProvider(providerId, { name, description, enabled: patch.enabled });
      this.logger.info('provider', `已更新 UPnP 供应商与转发策略`);
      this._emitChange('providers');
      return updated;
    }

    const dashboardUrl = patch.dashboardUrl !== undefined ? String(patch.dashboardUrl).trim() : provider.dashboardUrl;
    if (dashboardUrl && !/^https?:\/\//i.test(dashboardUrl)) {
      throw new ValidationError('控制面板 URL 必须以 http:// 或 https:// 开头');
    }

    const nextConfig = provider.type === 'relay'
      ? validatedRelayConfig(patch.config, provider.config)
      : { ...provider.config, ...(patch.config || {}) };
    if (provider.type === 'sakurafrp' && patch.config?.token === undefined) {
      nextConfig.token = provider.config.token;
    }
    if (provider.type === 'cloudflare' && patch.config?.defaultToken === undefined) {
      nextConfig.defaultToken = provider.config.defaultToken;
    }

    const updated = this.store.updateProvider(providerId, {
      name,
      description,
      dashboardUrl,
      enabled: patch.enabled,
      config: nextConfig,
    });
    this.logger.info('provider', `已保存供应商「${updated.name}」配置`);
    this._emitChange('providers');
    if (provider.type === 'relay' && (updated.enabled !== provider.enabled ||
        Object.keys(nextConfig).some(key => nextConfig[key] !== provider.config[key]))) {
      for (const tunnel of this.store.getTunnels()) {
        if (tunnel.providerId === providerId && this.relays.has(tunnel.id)) this._startRelayTunnel(tunnel, updated);
      }
    }
    return provider.type === 'relay' ? maskProviderSecrets([updated])[0] : updated;
  }

  deleteProvider(providerId) {
    const provider = this.store.getProvider(providerId);
    if (!provider) throw new ValidationError('供应商不存在', 404);
    if (!provider.deletable) {
      throw new ValidationError(`内置供应商「${provider.name}」不可删除`, 403);
    }
    const usedCount = this.store.getTunnels().filter((t) => t.mode === 'provider' && t.providerId === providerId).length;
    if (usedCount > 0) {
      throw new ValidationError(`该供应商下仍有 ${usedCount} 条关联隧道，请先删除或切换这些隧道`);
    }
    this.store.deleteProvider(providerId);
    this.logger.info('provider', `已删除供应商「${provider.name}」`);
    this._emitChange('providers');
    return { deleted: true, id: providerId };
  }

  async detectBinaryWithVersion(engine, customPath = '') {
    const bin = detectBinary(engine, customPath);
    if (!bin.found) return { ...bin, version: '' };
    const ver = await probeBinaryVersion(bin.path, engine);
    return { ...bin, version: ver.ok ? ver.version : '', versionError: ver.error || '' };
  }

  async testProvider(providerId) {
    const provider = this.store.getProvider(providerId);
    if (!provider) throw new ValidationError('供应商不存在', 404);

    if (provider.type === 'upnp') {
      const result = await this.scanGateways();
      const gw = this.getActiveGateway();
      return {
        ok: Boolean(gw),
        message: gw ? `已连接网关 ${gw.friendlyName}（WAN IP: ${gw.externalIp || '未获取'}）` : '未发现局域网 UPnP 网关',
        gateways: result.gateways,
      };
    }

    if (provider.type === 'relay') return checkRelay(provider.config);

    if (provider.type === 'sakurafrp') {
      const result = await testSakuraFrpProvider(provider);
      if (result.ok) {
        this.store.updateProvider(providerId, { config: { ...provider.config, cachedTunnels: result.tunnels } });
        this.logger.success('provider', `「${provider.name}」测试成功: ${result.message}`);
      } else {
        this.logger.warn('provider', `「${provider.name}」测试未通过: ${result.message}`);
      }
      this._emitChange('providers');
      return result;
    }

    if (provider.type === 'cloudflare') {
      const result = await testCloudflareProvider(provider);
      if (result.ok) this.logger.success('provider', `「${provider.name}」检测成功: ${result.message}`);
      else this.logger.warn('provider', `「${provider.name}」检测未通过: ${result.message}`);
      this._emitChange('providers');
      return result;
    }

    throw new ValidationError('不支持的供应商类型');
  }

  // ---------- UPnP Gateways ----------

  getActiveGateway() {
    if (this.activeGatewayId) {
      const found = this.gateways.find((g) => g.id === this.activeGatewayId);
      if (found) return found;
    }
    return this.gateways[0] || null;
  }

  setActiveGateway(gatewayId) {
    const found = this.gateways.find((g) => g.id === gatewayId);
    if (!found) throw new ValidationError('未找到指定的网关设备');
    this.activeGatewayId = found.id;
    this.store.updateSettings({ activeGatewayId: found.id });
    this.logger.info('gateway', `已切换活动 UPnP 网关: ${found.friendlyName} (${found.host})`);
    this._emitChange('gateway');
    return found;
  }

  async scanGateways({ silentEmpty = false } = {}) {
    if (this.scanning) {
      return { gateways: this.gateways, errors: this.lastDiscoveryErrors, scanning: true };
    }
    this.scanning = true;
    this._emitChange('scan-start');
    const settings = this.store.getSettings();

    try {
      const { gateways, errors } = await discoverGateways({
        preferredInterface: settings.preferredInterface,
        manualUrls: settings.manualGatewayUrls,
      });
      this.gateways = gateways;
      this.lastDiscoveryErrors = errors;

      if (gateways.length > 0) {
        if (!this.activeGatewayId || !gateways.some((g) => g.id === this.activeGatewayId)) {
          this.activeGatewayId = gateways[0].id;
        }
        const active = this.getActiveGateway();
        this.logger.success('gateway', `发现 ${gateways.length} 个 UPnP 网关，当前使用: ${active.friendlyName}（WAN IP: ${active.externalIp || '未获取'}）`);
        await this.syncRouterMappings({ quiet: true });
      } else {
        this.routerMappings = [];
        this._markEnabledUpnpPending();
        if (!silentEmpty) this.logger.warn('gateway', '未发现支持 UPnP IGD 的路由器，可打开「供应商 → UPnP 控制面板」手动连接。');
      }
      return { gateways: this.gateways, errors };
    } finally {
      this.scanning = false;
      this._emitChange('scan-end');
    }
  }

  async addManualGateway(url) {
    const clean = String(url || '').trim();
    if (!/^https?:\/\/.+/i.test(clean)) {
      throw new ValidationError('请输入有效的 HTTP/HTTPS 描述文件 URL');
    }
    const settings = this.store.getSettings();
    const gw = await inspectGatewayUrl(clean, 'manual', settings.preferredInterface);
    const idx = this.gateways.findIndex((g) => g.id === gw.id);
    if (idx >= 0) this.gateways[idx] = gw;
    else this.gateways.unshift(gw);

    const urls = new Set(settings.manualGatewayUrls);
    urls.add(clean);
    this.store.updateSettings({ manualGatewayUrls: Array.from(urls), activeGatewayId: gw.id });
    this.activeGatewayId = gw.id;
    this.logger.success('gateway', `已手动连接 UPnP 网关: ${gw.friendlyName}`);
    await this.syncRouterMappings({ quiet: true });
    this._emitChange('gateway');
    return gw;
  }

  removeManualGateway(url) {
    const clean = String(url || '').trim();
    const settings = this.store.getSettings();
    const nextUrls = settings.manualGatewayUrls.filter((u) => u !== clean);
    this.store.updateSettings({ manualGatewayUrls: nextUrls });
    this.gateways = this.gateways.filter((g) => !(g.source === 'manual' && g.location === clean));
    if (this.activeGatewayId && !this.gateways.some((g) => g.id === this.activeGatewayId)) {
      this.activeGatewayId = this.gateways[0]?.id || '';
    }
    this._emitChange('gateway');
    return nextUrls;
  }

  _markEnabledUpnpPending() {
    for (const tunnel of this.store.getTunnels()) {
      if (tunnel.mode !== 'provider' || tunnel.providerId !== 'upnp') continue;
      const rt = this._getRuntime(tunnel.id);
      if (tunnel.enabled) {
        rt.status = 'pending';
        rt.activeProtocols = [];
        rt.error = '等待连接到 UPnP 网关';
      } else {
        rt.status = 'stopped';
        rt.activeProtocols = [];
        rt.error = '';
      }
    }
  }

  async syncRouterMappings({ quiet = false } = {}) {
    const gateway = this.getActiveGateway();
    if (!gateway) {
      this.routerMappings = [];
      this._markEnabledUpnpPending();
      return [];
    }
    this.syncing = true;
    try {
      await refreshGatewayInfo(gateway);
      const raw = await listPortMappings(gateway);
      const upnpTunnels = this.store.getTunnels().filter((t) => t.mode === 'provider' && t.providerId === 'upnp');

      const annotated = raw.map((entry) => {
        const matched = upnpTunnels.find(
          (t) => t.externalPort === entry.externalPort && expandProtocols(t.protocol).includes(entry.protocol)
        );
        return { ...entry, managed: Boolean(matched), tunnelId: matched?.id || null, tunnelName: matched?.name || null };
      });
      this.routerMappings = annotated;
      this.lastSyncAt = new Date().toISOString();

      for (const tunnel of upnpTunnels) {
        const rt = this._getRuntime(tunnel.id);
        const protos = expandProtocols(tunnel.protocol);
        const matches = protos.map((proto) => annotated.find((m) => m.externalPort === tunnel.externalPort && m.protocol === proto)).filter(Boolean);
        const ownActive = matches.filter((m) => m.internalClient === tunnel.internalClient && m.internalPort === tunnel.internalPort);
        const conflicts = matches.filter((m) => m.internalClient !== tunnel.internalClient || m.internalPort !== tunnel.internalPort);
        rt.activeProtocols = ownActive.map((m) => m.protocol);

        if (conflicts.length > 0 && ownActive.length === 0) {
          rt.status = 'conflict';
          rt.error = `端口 ${tunnel.externalPort} 已被 ${conflicts[0].internalClient}:${conflicts[0].internalPort} (${conflicts[0].description || '外部规则'}) 占用`;
        } else if (ownActive.length === protos.length) {
          rt.status = 'active';
          rt.error = '';
          const lease = ownActive[0].leaseDuration;
          rt.effectiveLease = lease;
          if (lease === 0) rt.expiresAt = null;
          else if (!rt.expiresAt) rt.expiresAt = new Date(Date.now() + lease * 1000).toISOString();
        } else if (ownActive.length > 0) {
          rt.status = 'partial';
          rt.error = conflicts.length > 0 ? `部分协议冲突 (${conflicts.map((c) => c.protocol).join(', ')})` : `仅 ${ownActive.map((m) => m.protocol).join('+')} 生效`;
        } else if (tunnel.enabled) {
          if (rt.status === 'active' || rt.status === 'stopped') {
            rt.status = 'pending';
            rt.error = '路由器上暂无此映射';
          }
        } else {
          rt.status = 'stopped';
          rt.error = '';
          rt.expiresAt = null;
        }
      }

      if (!quiet) this.logger.info('sync', `已同步 UPnP 映射表，共 ${annotated.length} 条。`);
      this._emitChange('sync');
      return annotated;
    } catch (err) {
      this.logger.error('sync', `同步 UPnP 映射表失败: ${err.message}`);
      throw err;
    } finally {
      this.syncing = false;
    }
  }

  // ---------- Tunnel Groups ----------

  createGroup(input) {
    const name = String(input?.name || '').trim();
    if (!name) throw new ValidationError('请填写隧道组名称');
    const now = new Date().toISOString();
    const color = /^#[0-9a-fA-F]{6}$/.test(String(input?.color || '')) ? input.color : '#0061A4';
    const group = {
      id: crypto.randomUUID(),
      name: name.slice(0, 40),
      description: String(input?.description || '').trim().slice(0, 120),
      color,
      autoStart: Boolean(input?.autoStart),
      collapsed: false,
      createdAt: now,
      updatedAt: now,
    };
    this.store.upsertGroup(group);
    this.logger.info('group', `已创建隧道组「${group.name}」`);
    this._emitChange('groups');
    return group;
  }

  updateGroup(id, input) {
    const existing = this.store.getGroup(id);
    if (!existing) throw new ValidationError('隧道组不存在', 404);
    const name = input.name !== undefined ? String(input.name).trim() : existing.name;
    if (!name) throw new ValidationError('隧道组名称不能为空');
    const updated = {
      ...existing,
      name: name.slice(0, 40),
      description: input.description !== undefined ? String(input.description).trim().slice(0, 120) : existing.description,
      color: input.color !== undefined && /^#[0-9a-fA-F]{6}$/.test(String(input.color)) ? input.color : existing.color,
      autoStart: input.autoStart !== undefined ? Boolean(input.autoStart) : existing.autoStart,
      collapsed: input.collapsed !== undefined ? Boolean(input.collapsed) : existing.collapsed,
      updatedAt: new Date().toISOString(),
    };
    this.store.upsertGroup(updated);
    this._emitChange('groups');
    return updated;
  }

  async deleteGroup(id, { deleteTunnels = false } = {}) {
    const groups = this.store.getGroups();
    if (groups.length <= 1) throw new ValidationError('至少需要保留一个隧道组');
    const existing = this.store.getGroup(id);
    if (!existing) throw new ValidationError('隧道组不存在', 404);
    const children = this.store.getTunnels().filter((t) => t.groupId === id);
    if (deleteTunnels) {
      for (const t of children) await this.deleteTunnel(t.id);
    } else {
      const fallback = groups.find((g) => g.id !== id);
      for (const t of children) {
        this.store.upsertTunnel({ ...t, groupId: fallback.id, updatedAt: new Date().toISOString() });
      }
    }
    this.store.deleteGroup(id);
    this.logger.info('group', `已删除隧道组「${existing.name}」`);
    this._emitChange('groups');
    return { deleted: true, id };
  }

  async startGroup(id) {
    const group = this.store.getGroup(id);
    if (!group) throw new ValidationError('隧道组不存在', 404);
    const list = this.store.getTunnels().filter((t) => t.groupId === id);
    const results = [];
    for (const t of list) results.push(await this.startTunnel(t.id));
    return results;
  }

  async stopGroup(id) {
    const group = this.store.getGroup(id);
    if (!group) throw new ValidationError('隧道组不存在', 404);
    const list = this.store.getTunnels().filter((t) => t.groupId === id);
    const results = [];
    for (const t of list) results.push(await this.stopTunnel(t.id));
    return results;
  }

  // ---------- Tunnels ----------

  _normalizeTunnelInput(input, existing = null) {
    const settings = this.store.getSettings();
    const preferred = pickPreferredInterface(settings.preferredInterface);

    const name = String(input.name ?? existing?.name ?? '').trim();
    if (!name) throw new ValidationError('请填写隧道名称');
    if (name.length > 48) throw new ValidationError('隧道名称不能超过 48 个字符');

    let groupId = String(input.groupId ?? existing?.groupId ?? DEFAULT_GROUP_ID);
    if (!this.store.getGroup(groupId)) groupId = this.store.getGroups()[0]?.id || DEFAULT_GROUP_ID;

    const mode = String(input.mode ?? existing?.mode ?? 'provider').toLowerCase();
    if (mode !== 'provider' && mode !== 'config') throw new ValidationError('隧道模式必须是 provider 或 config');

    const notes = String(input.notes ?? existing?.notes ?? '').trim().slice(0, 240);
    const description = String(input.description ?? existing?.description ?? name).trim().slice(0, 63) || name;

    if (mode === 'config') {
      const configEngine = String(input.configEngine ?? existing?.configEngine ?? 'frpc');
      const engineMeta = CONFIG_ENGINES.find((e) => e.id === configEngine);
      if (!engineMeta) throw new ValidationError('请选择有效的配置类型 (frpc / ngrok / cloudflared / custom)');

      const configPath = String(input.configPath ?? existing?.configPath ?? '').trim();
      const configContent = input.configContent !== undefined ? String(input.configContent) : existing?.configContent ?? '';
      if (!configPath && !configContent.trim()) {
        throw new ValidationError('请填写配置信息生成预览，或选择本地配置文件路径');
      }

      const configMeta = input.configMeta && typeof input.configMeta === 'object' ? { ...input.configMeta } : existing?.configMeta || {};
      const customBinaryPath = String(input.customBinaryPath ?? existing?.customBinaryPath ?? '').trim();
      const customArgs = String(input.customArgs ?? existing?.customArgs ?? engineMeta.defaultArgs).trim() || engineMeta.defaultArgs;
      const internalClient = String(configMeta.localIP || input.internalClient || existing?.internalClient || '').trim();
      const internalPort = Number(configMeta.localPort || input.internalPort || existing?.internalPort || 0) || 0;

      return {
        groupId,
        name,
        description,
        mode: 'config',
        providerId: null,
        protocol: configEngine === 'frpc' ? 'frp' : configEngine,
        configEngine,
        configMeta,
        configPath,
        configContent,
        customBinaryPath,
        customArgs,
        internalClient,
        internalPort,
        externalPort: 0,
        notes,
      };
    }

    // Provider mode
    const providerId = String(input.providerId ?? existing?.providerId ?? 'upnp');
    const provider = this.store.getProvider(providerId);
    if (!provider) throw new ValidationError('所选供应商不存在，请先在「供应商」页面添加');

    if (provider.type === 'upnp' || provider.type === 'relay') {
      const relay = provider.type === 'relay';
      const rawProto = String(input.protocol ?? existing?.protocol ?? 'TCP').toUpperCase();
      if (!provider.supportedProtocols.includes(rawProto)) {
        throw new ValidationError(`${provider.name} 仅支持 ${provider.supportedProtocols.join(' / ')}`);
      }
      const externalPort = Number(input.externalPort ?? existing?.externalPort);
      const internalPort = Number(input.internalPort ?? existing?.internalPort ?? externalPort);
      if (!Number.isInteger(externalPort) || externalPort < 1 || externalPort > 65535) throw new ValidationError('外网端口必须是 1 ~ 65535 的整数');
      if (!Number.isInteger(internalPort) || internalPort < 1 || internalPort > 65535) throw new ValidationError('内网端口必须是 1 ~ 65535 的整数');
      const internalClient = String(input.internalClient ?? existing?.internalClient ?? (relay ? '127.0.0.1' : preferred.address)).trim();
      if (relay ? !isIPv4(internalClient) : !isValidIpv4(internalClient)) throw new ValidationError('内网目标 IP 必须是有效的 IPv4 地址');
      if (relay && this._targetsConsole(internalClient, internalPort, rawProto)) throw new ValidationError('不能将本机管理接口发布到公网');

      const leaseRaw = input.leaseDuration ?? existing?.leaseDuration ?? settings.defaultLeaseDuration;
      const leaseDuration = Math.max(0, Math.min(604800, Number.parseInt(leaseRaw, 10) || 0));
      const autoRenew = input.autoRenew !== undefined ? Boolean(input.autoRenew) : existing?.autoRenew ?? true;

      const newProtos = expandProtocols(rawProto);
      for (const other of this.store.getTunnels()) {
        if (existing && other.id === existing.id) continue;
        if (other.mode !== 'provider' || other.providerId !== providerId) continue;
        if (other.externalPort !== externalPort) continue;
        const overlap = expandProtocols(other.protocol).filter((p) => newProtos.includes(p));
        if (overlap.length > 0) throw new ValidationError(`${provider.name} 外网端口 ${externalPort} (${overlap.join('/')}) 已被「${other.name}」使用`);
      }

      return {
        groupId,
        name,
        description,
        mode: 'provider',
        providerId,
        protocol: rawProto,
        externalPort,
        internalPort,
        internalClient,
        ...(!relay ? { leaseDuration, autoRenew } : {}),
        notes,
      };
    }

    if (provider.type === 'sakurafrp') {
      const rawProto = String(input.protocol ?? existing?.protocol ?? 'TCP').toUpperCase();
      if (!provider.supportedProtocols.includes(rawProto)) {
        throw new ValidationError(`SakuraFRP 支持协议: ${provider.supportedProtocols.join(' / ')}`);
      }
      const remoteTunnelId = String(input.remoteTunnelId ?? existing?.remoteTunnelId ?? '').trim();
      if (!remoteTunnelId) throw new ValidationError('请填写或选择 SakuraFRP 隧道 ID');
      return {
        groupId,
        name,
        description,
        mode: 'provider',
        providerId: provider.id,
        protocol: rawProto,
        remoteTunnelId,
        internalClient: String(input.internalClient ?? existing?.internalClient ?? '127.0.0.1').trim(),
        internalPort: Number(input.internalPort ?? existing?.internalPort ?? 0) || 0,
        externalPort: 0,
        remoteAddress: String(input.remoteAddress ?? existing?.remoteAddress ?? '').trim(),
        notes,
      };
    }

    if (provider.type === 'cloudflare') {
      const rawProto = String(input.protocol ?? existing?.protocol ?? 'HTTP').toUpperCase();
      if (!provider.supportedProtocols.includes(rawProto)) {
        throw new ValidationError(`Cloudflare Tunnel 支持协议: ${provider.supportedProtocols.join(' / ')}`);
      }
      const cfMode = String(input.cfMode ?? existing?.cfMode ?? 'quick').toLowerCase();
      const internalClient = String(input.internalClient ?? existing?.internalClient ?? '127.0.0.1').trim();
      const internalPort = Number(input.internalPort ?? existing?.internalPort ?? 0) || 0;
      const localUrl = String(input.localUrl ?? existing?.localUrl ?? '').trim() || (internalPort ? `http://${internalClient}:${internalPort}` : '');
      const cloudflareToken = String(input.cloudflareToken ?? existing?.cloudflareToken ?? '').trim();
      const hostname = String(input.hostname ?? existing?.hostname ?? '').trim();
      if (cfMode === 'quick' && !localUrl) throw new ValidationError('Quick Tunnel 请填写本地服务地址');
      if (cfMode === 'token' && !cloudflareToken && !provider.config?.defaultToken) throw new ValidationError('Token 模式请填写 Tunnel Token');
      return {
        groupId,
        name,
        description,
        mode: 'provider',
        providerId: provider.id,
        protocol: rawProto,
        cfMode,
        localUrl,
        cloudflareToken,
        hostname,
        internalClient,
        internalPort,
        externalPort: 0,
        notes,
      };
    }

    throw new ValidationError('暂不支持该供应商类型');
  }

  async createTunnel(input) {
    const normalized = this._normalizeTunnelInput(input);
    const startNow = input.startNow !== undefined ? Boolean(input.startNow) : true;
    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    const tunnel = { id, ...normalized, enabled: startNow, createdAt: now, updatedAt: now };

    if (tunnel.mode === 'config' && tunnel.configContent && tunnel.configContent.trim()) {
      const meta = CONFIG_ENGINES.find((e) => e.id === tunnel.configEngine) || CONFIG_ENGINES[0];
      tunnel.configPath = this.store.saveConfigContent(id, meta.defaultExt, tunnel.configContent);
    }

    this.store.upsertTunnel(tunnel);
    this.logger.info('tunnel', `已创建隧道「${tunnel.name}」`);

    if (startNow) await this.startTunnel(tunnel.id);
    else this._getRuntime(tunnel.id).status = 'stopped';

    if (tunnel.internalPort > 0) await this.probeTunnel(tunnel.id).catch(() => {});
    this._emitChange('tunnels');
    return this.getEnrichedTunnel(tunnel.id);
  }

  async updateTunnel(id, input) {
    const existing = this.store.getTunnel(id);
    if (!existing) throw new ValidationError('隧道不存在', 404);
    const normalized = this._normalizeTunnelInput(input, existing);
    const wasRunning = existing.enabled || this._getRuntime(id).status === 'active';
    if (wasRunning) await this._stopTunnelInternal(existing, { quiet: true });

    const changedSource = existing.providerId !== normalized.providerId &&
      [existing.providerId, normalized.providerId].some(pid => this.store.getProvider(pid)?.type === 'relay');
    if (changedSource) this.runtime.delete(id);
    const base = changedSource ? { id, enabled: existing.enabled, createdAt: existing.createdAt } : existing;
    const updated = { ...base, ...normalized, updatedAt: new Date().toISOString() };
    if (updated.mode === 'config' && normalized.configContent !== undefined && normalized.configContent.trim()) {
      const meta = CONFIG_ENGINES.find((e) => e.id === updated.configEngine) || CONFIG_ENGINES[0];
      updated.configPath = this.store.saveConfigContent(id, meta.defaultExt, normalized.configContent);
    }

    this.store.upsertTunnel(updated);
    if (wasRunning && existing.enabled) await this.startTunnel(id);
    else if (updated.internalPort > 0) await this.probeTunnel(updated.id).catch(() => {});
    this._emitChange('tunnels');
    return this.getEnrichedTunnel(id);
  }

  async deleteTunnel(id) {
    const existing = this.store.getTunnel(id);
    if (!existing) throw new ValidationError('隧道不存在', 404);
    await this._stopTunnelInternal(existing, { quiet: true });
    if (existing.mode === 'config' && existing.configPath) this.store.deleteConfigFile(existing.configPath);
    this.store.deleteTunnel(id);
    this.runtime.delete(id);
    this.logger.info('tunnel', `已删除隧道「${existing.name}」`);
    if (existing.mode === 'provider' && existing.providerId === 'upnp') {
      await this.syncRouterMappings({ quiet: true }).catch(() => {});
    }
    this._emitChange('tunnels');
    return { deleted: true, id };
  }

  async _stopTunnelInternal(tunnel, { quiet = false } = {}) {
    if (this.relays.has(tunnel.id)) {
      this.relays.get(tunnel.id)();
      this.relays.delete(tunnel.id);
    } else if (tunnel.mode === 'provider' && tunnel.providerId === 'upnp') {
      const gw = this.getActiveGateway();
      if (gw) {
        for (const proto of expandProtocols(tunnel.protocol)) {
          try {
            await deletePortMapping(gw, { externalPort: tunnel.externalPort, protocol: proto });
          } catch (err) {
            if (err instanceof UpnpError && err.code === 714) continue;
            if (!quiet) this.logger.warn('tunnel', `删除 UPnP 映射失败: ${err.message}`);
          }
        }
      }
    } else {
      await this.runner.stop(tunnel.id);
    }
  }

  async startTunnel(id, { isRenewal = false } = {}) {
    const tunnel = this.store.getTunnel(id);
    if (!tunnel) throw new ValidationError('隧道不存在', 404);
    tunnel.enabled = true;
    tunnel.updatedAt = new Date().toISOString();
    this.store.upsertTunnel(tunnel);
    if (tunnel.mode === 'provider' && tunnel.providerId === 'upnp') return this._startUpnpTunnel(tunnel, { isRenewal });
    const provider = this.store.getProvider(tunnel.providerId);
    if (provider?.type === 'relay') {
      if (this._getRuntime(id).status === 'active' && this.relays.has(id)) return this.getEnrichedTunnel(id);
      return this._startRelayTunnel(tunnel, provider);
    }
    return this._startProcessTunnel(tunnel);
  }

  _targetsConsole(host, port, protocol) {
    if (protocol === 'UDP' || port !== this.consolePort) return false;
    return host.startsWith('127.') || host === '0.0.0.0' || listLocalInterfaces().some(iface => iface.address === host);
  }

  _startRelayTunnel(tunnel, provider) {
    const { id } = tunnel;
    this.relays.get(id)?.();
    const rt = this._getRuntime(id);
    const update = (status, error) => {
      const active = status === 'active';
      rt.status = status;
      rt.error = error;
      rt.activeProtocols = active ? expandProtocols(tunnel.protocol) : [];
      rt.publicUrl = active ? `${provider.config.host}:${tunnel.externalPort}` : '';
      if (active) {
        rt.lastAppliedAt = new Date().toISOString();
        this.logger.success('relay', `「${tunnel.name}」已在中转服务器监听 ${tunnel.protocol} ${rt.publicUrl}`);
      } else if (error) this.logger.warn('relay', `「${tunnel.name}」${error}`);
      this._emitChange('tunnels');
    };
    update('pending', '');
    const blocked = this._targetsConsole(tunnel.internalClient, tunnel.internalPort, tunnel.protocol);
    if (blocked || !provider.enabled || !provider.config.token) {
      update('error', blocked ? '不能将本机管理接口发布到公网' : provider.enabled ? '请先填写中转密钥' : '中转供应商已停用');
      this.relays.set(id, () => {});
    } else {
      this.relays.set(id, startRelay(provider.config, tunnel, update));
    }
    return this.getEnrichedTunnel(id);
  }

  async _startUpnpTunnel(tunnel, { isRenewal = false } = {}) {
    const rt = this._getRuntime(tunnel.id);
    const gateway = this.getActiveGateway();
    if (!gateway) {
      rt.status = 'pending';
      rt.error = '尚未发现 UPnP 网关，请前往「供应商 → UPnP → 控制面板」扫描';
      this._emitChange('tunnels');
      return this.getEnrichedTunnel(tunnel.id);
    }

    const settings = this.store.getSettings();
    const desc = settings.asciiSafeDescription ? toAsciiSafe(tunnel.description, `Cievel-${tunnel.externalPort}`) : tunnel.description || tunnel.name;
    const protos = expandProtocols(tunnel.protocol);
    const succeeded = [];
    const errors = [];
    let effectiveLease = tunnel.leaseDuration;
    let isConflict = false;

    for (const proto of protos) {
      try {
        await addPortMapping(gateway, {
          externalPort: tunnel.externalPort,
          internalPort: tunnel.internalPort,
          internalClient: tunnel.internalClient,
          protocol: proto,
          description: desc,
          leaseDuration: effectiveLease,
        });
        succeeded.push(proto);
      } catch (err) {
        if (settings.autoFallbackPermanent && err instanceof UpnpError && err.code === 725 && effectiveLease !== 0) {
          try {
            effectiveLease = 0;
            await addPortMapping(gateway, { externalPort: tunnel.externalPort, internalPort: tunnel.internalPort, internalClient: tunnel.internalClient, protocol: proto, description: desc, leaseDuration: 0 });
            succeeded.push(proto);
            continue;
          } catch (retryErr) { err = retryErr; }
        } else if (settings.autoFallbackPermanent && effectiveLease === 0 && err instanceof UpnpError && [402, 501, 725].includes(err.code)) {
          try {
            effectiveLease = 86400;
            await addPortMapping(gateway, { externalPort: tunnel.externalPort, internalPort: tunnel.internalPort, internalClient: tunnel.internalClient, protocol: proto, description: desc, leaseDuration: 86400 });
            succeeded.push(proto);
            continue;
          } catch (retryErr) { err = retryErr; }
        }
        if (err instanceof UpnpError && (err.code === 718 || err.code === 729)) isConflict = true;
        let msg = err.message;
        if (err instanceof UpnpError && err.code === 718 && !gateway.isMock) {
          const clientIp = String(tunnel.internalClient || '').trim();
          const reallyExists = this.routerMappings.some((m) => m.externalPort === tunnel.externalPort && m.protocol === proto && (m.internalClient !== clientIp || m.internalPort !== tunnel.internalPort));
          if (!reallyExists && clientIp.startsWith('127.')) {
            const preferredLan = gateway.localInterface || pickPreferredInterface(settings.preferredInterface).address;
            msg = `内网目标 IP 不能填 ${clientIp}，请改为局域网 IP ${preferredLan}。`;
          }
        }
        errors.push(`${proto}: ${msg}`);
      }
    }

    rt.activeProtocols = succeeded;
    rt.effectiveLease = succeeded.length > 0 ? effectiveLease : null;
    rt.lastAppliedAt = new Date().toISOString();
    rt.expiresAt = succeeded.length > 0 && effectiveLease > 0 ? new Date(Date.now() + effectiveLease * 1000).toISOString() : null;

    if (succeeded.length === protos.length) {
      rt.status = 'active';
      rt.error = '';
      this.logger.success(isRenewal ? 'renew' : 'tunnel', `${isRenewal ? '自动续租' : '已启动'} UPnP 隧道「${tunnel.name}」: ${tunnel.protocol} ${gateway.externalIp || 'WAN'}:${tunnel.externalPort} → ${tunnel.internalClient}:${tunnel.internalPort}`);
    } else if (succeeded.length > 0) {
      rt.status = 'partial';
      rt.error = errors.join('；');
    } else {
      rt.status = isConflict ? 'conflict' : 'error';
      rt.error = errors.join('；') || '添加 UPnP 端口映射失败';
      this.logger.error('tunnel', `启动「${tunnel.name}」失败: ${rt.error}`);
    }

    await this.syncRouterMappings({ quiet: true }).catch(() => {});
    this._emitChange('tunnels');
    return this.getEnrichedTunnel(tunnel.id);
  }

  async _startProcessTunnel(tunnel) {
    const rt = this._getRuntime(tunnel.id);
    try {
      let command = '';
      let args = [];
      let cwd = undefined;

      if (tunnel.mode === 'config') {
        const cfgPath = tunnel.configPath;
        if (!cfgPath || !fs.existsSync(cfgPath)) throw new Error(`找不到配置文件: ${cfgPath || '(空)'}`);
        cwd = path.dirname(cfgPath);
        if (tunnel.configEngine === 'custom') {
          if (!tunnel.customBinaryPath) throw new Error('自定义命令模式必须指定可执行文件路径');
          command = tunnel.customBinaryPath;
        } else {
          const bin = detectBinary(tunnel.configEngine, tunnel.customBinaryPath || '');
          if (!bin.found) throw new Error(`未检测到 ${tunnel.configEngine} 可执行文件，请在配置中指定路径或目录`);
          command = bin.path;
        }
        const meta = CONFIG_ENGINES.find((e) => e.id === tunnel.configEngine) || CONFIG_ENGINES[0];
        args = splitCommandArgs(tunnel.customArgs || meta.defaultArgs, cfgPath);
      } else {
        const provider = this.store.getProvider(tunnel.providerId);
        if (!provider) throw new Error('关联的供应商已不存在');
        if (provider.type === 'sakurafrp') {
          const token = String(provider.config?.token || '').trim();
          if (!token) throw new Error(`请先编辑供应商「${provider.name}」填写 Token`);
          const bin = detectBinary('frpc', provider.config?.binaryPath || '');
          if (!bin.found) throw new Error(bin.error || '未检测到 frpc 可执行文件');
          command = bin.path;
          args = ['-f', `${token}:${tunnel.remoteTunnelId}`];
          if (provider.config?.extraArgs) args.push(...splitCommandArgs(provider.config.extraArgs, ''));
        } else if (provider.type === 'cloudflare') {
          const bin = detectBinary('cloudflared', provider.config?.binaryPath || '');
          if (!bin.found) throw new Error(bin.error || '未检测到 cloudflared 可执行文件');
          command = bin.path;
          const cfProto = provider.config?.protocol;
          if (tunnel.cfMode === 'token') {
            const token = String(tunnel.cloudflareToken || provider.config?.defaultToken || '').trim();
            if (!token) throw new Error('缺少 Cloudflare Tunnel Token');
            args = ['tunnel'];
            if (cfProto && cfProto !== 'auto') args.push('--protocol', cfProto);
            args.push('run', '--token', token);
          } else {
            args = ['tunnel'];
            if (cfProto && cfProto !== 'auto') args.push('--protocol', cfProto);
            args.push('--url', tunnel.localUrl);
          }
          if (provider.config?.extraArgs) args.push(...splitCommandArgs(provider.config.extraArgs, ''));
        } else {
          throw new Error(`不支持的供应商类型: ${provider.type}`);
        }
      }

      const info = this.runner.start({ tunnelId: tunnel.id, tunnelName: tunnel.name, command, args, cwd });
      rt.status = 'active';
      rt.error = '';
      rt.lastAppliedAt = new Date().toISOString();
      rt.publicUrl = info.publicUrl || tunnel.remoteAddress || tunnel.hostname || '';
      this.logger.success('tunnel', `已启动隧道「${tunnel.name}」(PID ${info.pid || '?'})`);
    } catch (err) {
      rt.status = 'error';
      rt.error = err.message;
      this.logger.error('tunnel', `启动隧道「${tunnel.name}」失败: ${err.message}`);
    }
    this._emitChange('tunnels');
    return this.getEnrichedTunnel(tunnel.id);
  }

  async stopTunnel(id) {
    const tunnel = this.store.getTunnel(id);
    if (!tunnel) throw new ValidationError('隧道不存在', 404);
    tunnel.enabled = false;
    tunnel.updatedAt = new Date().toISOString();
    this.store.upsertTunnel(tunnel);
    await this._stopTunnelInternal(tunnel);
    const rt = this._getRuntime(id);
    rt.status = 'stopped';
    rt.activeProtocols = [];
    rt.effectiveLease = null;
    rt.expiresAt = null;
    rt.publicUrl = '';
    rt.error = '';
    this.logger.info('tunnel', `已停止隧道「${tunnel.name}」`);
    if (tunnel.mode === 'provider' && tunnel.providerId === 'upnp') await this.syncRouterMappings({ quiet: true }).catch(() => {});
    this._emitChange('tunnels');
    return this.getEnrichedTunnel(id);
  }

  async restoreEnabledTunnels(filter = () => true) {
    const autoGroupIds = new Set(this.store.getGroups().filter((g) => g.autoStart).map((g) => g.id));
    const list = this.store.getTunnels().filter(t => filter(t) && (t.enabled || autoGroupIds.has(t.groupId)));
    for (const t of list) {
      if (t.mode === 'provider' && t.providerId === 'upnp' && !this.getActiveGateway()) {
        this._getRuntime(t.id).status = 'pending';
        continue;
      }
      await this.startTunnel(t.id);
    }
  }

  async cleanupOnExit() {
    for (const stop of this.relays.values()) stop();
    this.relays.clear();
    await this.runner.stopAll();
    if (!this.store.getSettings().cleanupOnExit) return;
    const gw = this.getActiveGateway();
    if (!gw) return;
    for (const t of this.store.getTunnels()) {
      if (t.mode === 'provider' && t.providerId === 'upnp') {
        const rt = this._getRuntime(t.id);
        if (rt.status === 'active' || rt.status === 'partial') await this._stopTunnelInternal(t, { quiet: true });
      }
    }
  }

  async probeTunnel(id) {
    const tunnel = this.store.getTunnel(id);
    if (!tunnel) throw new ValidationError('隧道不存在', 404);
    const rt = this._getRuntime(id);
    if (!tunnel.internalPort || !tunnel.internalClient) {
      rt.localProbe = null;
      return null;
    }
    if (tunnel.protocol === 'UDP') {
      rt.localProbe = { open: null, host: tunnel.internalClient, port: tunnel.internalPort, reason: 'udp-unverified', checkedAt: new Date().toISOString() };
    } else {
      rt.localProbe = await probeTcpPort(tunnel.internalClient, tunnel.internalPort, 1200);
    }
    this._emitChange('probe');
    return rt.localProbe;
  }

  async probeAllTunnels() {
    await Promise.all(this.store.getTunnels().map((t) => this.probeTunnel(t.id).catch(() => null)));
    this._emitChange('probe');
    return this.getEnrichedTunnels();
  }

  async adoptRouterMapping(mapping) {
    return this.createTunnel({
      groupId: this.store.getGroups()[0]?.id || DEFAULT_GROUP_ID,
      name: String(mapping.description || `端口 ${mapping.externalPort}`).slice(0, 48),
      description: String(mapping.description || `Port-${mapping.externalPort}`).slice(0, 63),
      mode: 'provider',
      providerId: 'upnp',
      protocol: String(mapping.protocol).toUpperCase() === 'UDP' ? 'UDP' : 'TCP',
      externalPort: Number(mapping.externalPort),
      internalPort: Number(mapping.internalPort || mapping.externalPort),
      internalClient: String(mapping.internalClient || '').trim(),
      leaseDuration: Number(mapping.leaseDuration) || 0,
      startNow: true,
    });
  }

  async deleteRawRouterMapping({ externalPort, protocol }) {
    const gw = this.getActiveGateway();
    if (!gw) throw new ValidationError('当前未连接 UPnP 网关');
    await deletePortMapping(gw, { externalPort: Number(externalPort), protocol: String(protocol).toUpperCase() });
    await this.syncRouterMappings({ quiet: true });
    this._emitChange('sync');
  }

  suggestFreePort(protocol = 'TCP') {
    const protos = expandProtocols(String(protocol).toUpperCase());
    const used = new Set();
    for (const t of this.store.getTunnels()) {
      if (t.mode === 'provider' && t.providerId === 'upnp' && expandProtocols(t.protocol).some((p) => protos.includes(p))) used.add(t.externalPort);
    }
    for (const m of this.routerMappings) {
      if (protos.includes(m.protocol)) used.add(m.externalPort);
    }
    for (let i = 0; i < 120; i++) {
      const candidate = 20000 + Math.floor(Math.random() * 40000);
      if (!used.has(candidate)) return candidate;
    }
    return 35123;
  }

  async importConfig(payload, mode = 'merge') {
    if (!payload || typeof payload !== 'object') throw new ValidationError('导入配置格式无效');
    if (mode === 'replace') {
      for (const t of [...this.store.getTunnels()]) await this.deleteTunnel(t.id);
    }
    if (payload.settings && typeof payload.settings === 'object') this.store.updateSettings(payload.settings);

    const providerIdMap = new Map([['upnp', 'upnp']]);
    if (Array.isArray(payload.providers)) {
      for (const p of payload.providers) {
        if (!p || !p.type) continue;
        if (p.type === 'upnp') {
          this.updateProvider('upnp', { name: p.name, description: p.description });
          continue;
        }
        const existing = this.store.getProvider(p.id) || this.store.getProviders().find((x) => x.name === p.name && x.type === p.type);
        if (existing) {
          providerIdMap.set(p.id, existing.id);
          this.updateProvider(existing.id, { name: p.name, description: p.description, dashboardUrl: p.dashboardUrl, config: p.config });
        } else {
          const added = this.addProvider(p);
          providerIdMap.set(p.id, added.id);
        }
      }
    }

    let groupsImported = 0;
    const groupIdMap = new Map();
    if (Array.isArray(payload.groups)) {
      for (const g of payload.groups) {
        if (!g?.name) continue;
        const found = this.store.getGroups().find((x) => x.name === g.name);
        if (found) groupIdMap.set(g.id, found.id);
        else {
          const created = this.createGroup(g);
          groupIdMap.set(g.id, created.id);
          groupsImported++;
        }
      }
    }

    const incoming = Array.isArray(payload.tunnels) ? payload.tunnels : Array.isArray(payload.rules) ? payload.rules.map((r) => ({ ...r, mode: 'provider', providerId: 'upnp' })) : [];
    let imported = 0;
    const skipped = [];
    for (const raw of incoming) {
      try {
        await this.createTunnel({
          ...raw,
          groupId: groupIdMap.get(raw.groupId) || this.store.getGroups()[0]?.id || DEFAULT_GROUP_ID,
          providerId: raw.mode === 'provider' ? providerIdMap.get(raw.providerId) || raw.providerId : null,
          startNow: false,
        });
        imported++;
      } catch (err) {
        skipped.push({ name: raw?.name || '未命名', reason: err.message });
      }
    }
    this.logger.success('system', `配置导入完成：新增隧道组 ${groupsImported} 个、隧道 ${imported} 条`);
    this._emitChange('import');
    return { groupsImported, imported, skipped };
  }

  getEnrichedTunnel(id) {
    const tunnel = this.store.getTunnel(id);
    if (!tunnel) return null;
    const rt = this._getRuntime(tunnel.id);
    const gw = this.getActiveGateway();
    const provider = tunnel.mode === 'provider' ? this.store.getProvider(tunnel.providerId) : null;
    const usesProcess = tunnel.mode === 'config' || Boolean(getProviderTypeMeta(provider?.type)?.binaryEngine);
    const procInfo = usesProcess ? this.runner.getInfo(tunnel.id) : null;
    const group = this.store.getGroup(tunnel.groupId);
    const isUpnp = tunnel.mode === 'provider' && tunnel.providerId === 'upnp';
    const isRelay = provider?.type === 'relay';
    const mapped = isUpnp && rt.activeProtocols.length > 0;
    const publicUrl = isUpnp
      ? (mapped && gw?.wanStatus?.routable ? `${gw.externalIp}:${tunnel.externalPort}` : '')
      : procInfo?.publicUrl || rt.publicUrl || '';

    return {
      ...tunnel,
      providerName: provider?.name || (tunnel.mode === 'config' ? tunnel.configEngine : '未知'),
      providerType: provider?.type || (tunnel.mode === 'config' ? 'config' : ''),
      groupName: group?.name || '默认隧道组',
      groupColor: group?.color || '#0061A4',
      runtime: {
        ...rt,
        externalIp: isUpnp ? gw?.externalIp || '' : '',
        publicUrl,
        warning: mapped && !publicUrl ? '仅确认本级路由器映射，未获取到公网 IPv4。可添加公网中转。' : '',
        pid: procInfo?.pid || null,
        processLogs: procInfo?.recentLogs || [],
        firewall: !isRelay && tunnel.internalPort > 0 ? buildFirewallCommands({ name: tunnel.name, protocol: ['TCP', 'UDP', 'BOTH'].includes(tunnel.protocol) ? tunnel.protocol : 'TCP', internalPort: tunnel.internalPort }) : null,
      },
    };
  }

  getEnrichedTunnels() {
    return this.store.getTunnels().map((t) => this.getEnrichedTunnel(t.id)).sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  }

  getStateSnapshot() {
    const settings = this.store.getSettings();
    const interfaces = listLocalInterfaces();
    const preferred = pickPreferredInterface(settings.preferredInterface);
    const tunnels = this.getEnrichedTunnels();
    const groups = this.store.getGroups().map((g) => {
      const members = tunnels.filter((t) => t.groupId === g.id);
      return {
        ...g,
        tunnelCount: members.length,
        activeCount: members.filter((t) => t.runtime.status === 'active').length,
        errorCount: members.filter((t) => ['error', 'conflict'].includes(t.runtime.status)).length,
      };
    });
    const activeGateway = this.getActiveGateway();
    const rawProviders = this.store.getProviders();
    const binaries = detectAllBinaries(rawProviders);

    const providers = maskProviderSecrets(rawProviders).map((p) => {
      const memberCount = tunnels.filter((t) => t.mode === 'provider' && t.providerId === p.id).length;
      const activeCount = tunnels.filter((t) => t.mode === 'provider' && t.providerId === p.id && t.runtime.status === 'active').length;
      const bin = binaries.byProvider[p.id] || null;
      return { ...p, tunnelCount: memberCount, activeCount, binary: bin };
    });

    return {
      app: { name: 'Cievel Remote Gateway', version: '2.3.0', platform: process.platform, arch: process.arch, nodeVersion: process.version },
      scanning: this.scanning,
      syncing: this.syncing,
      lastSyncAt: this.lastSyncAt,
      discoveryErrors: this.lastDiscoveryErrors,
      interfaces,
      preferredInterface: preferred,
      gateways: this.gateways,
      activeGateway,
      routerMappings: this.routerMappings,
      providerTypes: ADDABLE_PROVIDER_TYPES,
      providers,
      configEngines: CONFIG_ENGINES,
      binaries,
      groups,
      tunnels,
      settings,
      summary: {
        totalGroups: groups.length,
        totalProviders: providers.length,
        totalTunnels: tunnels.length,
        activeTunnels: tunnels.filter((t) => t.runtime.status === 'active').length,
        errorTunnels: tunnels.filter((t) => ['error', 'conflict'].includes(t.runtime.status)).length,
        pendingTunnels: tunnels.filter((t) => t.runtime.status === 'pending').length,
        localReady: tunnels.filter((t) => t.runtime.localProbe?.open === true).length,
        configTunnels: tunnels.filter((t) => t.mode === 'config').length,
      },
    };
  }
}
