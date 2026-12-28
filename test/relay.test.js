import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { randomBytes } from 'node:crypto';
import dgram from 'node:dgram';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { startServer } from '../server.js';
import { createRelayServer } from '../relay.js';
import { checkRelay, relayConfig } from '../lib/relay-client.js';
import { PassThrough } from 'node:stream';
import { TCP, UDP, sendFrame, readFrames } from '../lib/relay-protocol.js';
import { startMockIgd } from './mock-igd.js';

const host = '127.0.0.1';

test('relay rejects invalid endpoints, blank allowlists and weak tokens', () => {
  assert.throws(() => relayConfig({ host: '999.1.1.1' }));
  assert.throws(() => relayConfig({ host: 'https://relay.example.com' }));
  assert.throws(() => relayConfig({ host, port: 65536 }));
  assert.throws(() => relayConfig({ host, ca: '-----BEGIN PRIVATE KEY-----' }));
  assert.throws(() => createRelayServer({ token: 'short', ports: [25565] }), /TOKEN/);
  assert.throws(() => createRelayServer({ token: 'x'.repeat(32), ports: [] }), /PORTS/);
});

test('relay handles split headers, combined frames, and rejects invalid datagram lengths', async () => {
  const source = new PassThrough();
  sendFrame(source, TCP, 42);
  sendFrame(source, UDP, 43, Buffer.from('hello'));
  const frames = source.read();
  const wire = new PassThrough();
  const received = [];
  readFrames(wire, (type, id, data) => received.push([type, id, data.toString()]));
  wire.write(frames.subarray(0, 3));
  await sleep(0);
  assert.deepEqual(received, []);
  wire.write(frames.subarray(3));
  await sleep(0);
  assert.deepEqual(received, [[TCP, 42, ''], [UDP, 43, 'hello']]);
  const closed = once(wire, 'close');
  wire.write(Buffer.from([UDP, 0, 0, 0, 1, 255, 255]));
  await closed;
});

async function until(predicate) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await sleep(25);
  }
  assert.fail('Timed out waiting for ' + predicate);
}

function certificates(dir) {
  const gitSsl = 'C:/Program Files/Git/usr/bin/openssl.exe';
  const openssl = fs.existsSync(gitSsl) ? gitSsl : 'openssl';
  execFileSync(openssl, [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-keyout', 'key.pem', '-out', 'cert.pem',
  ], { cwd: dir, windowsHide: true, stdio: 'pipe' });
  return { key: fs.readFileSync(path.join(dir, 'key.pem')), cert: fs.readFileSync(path.join(dir, 'cert.pem'), 'utf8') };
}

async function tcpEcho(port, data) {
  const client = net.connect(port, host);
  client.setTimeout(4000, () => client.destroy(new Error('TCP echo timeout')));
  const chunks = [];
  client.on('data', chunk => chunks.push(chunk));
  client.end(data);
  await once(client, 'end');
  assert.deepEqual(Buffer.concat(chunks), data);
}

async function udpEcho(port, data) {
  const socket = dgram.createSocket('udp4');
  try {
    const response = once(socket, 'message', { signal: AbortSignal.timeout(4000) });
    socket.send(data, port, host);
    const [received, sender] = await response.catch(err => { throw new Error(`UDP echo timeout (${data.length} bytes)`, { cause: err }); });
    assert.equal(sender.port, port);
    assert.deepEqual(received, data);
  } finally {
    socket.close();
  }
}

