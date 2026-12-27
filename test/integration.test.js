import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { parseXml, getDescendantText, escapeXml } from '../lib/xml.js';
import { classifyWanIp, isValidIpv4 } from '../lib/netinfo.js';
import { detectBinary } from '../lib/bin-detect.js';
import { startMockIgd } from './mock-igd.js';
import { startServer } from '../server.js';

async function apiJson(baseUrl, method, route, body) {
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  return { status: res.status, data };
}

test('xml parser handles namespaces, entities, and CDATA', () => {
  const raw = `<?xml version="1.0"?>
  <s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/">
    <s:Body>
      <u:AddPortMapping xmlns:u="urn:test">
        <NewPortMappingDescription>MC &amp; &lt;Home&gt; <![CDATA[Server "1"]]></NewPortMappingDescription>
      </u:AddPortMapping>
    </s:Body>
  </s:Envelope>`;
  const doc = parseXml(raw);
  assert.equal(getDescendantText(doc, 'NewPortMappingDescription'), 'MC & <Home> Server "1"');
  assert.equal(escapeXml(`<a&"b">`), '&lt;a&amp;&quot;b&quot;&gt;');
});

test('WAN IP classification accurately identifies public, CGNAT, and double-NAT', () => {
  assert.equal(isValidIpv4('192.168.1.10'), true);
  assert.equal(isValidIpv4('999.1.1.1'), false);
  assert.equal(classifyWanIp('203.0.113.5').type, 'public');
  assert.equal(classifyWanIp('100.64.20.1').type, 'cgnat');
  assert.equal(classifyWanIp('192.168.0.50').type, 'private');
  assert.equal(classifyWanIp('0.0.0.0').type, 'none');
});

