import net from 'node:net';

/**
 * Probe whether a local/LAN TCP port is actively accepting connections.
 */
export function probeTcpPort(host, port, timeoutMs = 1200) {
  return new Promise((resolve) => {
    const start = Date.now();
    const socket = new net.Socket();
    let settled = false;

    const finish = (open, reason) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({
        open,
        host,
        port,
        latencyMs: open ? Date.now() - start : null,
        reason,
        checkedAt: new Date().toISOString(),
      });
    };

    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true, 'listening'));
    socket.once('timeout', () => finish(false, 'timeout'));
    socket.once('error', (err) => finish(false, err.code || 'error'));

    try {
      socket.connect(Number(port), host);
    } catch (err) {
      finish(false, err.code || 'invalid');
    }
  });
}

export function buildFirewallCommands(rule) {
  const safeName = String(rule.name || `UPNP-${rule.internalPort}`)
    .replace(/["'`\r\n]/g, '')
    .trim()
    .slice(0, 64);
  const protocols = rule.protocol === 'BOTH' ? ['TCP', 'UDP'] : [rule.protocol];

  const netsh = protocols
    .map(
      (proto) =>
        `netsh advfirewall firewall add rule name="Cievel-Remote-Gateway ${safeName} (${proto})" dir=in action=allow protocol=${proto} localport=${rule.internalPort}`
    )
    .join('\n');

  const powershell = protocols
    .map(
      (proto) =>
        `New-NetFirewallRule -DisplayName "Cievel-Remote-Gateway ${safeName} (${proto})" -Direction Inbound -Action Allow -Protocol ${proto} -LocalPort ${rule.internalPort}`
    )
    .join('\n');

  const removeNetsh = protocols
    .map(
      (proto) =>
        `netsh advfirewall firewall delete rule name="Cievel-Remote-Gateway ${safeName} (${proto})"`
    )
    .join('\n');

  return { netsh, powershell, removeNetsh };
}
