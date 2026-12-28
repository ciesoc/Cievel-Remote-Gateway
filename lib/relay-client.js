import http2 from 'node:http2';
import net from 'node:net';
import dgram from 'node:dgram';
import { TCP, UDP, MAX_PEERS, UDP_IDLE, RELAY_VERSION, bridge, monitorSession, readFrames, sendFrame } from './relay-protocol.js';

export function relayConfig(input, previous = {}) {
  const config = { ...previous, ...input };
  const host = String(config.host ?? '').trim();
  const port = Number(config.port ?? 8443);
  const token = String(config.token ?? '').trim();
  const ca = String(config.ca ?? '').trim();
  const hostname = host.length <= 253 && !/^[\d.]+$/.test(host) &&
    host.split('.').every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part));
  if (!net.isIPv4(host) && !hostname) {
    throw new Error('中转服务器请填写域名或 IPv4 地址，端口单独填写');
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('中转控制端口必须是 1 ~ 65535 的整数');
  if (token && !/^[a-zA-Z0-9_-]{32,128}$/.test(token)) throw new Error('中转密钥应为 32 ~ 128 位字母、数字、_ 或 -');
  if (ca && (!ca.startsWith('-----BEGIN CERTIFICATE-----') || ca.includes('PRIVATE KEY'))) throw new Error('请填写 PEM 格式的公开证书');
  if (previous.token && input?.token === undefined && (host !== previous.host || port !== previous.port || ca !== previous.ca)) {
    throw new Error('更改中转服务器或证书后请重新输入密钥');
  }
  return { host, port, token, ca };
}

const errors = {
  401: '中转密钥错误',
  403: '公网端口未列入服务器允许列表',
  409: '公网端口已被占用',
  503: '服务器无法绑定公网端口',
};

function connect(config, tunnel, update) {
  const { host, port, token, ca } = config;
  const session = http2.connect(`https://${host}:${port}`, {
    ca: ca || undefined, rejectUnauthorized: true, minVersion: 'TLSv1.2',
  });
  const sockets = new Set();
  const peers = new Map();
  let sweep;
  let reason = '中转连接已断开';
  let retry = true;
  const timeout = setTimeout(() => {
    reason = '中转连接超时';
    session.destroy();
  }, 12_000);

  session.on('error', err => { reason = err.message; });
  session.once('goaway', () => session.destroy());
  session.once('close', () => {
    clearTimeout(timeout);
    clearInterval(sweep);
    for (const socket of sockets) socket.destroy();
    for (const peer of peers.values()) peer.socket.close();
    peers.clear();
    update(false, reason, retry);
  });
  session.once('connect', () => {
    if (session.closed || session.destroyed) return;
    const route = tunnel ? `/bind/${tunnel.protocol}/${tunnel.externalPort}` : '/check';
    const control = session.request({ ':method': 'POST', ':path': route, authorization: 'Bearer ' + token });
    control.on('error', () => session.destroy());
    control.once('close', () => session.destroy());
    control.once('end', () => session.destroy());
    control.once('response', headers => {
      if (session.closed || session.destroyed) return;
      const status = headers[':status'];
      if (headers['cievel-relay'] !== RELAY_VERSION) {
        reason = '请确认控制端口和 Cievel 中转服务版本';
        retry = false;
        session.destroy();
        return;
      }
      if (status !== 200) {
        reason = errors[status] || `中转请求失败 (HTTP ${status})`;
        retry = status !== 401 && status !== 403;
        session.destroy();
        return;
      }
      clearTimeout(timeout);
      update(true);
      if (!tunnel) return session.destroy();
      monitorSession(session);
      const { internalClient: target, internalPort: targetPort } = tunnel;
      readFrames(control, (type, id, data) => {
        if (session.destroyed || session.closed) return;
        if (type === TCP) {
          if (tunnel.protocol === 'UDP' || sockets.size >= MAX_PEERS) return;
          const stream = session.request({ ':method': 'POST', ':path': '/tcp/' + id });
          stream.on('error', () => stream.destroy());
          stream.once('response', reply => {
            if (reply[':status'] !== 200 || stream.destroyed || session.destroyed) return stream.close();
            const socket = net.createConnection({ host: target, port: targetPort, allowHalfOpen: true });
            sockets.add(socket);
            socket.once('close', () => sockets.delete(socket));
            socket.setTimeout(10_000, () => socket.destroy());
            socket.once('connect', () => socket.setTimeout(0));
            bridge(socket, stream);
          });
          return;
        }
        if (tunnel.protocol === 'TCP') return;
        let peer = peers.get(id);
        if (!peer) {
          if (peers.size >= MAX_PEERS) return;
          const socket = dgram.createSocket('udp4');
          peer = { socket, pending: [data] };
          peers.set(id, peer);
          socket.on('error', () => {
            if (peers.delete(id)) socket.close();
          });
          socket.on('message', reply => sendFrame(control, UDP, id, reply));
          // A connected socket accepts replies only from the configured service.
          socket.connect(targetPort, target, () => {
            if (peers.get(id) !== peer) return;
            for (const packet of peer.pending) socket.send(packet);
            peer.pending = null;
          });
        } else if (peer.pending) {
          if (peer.pending.length < 8) peer.pending.push(data);
        } else {
          peer.socket.send(data);
        }
        peer.last = Date.now();
      });
      if (tunnel.protocol === 'TCP') return;
      sweep = setInterval(() => {
        for (const [id, peer] of peers) {
          if (Date.now() - peer.last < UDP_IDLE) continue;
          peers.delete(id);
          peer.socket.close();
        }
      }, 15_000);
    });
  });
  return session;
}

export function checkRelay(config) {
  if (!config.token) return { ok: false, message: '请填写中转密钥' };
  return new Promise(resolve => {
    connect(config, null, (ok, reason) => resolve({ ok, message: ok ? 'TLS 连接和密钥验证成功' : reason }));
  });
}

export function startRelay(config, tunnel, update) {
  let stopped = false;
  let session, retryTimer;
  let delay = 1000;
  function open() {
    if (stopped) return;
    try {
      session = connect(config, tunnel, (ok, reason, retry) => {
        if (stopped) return;
        if (ok) {
          delay = 1000;
          update('active', '');
        } else if (retry) {
          update('pending', reason + '，正在重连');
          retryTimer = setTimeout(open, delay);
          delay = Math.min(30_000, delay * 2);
        } else update('error', reason);
      });
    } catch (err) {
      update('error', err.message);
    }
  }
  open();
  return () => {
    stopped = true;
    clearTimeout(retryTimer);
    session?.destroy();
  };
}
