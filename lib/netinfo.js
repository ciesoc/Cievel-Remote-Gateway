import os from 'node:os';

const VIRTUAL_NAME_RE = /(virtual|vmware|vbox|hyper-v|vethernet|wsl|docker|loopback|tunnel|teredo|isatap|bluetooth|zerotier|tailscale|wireguard|clash|mihomo|sing-box|tap|tun|vpn|meta)/i;

export function isValidIpv4(ip) {
  if (typeof ip !== 'string') return false;
  const parts = ip.trim().split('.');
  if (parts.length !== 4) return false;
  return parts.every((part) => /^\d+$/.test(part) && Number(part) >= 0 && Number(part) <= 255);
}

function ipToInt(ip) {
  const parts = ip.split('.').map(Number);
  return (((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3]) >>> 0;
}

function inCidr(ip, base, prefix) {
  if (!isValidIpv4(ip)) return false;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (ipToInt(ip) & mask) === (ipToInt(base) & mask);
}

export function classifyWanIp(ip) {
  const value = String(ip ?? '').trim();
  if (!value || value === '0.0.0.0' || !isValidIpv4(value)) {
    return {
      type: 'none',
      label: '未获取到公网 IP',
      routable: false,
      advice: '网关尚未获取有效 WAN IPv4 地址，请检查路由器拨号或上联网络状态。',
    };
  }
  if (inCidr(value, '100.64.0.0', 10)) {
    return {
      type: 'cgnat',
      label: '运营商内网 (CGNAT)',
      routable: false,
      advice: '当前 WAN IP 位于 100.64.0.0/10，属于运营商大内网（CGNAT）。UPnP 转发可正常写入路由器，但外部公网可能无法直接访问；可尝试联系运营商申请公网 IPv4、使用 IPv6 或中转/内网穿透工具。',
    };
  }
  if (
    inCidr(value, '10.0.0.0', 8) ||
    inCidr(value, '172.16.0.0', 12) ||
    inCidr(value, '192.168.0.0', 16)
  ) {
    return {
      type: 'private',
      label: '双层 NAT（私网 IP）',
      routable: false,
      advice: '当前路由器 WAN 口拿到的是私网地址，说明上级光猫或主路由仍在执行 NAT。建议将光猫改桥接由本路由器拨号，或在上级设备中将当前路由器设为 DMZ 主机 / 同步转发端口。',
    };
  }
  if (inCidr(value, '127.0.0.0', 8) || inCidr(value, '169.254.0.0', 16)) {
    return {
      type: 'local',
      label: '本地回环/链路地址',
      routable: false,
      advice: '当前 WAN 地址为回环或链路本地地址（可能为模拟网关测试模式）。',
    };
  }
  return {
    type: 'public',
    label: '公网 IPv4',
    routable: true,
    advice: '当前网关拥有可路由的公网 IPv4 地址，UPnP 端口转发可直接对外生效。请确保本机防火墙放行对应端口。',
  };
}

export function listLocalInterfaces() {
  const map = os.networkInterfaces();
  const list = [];

  for (const [name, entries] of Object.entries(map)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family !== 'IPv4' && info.family !== 4) continue;
      if (info.internal) continue;
      if (info.address.startsWith('169.254.')) continue;

      const isVirtual = VIRTUAL_NAME_RE.test(name);
      const isPrivateLan =
        inCidr(info.address, '192.168.0.0', 16) ||
        inCidr(info.address, '10.0.0.0', 8) ||
        inCidr(info.address, '172.16.0.0', 12);
      const isCgnat = inCidr(info.address, '100.64.0.0', 10);

      let score = 0;
      if (!isVirtual) score += 50;
      if (isPrivateLan) score += 30;
      if (info.address.startsWith('192.168.')) score += 10;
      if (/wi-?fi|wlan|ethernet|以太网/i.test(name)) score += 15;
      if (isCgnat) score -= 20;

      list.push({
        name,
        address: info.address,
        netmask: info.netmask,
        cidr: info.cidr || null,
        mac: info.mac || '',
        isVirtual,
        isPrivateLan,
        score,
      });
    }
  }

  list.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  return list;
}

export function pickPreferredInterface(preferredIp = '') {
  const list = listLocalInterfaces();
  if (preferredIp) {
    const matched = list.find((item) => item.address === preferredIp);
    if (matched) return matched;
  }
  return list[0] || {
    name: 'Loopback',
    address: '127.0.0.1',
    netmask: '255.0.0.0',
    cidr: '127.0.0.1/8',
    mac: '',
    isVirtual: false,
    isPrivateLan: false,
    score: 0,
  };
}