test('detectBinary resolves executable inside a specified directory', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cievel-bin-'));
  try {
    const exeName = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
    const fakeExe = path.join(tmpDir, exeName);
    fs.writeFileSync(fakeExe, 'fake');
    if (process.platform !== 'win32') fs.chmodSync(fakeExe, 0o755);
    const res = detectBinary('cloudflared', tmpDir);
    assert.equal(res.found, true);
    assert.equal(res.path, fakeExe);
    assert.equal(res.source, 'configured-dir');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('legacy v1 rules.json migrates into default group and only UPnP provider exists by default', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cievel-migrate-'));
  fs.writeFileSync(
    path.join(tmpDir, 'rules.json'),
    JSON.stringify([{ id: 'r1', name: 'Web Test', protocol: 'TCP', externalPort: 28080, internalPort: 8080, internalClient: '192.168.1.10', enabled: false }])
  );
  const app = await startServer({ port: 0, dataDir: tmpDir, skipInitialScan: true });
  try {
    const res = await apiJson(app.url, 'GET', '/api/state');
    assert.equal(res.status, 200);
    assert.equal(res.data.app.name, 'Cievel Remote Gateway');
    assert.equal(res.data.providers.length, 1);
    assert.equal(res.data.providers[0].id, 'upnp');
    assert.equal(res.data.providers[0].editable, true);
    assert.equal(res.data.providers[0].deletable, false);
    assert.equal(res.data.tunnels.length, 1);
  } finally {
    await app.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('multi-instance providers, UPnP strategy edit, groups, mock router, and config-file mode', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cievel-e2e-'));
  const localService = net.createServer();
  await new Promise((resolve) => localService.listen(0, '127.0.0.1', resolve));
  const localPort = localService.address().port;

  const mock = await startMockIgd({
    externalIp: '203.0.113.42',
    initialMappings: [{ externalPort: 9999, internalPort: 9999, internalClient: '192.168.1.99', protocol: 'TCP', description: 'Other', leaseDuration: 3600 }],
  });

  const app = await startServer({ port: 0, dataDir: tmpDir, skipInitialScan: true });

  try {
    // 1. Cannot add duplicate UPnP provider or delete built-in UPnP
    assert.equal((await apiJson(app.url, 'POST', '/api/providers', { type: 'upnp', name: 'UPnP2' })).status, 400);
    assert.equal((await apiJson(app.url, 'DELETE', '/api/providers/upnp')).status, 403);

    // 2. Edit UPnP strategy settings inside UPnP provider
    const upnpEdit = await apiJson(app.url, 'PUT', '/api/providers/upnp', {
      name: '家庭 UPnP',
      description: '主路由',
      upnpSettings: { defaultLeaseDuration: 3600, asciiSafeDescription: true },
    });
    assert.equal(upnpEdit.status, 200);
    assert.equal(upnpEdit.data.state.settings.defaultLeaseDuration, 3600);
    assert.equal(upnpEdit.data.state.settings.asciiSafeDescription, true);

    // 3. Add multiple SakuraFRP & Cloudflare Tunnel cards
    const s1 = await apiJson(app.url, 'POST', '/api/providers', {
      type: 'sakurafrp',
      name: 'Sakura 主账号',
      description: '主力节点',
      config: { token: 'secret-tok-1' },
    });
    const s2 = await apiJson(app.url, 'POST', '/api/providers', {
      type: 'sakurafrp',
      name: 'Sakura 备用账号',
      description: '备用',
    });
    const c1 = await apiJson(app.url, 'POST', '/api/providers', {
      type: 'cloudflare',
      name: 'CF ZeroTrust',
      description: '域名隧道',
    });
    assert.equal(s1.status, 201);
    assert.equal(s2.status, 201);
    assert.equal(c1.status, 201);
    assert.equal(c1.data.state.providers.length, 4);
    assert.equal(s1.data.state.providers.find((p) => p.id === s1.data.provider.id).config.hasToken, true);
    assert.equal(s1.data.state.providers.find((p) => p.id === s1.data.provider.id).config.token, undefined);

    // Delete unused provider succeeds
    assert.equal((await apiJson(app.url, 'DELETE', `/api/providers/${s2.data.provider.id}`)).status, 200);

    // 4. Connect UPnP mock router & create group + BOTH tunnel
    await apiJson(app.url, 'POST', '/api/gateways/manual', { url: mock.descriptionUrl });
    const grp = await apiJson(app.url, 'POST', '/api/groups', { name: '常用服务', color: '#6750A4', autoStart: true });
    const groupId = grp.data.group.id;

    const tun = await apiJson(app.url, 'POST', '/api/tunnels', {
      groupId,
      name: '测试服务',
      mode: 'provider',
      providerId: 'upnp',
      protocol: 'BOTH',
      externalPort: localPort,
      internalPort: localPort,
      internalClient: '127.0.0.1',
      startNow: true,
    });
    assert.equal(tun.status, 201);
    assert.equal(tun.data.tunnel.runtime.status, 'active');
    assert.equal(mock.mappings.has(`TCP:${localPort}`), true);

    // Start / Stop group
    await apiJson(app.url, 'POST', `/api/groups/${groupId}/stop`);
    assert.equal(mock.mappings.has(`TCP:${localPort}`), false);
    await apiJson(app.url, 'POST', `/api/groups/${groupId}/start`);
    assert.equal(mock.mappings.has(`TCP:${localPort}`), true);

    // 5. Config-file mode stores configMeta + live content & launches subprocess
    const helper = path.join(tmpDir, 'mock-bin.mjs');
    fs.writeFileSync(helper, `console.log("ok https://demo-v21.trycloudflare.com"); setInterval(() => {}, 10000);`);
    const cfgTun = await apiJson(app.url, 'POST', '/api/tunnels', {
      groupId,
      name: 'FRP 配置隧道',
      mode: 'config',
      configEngine: 'custom',
      customBinaryPath: process.execPath,
      customArgs: `"${helper}" {config}`,
      configMeta: { serverAddr: 'frp.test', serverPort: '7000' },
      configContent: 'serverAddr = "frp.test"\n',
      startNow: true,
    });
    assert.equal(cfgTun.status, 201);
    await new Promise((r) => setTimeout(r, 250));
    const logs = await apiJson(app.url, 'GET', `/api/tunnels/${cfgTun.data.tunnel.id}/logs`);
    assert.equal(logs.data.publicUrl, 'https://demo-v21.trycloudflare.com');
    await apiJson(app.url, 'POST', `/api/tunnels/${cfgTun.data.tunnel.id}/stop`);

    // 6. Export strips / includes secrets
    const stripped = await apiJson(app.url, 'GET', '/api/export?includeSecrets=0');
    assert.equal(stripped.data.providers.find((p) => p.id === s1.data.provider.id).config.token, '');
    const full = await apiJson(app.url, 'GET', '/api/export?includeSecrets=1');
    assert.equal(full.data.providers.find((p) => p.id === s1.data.provider.id).config.token, 'secret-tok-1');
  } finally {
    await app.shutdown();
    await mock.close();
    await new Promise((resolve) => localService.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('smart lease negotiation handles error 725 OnlyPermanentLeasesSupported', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cievel-lease-'));
  const mock = await startMockIgd({ leaseMode: 'permanent-only', externalIp: '198.51.100.7' });
  const app = await startServer({ port: 0, dataDir: tmpDir, skipInitialScan: true });
  try {
    await apiJson(app.url, 'POST', '/api/gateways/manual', { url: mock.descriptionUrl });
    const created = await apiJson(app.url, 'POST', '/api/tunnels', {
      name: '永久租期协商',
      mode: 'provider',
      providerId: 'upnp',
      protocol: 'TCP',
      externalPort: 31234,
      internalPort: 31234,
      internalClient: '127.0.0.1',
      leaseDuration: 3600,
      startNow: true,
    });
    assert.equal(created.status, 201);
    assert.equal(created.data.tunnel.runtime.effectiveLease, 0);
  } finally {
    await app.shutdown();
    await mock.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
