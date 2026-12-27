import { ValidationError } from './manager.js';

function isAllowedLocalHost(hostHeader) {
  if (!hostHeader) return true;
  const host = hostHeader.split(':')[0].toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
}

function isAllowedOrigin(originHeader) {
  if (!originHeader || originHeader === 'null') return true;
  try {
    const u = new URL(originHeader);
    return (
      u.protocol === 'file:' ||
      u.hostname === '127.0.0.1' ||
      u.hostname === 'localhost' ||
      u.hostname === '::1'
    );
  } catch {
    return false;
  }
}

function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new ValidationError('请求体过大'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new ValidationError('无效的 JSON 请求体'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(payload));
}

export function createApiHandler({ manager, store, logger, onSettingsChanged, onShutdown }) {
  const sseClients = new Set();

  const broadcast = (event, data) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(frame);
      } catch {
        sseClients.delete(res);
      }
    }
  };

  let stateTimer = null;
  const scheduleStateBroadcast = (meta) => {
    if (stateTimer) return;
    stateTimer = setTimeout(() => {
      stateTimer = null;
      broadcast('state', { ...meta, state: manager.getStateSnapshot() });
    }, 60);
    stateTimer.unref?.();
  };

  manager.on('change', scheduleStateBroadcast);
  manager.on('tunnel-log', (payload) => broadcast('tunnel-log', payload));
  logger.on('log', (entry) => broadcast('log', entry));
  logger.on('clear', () => broadcast('log-clear', {}));

  const heartbeat = setInterval(() => {
    for (const res of sseClients) {
      try {
        res.write(': ping\n\n');
      } catch {
        sseClients.delete(res);
      }
    }
  }, 20_000);
  heartbeat.unref?.();

  return async function handleApi(req, res, url) {
    if (!isAllowedLocalHost(req.headers.host)) {
      sendJson(res, 403, { error: '禁止非法 Host 访问' });
      return;
    }

    const method = req.method || 'GET';
    const pathname = url.pathname;

    if (method !== 'GET' && method !== 'HEAD' && !isAllowedOrigin(req.headers.origin)) {
      sendJson(res, 403, { error: '禁止跨站请求' });
      return;
    }

    try {
      // SSE
      if (method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        res.write(`event: state\ndata: ${JSON.stringify({ type: 'init', state: manager.getStateSnapshot() })}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      if (method === 'GET' && pathname === '/api/state') {
        sendJson(res, 200, manager.getStateSnapshot());
        return;
      }

      // Providers (multi-instance)
      if (method === 'POST' && pathname === '/api/providers') {
        const body = await readJsonBody(req);
        const provider = manager.addProvider(body);
        sendJson(res, 201, { provider, state: manager.getStateSnapshot() });
        return;
      }

      if (method === 'POST' && pathname === '/api/binaries/detect') {
        const body = await readJsonBody(req);
        const result = await manager.detectBinaryWithVersion(body.engine, body.customPath || '');
        sendJson(res, 200, result);
        return;
      }

      const providerMatch = pathname.match(/^\/api\/providers\/([^/]+)(?:\/(test))?$/);
      if (providerMatch) {
        const providerId = decodeURIComponent(providerMatch[1]);
        const sub = providerMatch[2];
        if (method === 'PUT' && !sub) {
          const body = await readJsonBody(req);
          const provider = manager.updateProvider(providerId, body);
          sendJson(res, 200, { provider, state: manager.getStateSnapshot() });
          return;
        }
        if (method === 'DELETE' && !sub) {
          const result = manager.deleteProvider(providerId);
          sendJson(res, 200, { ...result, state: manager.getStateSnapshot() });
          return;
        }
        if (method === 'POST' && sub === 'test') {
          const result = await manager.testProvider(providerId);
          sendJson(res, 200, { result, state: manager.getStateSnapshot() });
          return;
        }
      }

      // UPnP Gateways (nested under UPnP provider)
      if (method === 'POST' && pathname === '/api/gateways/scan') {
        const result = await manager.scanGateways();
        sendJson(res, 200, { ...result, state: manager.getStateSnapshot() });
        return;
      }
      if (method === 'POST' && pathname === '/api/gateways/manual') {
        const body = await readJsonBody(req);
        const gateway = await manager.addManualGateway(body.url);
        sendJson(res, 200, { gateway, state: manager.getStateSnapshot() });
        return;
      }
      if (method === 'DELETE' && pathname === '/api/gateways/manual') {
        const body = await readJsonBody(req);
        manager.removeManualGateway(body.url);
        sendJson(res, 200, { state: manager.getStateSnapshot() });
        return;
      }
      if (method === 'POST' && pathname === '/api/gateways/select') {
        const body = await readJsonBody(req);
        const gateway = manager.setActiveGateway(body.gatewayId);
        await manager.syncRouterMappings({ quiet: true }).catch(() => {});
        sendJson(res, 200, { gateway, state: manager.getStateSnapshot() });
        return;
      }
      if (method === 'POST' && pathname === '/api/gateways/sync') {
        const mappings = await manager.syncRouterMappings();
        sendJson(res, 200, { mappings, state: manager.getStateSnapshot() });
        return;
      }
      if (method === 'POST' && pathname === '/api/gateways/mappings/adopt') {
        const body = await readJsonBody(req);
        const tunnel = await manager.adoptRouterMapping(body);
        sendJson(res, 201, { tunnel, state: manager.getStateSnapshot() });
        return;
      }
      if (method === 'DELETE' && pathname === '/api/gateways/mappings') {
        const body = await readJsonBody(req);
        await manager.deleteRawRouterMapping(body);
        sendJson(res, 200, { state: manager.getStateSnapshot() });
        return;
      }

      // Tunnel Groups
      if (method === 'POST' && pathname === '/api/groups') {
        const body = await readJsonBody(req);
        const group = manager.createGroup(body);
        sendJson(res, 201, { group, state: manager.getStateSnapshot() });
        return;
      }

      const groupMatch = pathname.match(/^\/api\/groups\/([^/]+)(?:\/(start|stop))?$/);
      if (groupMatch) {
        const id = decodeURIComponent(groupMatch[1]);
        const sub = groupMatch[2];
        if (method === 'PUT' && !sub) {
          const body = await readJsonBody(req);
          const group = manager.updateGroup(id, body);
          sendJson(res, 200, { group, state: manager.getStateSnapshot() });
          return;
        }
        if (method === 'DELETE' && !sub) {
          const deleteTunnels = url.searchParams.get('deleteTunnels') === 'true';
          const result = await manager.deleteGroup(id, { deleteTunnels });
          sendJson(res, 200, { ...result, state: manager.getStateSnapshot() });
          return;
        }
        if (method === 'POST' && sub === 'start') {
          const results = await manager.startGroup(id);
          sendJson(res, 200, { results, state: manager.getStateSnapshot() });
          return;
        }
        if (method === 'POST' && sub === 'stop') {
          const results = await manager.stopGroup(id);
          sendJson(res, 200, { results, state: manager.getStateSnapshot() });
          return;
        }
      }

      // Tunnels
      if (method === 'GET' && pathname === '/api/tunnels') {
        sendJson(res, 200, { tunnels: manager.getEnrichedTunnels() });
        return;
      }
      if (method === 'GET' && pathname === '/api/tunnels/suggest-port') {
        const proto = url.searchParams.get('protocol') || 'TCP';
        sendJson(res, 200, { port: manager.suggestFreePort(proto) });
        return;
      }
      if (method === 'POST' && pathname === '/api/tunnels') {
        const body = await readJsonBody(req);
        const tunnel = await manager.createTunnel(body);
        sendJson(res, 201, { tunnel, state: manager.getStateSnapshot() });
        return;
      }
      if (method === 'POST' && pathname === '/api/tunnels/batch') {
        const body = await readJsonBody(req);
        const results = await manager.batchAction(body.ids, body.action);
        sendJson(res, 200, { results, state: manager.getStateSnapshot() });
        return;
      }
      if (method === 'POST' && pathname === '/api/tunnels/probe-all') {
        const tunnels = await manager.probeAllTunnels();
        sendJson(res, 200, { tunnels, state: manager.getStateSnapshot() });
        return;
      }

      const tunnelMatch = pathname.match(/^\/api\/tunnels\/([^/]+)(?:\/(start|stop|probe|renew|logs))?$/);
      if (tunnelMatch) {
        const id = decodeURIComponent(tunnelMatch[1]);
        const sub = tunnelMatch[2];
        if (method === 'PUT' && !sub) {
          const body = await readJsonBody(req);
          const tunnel = await manager.updateTunnel(id, body);
          sendJson(res, 200, { tunnel, state: manager.getStateSnapshot() });
          return;
        }
        if (method === 'DELETE' && !sub) {
          const result = await manager.deleteTunnel(id);
          sendJson(res, 200, { ...result, state: manager.getStateSnapshot() });
          return;
        }
        if (method === 'POST' && (sub === 'start' || sub === 'renew')) {
          const tunnel = await manager.startTunnel(id, { isRenewal: sub === 'renew' });
          sendJson(res, 200, { tunnel, state: manager.getStateSnapshot() });
          return;
        }
        if (method === 'POST' && sub === 'stop') {
          const tunnel = await manager.stopTunnel(id);
          sendJson(res, 200, { tunnel, state: manager.getStateSnapshot() });
          return;
        }
        if (method === 'POST' && sub === 'probe') {
          const probe = await manager.probeTunnel(id);
          sendJson(res, 200, { probe, state: manager.getStateSnapshot() });
          return;
        }
        if (method === 'GET' && sub === 'logs') {
          const info = manager.runner.getInfo(id);
          sendJson(res, 200, { logs: info?.recentLogs || [], publicUrl: info?.publicUrl || '' });
          return;
        }
      }

      // Settings
      if (method === 'GET' && pathname === '/api/settings') {
        sendJson(res, 200, store.getSettings());
        return;
      }
      if (method === 'PUT' && pathname === '/api/settings') {
        const body = await readJsonBody(req);
        const allowedKeys = [
          'preferredInterface',
          'defaultLeaseDuration',
          'autoRenew',
          'renewLeadSeconds',
          'autoFallbackPermanent',
          'autoRestoreOnStart',
          'cleanupOnExit',
          'asciiSafeDescription',
          'launchAtStartup',
          'startMinimized',
          'closeToTray',
          'enableNotifications',
          'themeMode',
          'seedColor',
        ];
        const allowed = {};
        for (const k of allowedKeys) {
          if (body[k] !== undefined) allowed[k] = body[k];
        }
        if (allowed.defaultLeaseDuration !== undefined) {
          allowed.defaultLeaseDuration = Math.max(0, Math.min(604800, Number(allowed.defaultLeaseDuration) || 0));
        }
        if (allowed.renewLeadSeconds !== undefined) {
          allowed.renewLeadSeconds = Math.max(30, Math.min(86400, Number(allowed.renewLeadSeconds) || 300));
        }
        if (allowed.seedColor !== undefined && !/^#[0-9a-fA-F]{6}$/.test(String(allowed.seedColor))) {
          throw new ValidationError('主题色必须是 6 位十六进制颜色，例如 #0061A4');
        }
        if (allowed.themeMode !== undefined && !['light', 'dark', 'system'].includes(allowed.themeMode)) {
          throw new ValidationError('外观模式必须是 light、dark 或 system');
        }
        const next = store.updateSettings(allowed);
        onSettingsChanged?.(next);
        logger.info('settings', '已保存系统设置');
        manager._emitChange('settings');
        sendJson(res, 200, { settings: next, state: manager.getStateSnapshot() });
        return;
      }

      // Full Backup Export / Import
      if (method === 'GET' && pathname === '/api/export') {
        const includeSecrets = url.searchParams.get('includeSecrets') === '1' || url.searchParams.get('includeSecrets') === 'true';
        sendJson(res, 200, store.exportPayload({ includeSecrets }));
        return;
      }
      if (method === 'POST' && pathname === '/api/import') {
        const body = await readJsonBody(req);
        const result = await manager.importConfig(body.payload, body.mode || 'merge');
        sendJson(res, 200, { ...result, state: manager.getStateSnapshot() });
        return;
      }

      // Logs
      if (method === 'GET' && pathname === '/api/logs') {
        const level = url.searchParams.get('level') || 'all';
        const limit = Number(url.searchParams.get('limit')) || 200;
        sendJson(res, 200, { logs: logger.list({ level, limit }) });
        return;
      }
      if (method === 'DELETE' && pathname === '/api/logs') {
        logger.clear();
        sendJson(res, 200, { cleared: true });
        return;
      }

      // Shutdown
      if (method === 'POST' && pathname === '/api/system/shutdown') {
        sendJson(res, 200, { shuttingDown: true });
        setTimeout(() => onShutdown?.(), 150);
        return;
      }

      sendJson(res, 404, { error: `接口不存在: ${method} ${pathname}` });
    } catch (err) {
      const status = err.statusCode || (err instanceof ValidationError ? 400 : 500);
      if (status >= 500) {
        logger.error('api', `${method} ${pathname} 异常: ${err.message}`);
      }
      sendJson(res, status, { error: err.message || '服务器内部错误' });
    }
  };
}