test('public relay binds TCP+UDP, forwards ordinary clients, reconnects and releases both ports', { timeout: 25000 }, async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cievel-relay-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const tls = certificates(dataDir);
  const tcp = net.createServer(socket => socket.pipe(socket)).listen(0, host);
  await once(tcp, 'listening');
  t.after(() => tcp.close());
  const internalPort = tcp.address().port;
  const udp = dgram.createSocket('udp4');
  udp.on('message', (data, peer) => udp.send(data, peer.port, peer.address));
  udp.bind(internalPort, host);
  await once(udp, 'listening');
  t.after(() => udp.close());

  const reservation = net.createServer().listen(0, host);
  await once(reservation, 'listening');
  const externalPort = reservation.address().port;
  reservation.close();
  const token = randomBytes(32).toString('hex');
  const server = createRelayServer({ ...tls, token, host, ports: [externalPort] });
  let session;
  server.on('session', current => { session = current; });
  server.listen(0, host);
  await once(server, 'listening');
  t.after(() => server.close());
  const config = { host, port: server.address().port, token, ca: tls.cert };
  assert.equal((await checkRelay(config)).ok, true);
  assert.equal((await checkRelay({ ...config, token: 'x'.repeat(32) })).ok, false);
  assert.equal((await checkRelay({ ...config, ca: '' })).ok, false);

  const app = await startServer({ dataDir, port: 0, skipInitialScan: true });
  t.after(() => app.shutdown());
  const manager = app.manager;
  const provider = manager.addProvider({ type: 'relay', name: 'Test', config });
  assert.equal(provider.config.token, undefined);
  assert.equal(provider.config.hasToken, true);
  assert.throws(() => manager.updateProvider(provider.id, { config: { host: 'other.test' } }));
  const base = { providerId: provider.id, name: 'Echo', internalPort, protocol: 'BOTH' };
  await assert.rejects(manager.createTunnel({ ...base, externalPort, internalPort: app.port }), /管理接口/);
  const denied = await manager.createTunnel({ ...base, externalPort: internalPort });
  await until(() => manager.getEnrichedTunnel(denied.id).runtime.status === 'error');
  assert.equal(manager.getEnrichedTunnel(denied.id).runtime.publicUrl, '');
  await manager.deleteTunnel(denied.id);
  const busy = dgram.createSocket('udp4');
  t.after(() => { try { busy.close(); } catch {} });
  busy.bind(externalPort, host);
  await once(busy, 'listening');
  const conflict = await manager.createTunnel({ ...base, externalPort });
  await until(() => manager.getEnrichedTunnel(conflict.id).runtime.error.includes('已被占用'));
  assert.equal(manager.getEnrichedTunnel(conflict.id).runtime.publicUrl, '');
  const rollback = net.createServer().listen(externalPort, host);
  await once(rollback, 'listening');
  rollback.close();
  busy.close();
  await manager.deleteTunnel(conflict.id);
  const tunnel = await manager.createTunnel({ ...base, externalPort });
  await assert.rejects(manager.createTunnel({ ...base, externalPort, protocol: 'UDP' }), /已被/);
  const runtime = () => manager.getEnrichedTunnel(tunnel.id).runtime;
  await until(() => runtime().status === 'active');
  assert.equal(runtime().publicUrl, host + ':' + externalPort);
  assert.equal(JSON.stringify(manager.getStateSnapshot()).includes(token), false);
  assert.equal(JSON.stringify(app.store.exportPayload()).includes(token), false);
  assert.ok(JSON.stringify(app.store.exportPayload({ includeSecrets: true })).includes(token));
  await Promise.all([
    tcpEcho(externalPort, randomBytes(150000)),
    tcpEcho(externalPort, Buffer.from('hello')),
    udpEcho(externalPort, randomBytes(48000)),
    udpEcho(externalPort, randomBytes(111)),
  ]);
  session.destroy();
  await until(() => runtime().status === 'pending');
  assert.equal(runtime().publicUrl, '');
  await until(() => runtime().status === 'active');
  await udpEcho(externalPort, Buffer.from('reconnected'));
  await udpEcho(externalPort, Buffer.alloc(0));
  await manager.stopGroup(tunnel.groupId);
  assert.equal(runtime().status, 'stopped');
  await until(() => session.destroyed);
  const freeTcp = net.createServer().listen(externalPort, host);
  await once(freeTcp, 'listening');
  freeTcp.close();
  const freeUdp = dgram.createSocket('udp4');
  freeUdp.bind(externalPort, host);
  await once(freeUdp, 'listening');
  freeUdp.close();
  await manager.deleteTunnel(tunnel.id);
  const tcpOnly = await manager.createTunnel({ ...base, protocol: 'TCP', externalPort });
  const udpOnly = await manager.createTunnel({ ...base, protocol: 'UDP', externalPort });
  await until(() => manager.getEnrichedTunnels().every(t => t.runtime.status === 'active'));
  await manager.stopTunnel(tcpOnly.id);
  await udpEcho(externalPort, Buffer.from('udp only'));
  await manager.startGroup(udpOnly.groupId);
  await until(() => manager.getEnrichedTunnel(tcpOnly.id).runtime.status === 'active');
  await manager.stopTunnel(udpOnly.id);
  await tcpEcho(externalPort, Buffer.from('tcp only'));
  await app.shutdown();
  const restarted = await startServer({ dataDir, port: 0, skipInitialScan: true });
  t.after(() => restarted.shutdown());
  const restored = () => restarted.manager.getEnrichedTunnel(tcpOnly.id);
  let statusBeforeScan;
  restarted.manager.scanGateways = async () => {
    statusBeforeScan = restored().runtime.status;
    throw new Error('IGD offline');
  };
  await restarted.manager.init();
  assert.equal(statusBeforeScan, 'pending');
  await until(() => restored().runtime.status === 'active');
  assert.equal(restarted.manager.getEnrichedTunnel(udpOnly.id).runtime.status, 'stopped');
  await tcpEcho(externalPort, Buffer.from('after restart'));
  await restarted.manager.stopGroup(tunnel.groupId);
});

test('UPnP mapping behind CGNAT is not advertised as a public address', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cievel-cgnat-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const mock = await startMockIgd({ externalIp: '100.90.10.4' });
  t.after(() => mock.close());
  const app = await startServer({ dataDir, port: 0, skipInitialScan: true });
  t.after(() => app.shutdown());
  await app.manager.addManualGateway(mock.descriptionUrl);
  const { runtime } = await app.manager.createTunnel({ name: 'Mapped', protocol: 'UDP', externalPort: 30000, internalClient: host });
  assert.equal(runtime.status, 'active');
  assert.equal(runtime.publicUrl, '');
  assert.match(runtime.warning, /本级/);
});
