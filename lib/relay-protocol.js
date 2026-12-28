// One authenticated HTTP/2 session per tunnel. Control frames carry either a
// TCP connection request or one UDP datagram. TCP bytes use separate streams.
export const TCP = 1;
export const UDP = 2;
export const MAX_PEERS = 256;
export const UDP_IDLE = 90_000;
export const RELAY_VERSION = '1';

export function sendFrame(stream, type, id, payload = Buffer.alloc(0)) {
  // Allow bursts across peers, but bound queued datagrams on a slow uplink.
  if (stream.destroyed || stream.writableEnded || stream.writableLength > 256 * 1024) return false;
  const frame = Buffer.allocUnsafe(7 + payload.length);
  frame[0] = type;
  frame.writeUInt32BE(id, 1);
  frame.writeUInt16BE(payload.length, 5);
  payload.copy(frame, 7);
  stream.write(frame);
  return true;
}

export function readFrames(stream, receive) {
  let header;
  stream.on('readable', () => {
    while (!stream.destroyed) {
      header ??= stream.read(7);
      if (!header) return;
      if (header.length !== 7) return stream.destroy();
      const type = header[0];
      const length = header.readUInt16BE(5);
      if (type === TCP ? length !== 0 : type !== UDP || length > 65507) return stream.destroy();
      const data = length ? stream.read(length) : Buffer.alloc(0);
      if (!data) return;
      if (data.length !== length) return stream.destroy();
      receive(type, header.readUInt32BE(1), data);
      header = null;
    }
  });
}

export function bridge(socket, stream) {
  socket.on('error', () => stream.destroy());
  stream.on('error', () => socket.destroy());
  socket.on('close', () => { if (!socket.readableEnded) stream.destroy(); });
  stream.on('close', () => { if (!stream.readableEnded) socket.destroy(); });
  socket.pipe(stream).pipe(socket);
}

export function monitorSession(session) {
  session.on('error', () => session.destroy());
  session.setTimeout(0);
  let waiting = false;
  const heartbeat = setInterval(() => {
    if (session.closed || session.destroyed || waiting) return session.destroy();
    waiting = true;
    session.ping(err => {
      waiting = false;
      if (err) session.destroy();
    });
  }, 15_000);
  session.once('close', () => clearInterval(heartbeat));
}
