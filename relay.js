import http2 from 'node:http2';
import net from 'node:net';
import dgram from 'node:dgram';
import { timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TCP, UDP, MAX_PEERS, UDP_IDLE, RELAY_VERSION, bridge, monitorSession, readFrames, sendFrame } from './lib/relay-protocol.js';

function respond(stream, status) {
  if (stream.destroyed || stream.closed) return;
  stream.respond({ ':status': status, 'cievel-relay': RELAY_VERSION });
  stream.end();
}

function handleSession(session, { token, ports, host }) {
  const tcp = new Map();
  const peers = new Map();
  const byAddress = new Map();
  let sequence = 0;
  let control, listener, udp, sweep;
  let closed = false;

  function close() {
    if (closed) return;
    closed = true;
    clearInterval(sweep);
    listener?.close();
    udp?.close();
    for (const socket of tcp.values()) socket.destroy();
    session.destroy();
  }

  async function bind(port, protocol) {
    if (protocol !== 'UDP') {
      listener = net.createServer({ pauseOnConnect: true, allowHalfOpen: true }, socket => {
        const id = ++sequence >>> 0;
        if (closed || !control.headersSent || tcp.size >= MAX_PEERS || !sendFrame(control, TCP, id)) return socket.destroy();
        tcp.set(id, socket);
        socket.on('error', () => socket.destroy());
        socket.once('close', () => tcp.delete(id));
        socket.setTimeout(12_000, () => socket.destroy());
      });
      listener.listen(port, host);
      await once(listener, 'listening');
      listener.on('error', close);
    }
    if (!closed && protocol !== 'TCP') {
      udp = dgram.createSocket('udp4');
      udp.bind(port, host);
      await once(udp, 'listening');
      if (closed) return;
      udp.on('error', close);
      udp.on('message', (data, remote) => {
        const key = remote.address + ':' + remote.port;
        let peer = byAddress.get(key);
        if (!peer) {
          if (peers.size >= MAX_PEERS) return;
          peer = { id: ++sequence >>> 0, key, remote };
          peers.set(peer.id, peer);
          byAddress.set(key, peer);
        }
        peer.last = Date.now();
        sendFrame(control, UDP, peer.id, data);
      });
      sweep = setInterval(() => {
        for (const [id, peer] of peers) {
          if (Date.now() - peer.last < UDP_IDLE) continue;
          peers.delete(id);
          byAddress.delete(peer.key);
        }
      }, 15_000);
    }
  }

  session.on('error', close);
  session.once('close', close);
  session.setTimeout(12_000, close);
  session.on('stream', async (stream, headers) => {
    stream.on('error', () => stream.destroy());
    const route = headers[':path'] || '';
    if (headers[':method'] !== 'POST') return respond(stream, 405);
    if (control) {
      const match = /^\/tcp\/(\d+)$/.exec(route);
      const socket = match && tcp.get(Number(match[1]));
      if (!socket || socket.destroyed || socket.claimed) return respond(stream, 404);
      socket.claimed = true;
      socket.setTimeout(0);
      stream.respond({ ':status': 200 });
      bridge(socket, stream);
      return;
    }
    const auth = Buffer.from(headers.authorization || '');
    if (auth.length !== token.length || !timingSafeEqual(auth, token)) return respond(stream, 401);
    if (route === '/check') return respond(stream, 200);
    const match = /^\/bind\/(TCP|UDP|BOTH)\/(\d+)$/.exec(route);
    if (!match || !ports.has(Number(match[2]))) return respond(stream, 403);
    control = stream;
    stream.once('close', close);
    stream.once('end', close);
    try {
      await bind(Number(match[2]), match[1]);
    } catch (err) {
      if (closed) return;
      // Release a partial TCP+UDP allocation before reporting failure.
      listener?.close();
      listener = null;
      udp?.close();
      udp = null;
      respond(stream, err.code === 'EADDRINUSE' ? 409 : 503);
      return;
    }
    if (closed || stream.destroyed) return;
    session.removeListener('timeout', close);
    monitorSession(session);
    stream.respond({ ':status': 200, 'cievel-relay': RELAY_VERSION });
    readFrames(stream, (type, id, data) => {
      // A client can only respond to an existing peer on its own listener.
      if (type !== UDP || !udp) return close();
      const peer = peers.get(id);
      if (peer) udp.send(data, peer.remote.port, peer.remote.address, () => {});
    });
  });
}

export function createRelayServer({ key, cert, token, ports, host = '0.0.0.0' }) {
  if (!/^[a-zA-Z0-9_-]{32,128}$/.test(token || '')) throw new Error('请设置 32 ~ 128 位随机 CIEVEL_RELAY_TOKEN（字母、数字、_ 或 -）');
  if (!ports?.length || !ports.every(n => Number.isInteger(n) && n >= 1 && n <= 65535)) {
    throw new Error('请用 CIEVEL_RELAY_PORTS 指定允许开放的端口，例如 25565,19132');
  }
  if (!net.isIPv4(host)) throw new Error('公网监听地址必须是 IPv4 地址');
  const options = { token: Buffer.from('Bearer ' + token), ports: new Set(ports), host };
  const server = http2.createSecureServer({ key, cert, minVersion: 'TLSv1.2', settings: { maxConcurrentStreams: MAX_PEERS + 1 } });
  server.on('session', session => handleSession(session, options));
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const env = process.env;
  const port = Number(env.CIEVEL_RELAY_PORT || 8443);
  const ports = (env.CIEVEL_RELAY_PORTS || '').split(',').map(Number);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || ports.includes(port)) {
    throw new Error('请设置有效的控制端口，且不能与服务端口重复');
  }
  if (!env.CIEVEL_RELAY_KEY || !env.CIEVEL_RELAY_CERT) {
    throw new Error('请设置 CIEVEL_RELAY_KEY 和 CIEVEL_RELAY_CERT 的文件路径');
  }
  const server = createRelayServer({
    key: fs.readFileSync(env.CIEVEL_RELAY_KEY),
    cert: fs.readFileSync(env.CIEVEL_RELAY_CERT),
    token: env.CIEVEL_RELAY_TOKEN,
    ports,
  });
  server.listen(port, '0.0.0.0', () => console.log(`Cievel Relay 正在监听 TLS 端口 ${port}`));
}
