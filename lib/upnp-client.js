import dgram from 'node:dgram';
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import {
  escapeXml,
  parseXml,
  findChild,
  findChildren,
  getChildText,
  getDescendantText,
  findDescendant,
} from './xml.js';
import { listLocalInterfaces, classifyWanIp } from './netinfo.js';

const SSDP_MULTICAST_ADDR = '239.255.255.250';
const SSDP_PORT = 1900;

const SEARCH_TARGETS = [
  'urn:schemas-upnp-org:device:InternetGatewayDevice:2',
  'urn:schemas-upnp-org:device:InternetGatewayDevice:1',
  'urn:schemas-upnp-org:service:WANIPConnection:2',
  'urn:schemas-upnp-org:service:WANIPConnection:1',
  'urn:schemas-upnp-org:service:WANPPPConnection:1',
];

const SUPPORTED_SERVICE_PATTERNS = [
  { re: /^urn:schemas-upnp-org:service:WANIPConnection:2$/i, rank: 100 },
  { re: /^urn:schemas-upnp-org:service:WANIPConnection:1$/i, rank: 90 },
  { re: /^urn:schemas-upnp-org:service:WANPPPConnection:1$/i, rank: 80 },
  { re: /^urn:schemas-upnp-org:service:WANIPConnection:\d+$/i, rank: 70 },
  { re: /^urn:schemas-upnp-org:service:WANPPPConnection:\d+$/i, rank: 60 },
];

export const UPNP_ERROR_MESSAGES = {
  401: '路由器不支持此操作 (401 Invalid Action)',
  402: '参数无效，请检查端口、IP 或描述格式 (402 Invalid Args)',
  501: '路由器拒绝执行操作，可能未开启 UPnP 或端口受限 (501 Action Failed)',
  606: '未授权操作，路由器安全策略禁止该端口或操作 (606 Action Not Authorized)',
  713: '索引越界，已遍历完所有映射 (713 SpecifiedArrayIndexInvalid)',
  714: '路由器上不存在该端口映射 (714 NoSuchEntryInArray)',
  715: '路由器不支持通配符源 IP (715 WildCardNotPermittedInSrcIP)',
  716: '路由器不支持通配符外网端口 (716 WildCardNotPermittedInExtPort)',
  718: '外网端口已被其他设备或规则占用 (718 ConflictInMappingEntry)',
  724: '此路由器要求外网端口与内网端口相同 (724 SamePortValuesRequired)',
  725: '此路由器仅支持永久租期 (LeaseDuration=0) (725 OnlyPermanentLeasesSupported)',
  726: '此路由器仅支持任意来源 IP（留空）(726 RemoteHostOnlySupportsWildcard)',
  727: '此路由器仅支持通配符外网端口 (727 ExternalPortOnlySupportsWildcard)',
  728: '路由器端口映射表已满 (728 NoPortMapsAvailable)',
  729: '端口与其他转发机制或路由器自身服务冲突 (729 ConflictWithOtherMechanisms)',
  732: '路由器不支持通配符内网端口 (732 WildCardNotPermittedInIntPort)',
};

export class UpnpError extends Error {
  constructor(code, description, rawBody = '') {
    const numericCode = Number(code) || 0;
    const friendly =
      UPNP_ERROR_MESSAGES[numericCode] ||
      `UPnP 错误 (${numericCode || 'UNKNOWN'}): ${description || '未知错误'}`;
    super(friendly);
    this.name = 'UpnpError';
    this.code = numericCode;
    this.upnpDescription = description || '';
    this.rawBody = rawBody;
  }
}

function httpRequest(urlString, { method = 'GET', headers = {}, body = null, timeoutMs = 4500 } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(urlString);
    } catch {
      reject(new Error(`无效的 URL: ${urlString}`));
      return;
    }

    const transport = parsed.protocol === 'https:' ? https : http;
    const payload = body !== null ? Buffer.from(body, 'utf8') : null;
    const reqHeaders = { ...headers };
    if (payload !== null && reqHeaders['Content-Length'] === undefined) {
      reqHeaders['Content-Length'] = payload.length;
    }

    const req = transport.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers: reqHeaders,
        timeout: timeoutMs,
        rejectUnauthorized: false,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`请求超时 (${timeoutMs}ms): ${urlString}`));
    });
    req.on('error', reject);

    if (payload !== null) {
      req.write(payload);
    }
    req.end();
  });
}

function parseSsdpHeaders(raw) {
  const lines = raw.split(/\r?\n/);
  const statusLine = lines.shift() || '';
  const headers = {};
  for (const line of lines) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).trim();
    headers[key] = val;
  }
  return { statusLine, headers };
}

function collectWanServices(deviceNode, baseUrl, meta = {}, out = []) {
  if (!deviceNode) return out;
  const friendlyName = getChildText(deviceNode, 'friendlyName', meta.friendlyName || '');
  const manufacturer = getChildText(deviceNode, 'manufacturer', meta.manufacturer || '');
  const modelName = getChildText(deviceNode, 'modelName', meta.modelName || '');
  const modelNumber = getChildText(deviceNode, 'modelNumber', meta.modelNumber || '');
  const serialNumber = getChildText(deviceNode, 'serialNumber', meta.serialNumber || '');
  const presentationURL = getChildText(deviceNode, 'presentationURL', meta.presentationURL || '');
  const udn = getChildText(deviceNode, 'UDN', meta.udn || '');
  const deviceType = getChildText(deviceNode, 'deviceType', '');

  const currentMeta = {
    friendlyName: friendlyName || modelName || '未知网关',
    manufacturer,
    modelName,
    modelNumber,
    serialNumber,
    presentationURL,
    udn,
    rootFriendlyName: meta.rootFriendlyName || friendlyName || modelName || '未知网关',
  };

  const serviceList = findChild(deviceNode, 'serviceList');
  if (serviceList) {
    for (const svc of findChildren(serviceList, 'service')) {
      const serviceType = getChildText(svc, 'serviceType');
      const controlURLRaw = getChildText(svc, 'controlURL');
      const scpdURLRaw = getChildText(svc, 'SCPDURL');
      if (!serviceType || !controlURLRaw) continue;

      const matched = SUPPORTED_SERVICE_PATTERNS.find((p) => p.re.test(serviceType));
      if (!matched) continue;

      let controlUrl = controlURLRaw;
      let scpdUrl = scpdURLRaw;
      try {
        controlUrl = new URL(controlURLRaw, baseUrl).toString();
      } catch {
        // leave as-is
      }
      try {
        if (scpdURLRaw) scpdUrl = new URL(scpdURLRaw, baseUrl).toString();
      } catch {
        // leave as-is
      }

      out.push({
        serviceType,
        serviceId: getChildText(svc, 'serviceId'),
        controlUrl,
        scpdUrl,
        rank: matched.rank,
        deviceType,
        ...currentMeta,
      });
    }
  }

  const deviceList = findChild(deviceNode, 'deviceList');
  if (deviceList) {
    for (const sub of findChildren(deviceList, 'device')) {
      collectWanServices(sub, baseUrl, currentMeta, out);
    }
  }
  return out;
}

function buildGatewayId(location, controlUrl) {
  return crypto
    .createHash('sha1')
    .update(`${location}|${controlUrl}`)
    .digest('hex')
    .slice(0, 12);
}

export async function inspectGatewayUrl(locationUrl, source = 'ssdp', localInterface = '') {
  const res = await httpRequest(locationUrl, { method: 'GET', timeoutMs: 4500 });
  if (res.statusCode < 200 || res.statusCode >= 300) {
    throw new Error(`获取网关描述文件失败 (HTTP ${res.statusCode}): ${locationUrl}`);
  }

  const doc = parseXml(res.body);
  const rootDevice = findDescendant(doc, 'device');
  if (!rootDevice) {
    throw new Error(`网关描述 XML 中未找到 <device> 节点: ${locationUrl}`);
  }

  const urlBaseRaw = getDescendantText(doc, 'URLBase');
  const baseUrl = urlBaseRaw || locationUrl;
  const services = collectWanServices(rootDevice, baseUrl);
  if (services.length === 0) {
    throw new Error(`设备未提供 WANIPConnection 或 WANPPPConnection 服务: ${locationUrl}`);
  }

  services.sort((a, b) => b.rank - a.rank);
  const primary = services[0];
  let host = '';
  try {
    host = new URL(locationUrl).hostname;
  } catch {
    host = '';
  }

  let presentationUrl = '';
  if (primary.presentationURL || getChildText(rootDevice, 'presentationURL')) {
    try {
      presentationUrl = new URL(
        getChildText(rootDevice, 'presentationURL') || primary.presentationURL,
        baseUrl
      ).toString();
    } catch {
      presentationUrl = '';
    }
  }

  const gateway = {
    id: buildGatewayId(locationUrl, primary.controlUrl),
    source,
    location: locationUrl,
    host,
    localInterface,
    friendlyName: getChildText(rootDevice, 'friendlyName') || primary.friendlyName,
    manufacturer: getChildText(rootDevice, 'manufacturer') || primary.manufacturer,
    modelName: getChildText(rootDevice, 'modelName') || primary.modelName,
    modelNumber: getChildText(rootDevice, 'modelNumber') || primary.modelNumber,
    modelDescription: getChildText(rootDevice, 'modelDescription'),
    serialNumber: getChildText(rootDevice, 'serialNumber') || primary.serialNumber,
    udn: getChildText(rootDevice, 'UDN') || primary.udn,
    presentationUrl,
    serviceType: primary.serviceType,
    serviceId: primary.serviceId,
    controlUrl: primary.controlUrl,
    scpdUrl: primary.scpdUrl,
    services: services.map((s) => ({
      serviceType: s.serviceType,
      controlUrl: s.controlUrl,
      rank: s.rank,
    })),
    isIgd2: /WANIPConnection:2$/i.test(primary.serviceType),
    isMock: /mock/i.test(getChildText(rootDevice, 'manufacturer') + getChildText(rootDevice, 'modelName')),
    externalIp: '',
    wanStatus: null,
    statusInfo: null,
    connectionType: '',
    natStatus: null,
    lastSeen: new Date().toISOString(),
  };

  await refreshGatewayInfo(gateway);
  return gateway;
}

export async function soapCall(gateway, action, args = {}, timeoutMs = 5000) {
  const argsXml = Object.entries(args)
    .map(([key, value]) => `<${key}>${escapeXml(value)}</${key}>`)
    .join('');

  const envelope =
    `<?xml version="1.0" encoding="utf-8"?>` +
    `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">` +
    `<s:Body>` +
    `<u:${action} xmlns:u="${escapeXml(gateway.serviceType)}">${argsXml}</u:${action}>` +
    `</s:Body>` +
    `</s:Envelope>`;

  const res = await httpRequest(gateway.controlUrl, {
    method: 'POST',
    timeoutMs,
    headers: {
      'Content-Type': 'text/xml; charset="utf-8"',
      SOAPAction: `"${gateway.serviceType}#${action}"`,
    },
    body: envelope,
  });

  const doc = parseXml(res.body);
  const fault = findDescendant(doc, 'Fault');
  if (fault || res.statusCode >= 400) {
    const errorCode = getDescendantText(doc, 'errorCode', String(res.statusCode || 500));
    const errorDesc =
      getDescendantText(doc, 'errorDescription') ||
      getDescendantText(doc, 'faultstring') ||
      `HTTP ${res.statusCode}`;
    throw new UpnpError(errorCode, errorDesc, res.body);
  }

  return doc;
}

export async function refreshGatewayInfo(gateway) {
  try {
    const extDoc = await soapCall(gateway, 'GetExternalIPAddress', {}, 3500);
    gateway.externalIp = getDescendantText(extDoc, 'NewExternalIPAddress', '').trim();
    gateway.wanStatus = classifyWanIp(gateway.externalIp);
  } catch (err) {
    gateway.externalIp = '';
    gateway.wanStatus = {
      ...classifyWanIp(''),
      error: err.message,
    };
  }

  try {
    const statusDoc = await soapCall(gateway, 'GetStatusInfo', {}, 3000);
    gateway.statusInfo = {
      connectionStatus: getDescendantText(statusDoc, 'NewConnectionStatus', 'Unknown'),
      lastConnectionError: getDescendantText(statusDoc, 'NewLastConnectionError', 'ERROR_NONE'),
      uptime: Number(getDescendantText(statusDoc, 'NewUptime', '0')) || 0,
    };
  } catch {
    gateway.statusInfo = null;
  }

  try {
    const connDoc = await soapCall(gateway, 'GetConnectionTypeInfo', {}, 2500);
    gateway.connectionType = getDescendantText(connDoc, 'NewConnectionType', '');
  } catch {
    gateway.connectionType = '';
  }

  try {
    const natDoc = await soapCall(gateway, 'GetNATRSIPStatus', {}, 2500);
    gateway.natStatus = {
      rsipAvailable: getDescendantText(natDoc, 'NewRSIPAvailable') === '1',
      natEnabled: getDescendantText(natDoc, 'NewNATEnabled') === '1',
    };
  } catch {
    gateway.natStatus = null;
  }

  gateway.lastSeen = new Date().toISOString();
  return gateway;
}

export async function discoverGateways({
  timeoutMs = 2600,
  preferredInterface = '',
  manualUrls = [],
} = {}) {
  const candidates = new Map(); // location -> { location, localInterface, source }
  const sockets = [];

  const interfaces = listLocalInterfaces();
  const targetIfaces = preferredInterface
    ? [
        ...interfaces.filter((i) => i.address === preferredInterface),
        ...interfaces.filter((i) => i.address !== preferredInterface),
      ]
    : interfaces;

  // Bind one SSDP socket per IPv4 interface so Windows virtual NICs don't steal M-SEARCH
  const bindTargets = targetIfaces.length > 0 ? targetIfaces : [{ address: '0.0.0.0', name: 'default' }];

  const sendSearchBurst = (socket, iface) => {
    for (const st of SEARCH_TARGETS) {
      const packet = Buffer.from(
        [
          'M-SEARCH * HTTP/1.1',
          `HOST: ${SSDP_MULTICAST_ADDR}:${SSDP_PORT}`,
          'MAN: "ssdp:discover"',
          'MX: 2',
          `ST: ${st}`,
          '',
          '',
        ].join('\r\n'),
        'ascii'
      );
      try {
        socket.send(packet, 0, packet.length, SSDP_PORT, SSDP_MULTICAST_ADDR);
      } catch {
        // Ignore send errors on interfaces without multicast support
      }
    }
    return iface;
  };

  await new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      for (const s of sockets) {
        try {
          s.close();
        } catch {
          // ignore
        }
      }
      resolve();
    };

    const timer = setTimeout(finish, timeoutMs);
    let burstTimer = null;

    for (const iface of bindTargets) {
      const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      sockets.push(socket);

      socket.on('error', () => {
        // Some virtual NICs fail to bind or send multicast
      });

      socket.on('message', (msg) => {
        const text = msg.toString('utf8');
        const { headers } = parseSsdpHeaders(text);
        const location = headers.location;
        if (!location || !/^https?:\/\//i.test(location)) return;
        if (!candidates.has(location)) {
          candidates.set(location, {
            location,
            localInterface: iface.address === '0.0.0.0' ? '' : iface.address,
            source: 'ssdp',
          });
        }
      });

      socket.bind(0, iface.address, () => {
        try {
          socket.setMulticastTTL(4);
          if (iface.address !== '0.0.0.0') {
            socket.setMulticastInterface(iface.address);
          }
        } catch {
          // ignore
        }
        sendSearchBurst(socket, iface);
      });
    }

    burstTimer = setTimeout(() => {
      for (const s of sockets) {
        sendSearchBurst(s, null);
      }
    }, 550);

    timer.unref?.();
    burstTimer.unref?.();
  });

  // Merge manual URLs
  for (const rawUrl of manualUrls) {
    const clean = String(rawUrl || '').trim();
    if (!clean || !/^https?:\/\//i.test(clean)) continue;
    if (!candidates.has(clean)) {
      candidates.set(clean, {
        location: clean,
        localInterface: preferredInterface || '',
        source: 'manual',
      });
    }
  }

  const results = [];
  const errors = [];
  const seenIds = new Set();

  await Promise.all(
    Array.from(candidates.values()).map(async (item) => {
      try {
        const gw = await inspectGatewayUrl(item.location, item.source, item.localInterface);
        if (!seenIds.has(gw.id)) {
          seenIds.add(gw.id);
          results.push(gw);
        }
      } catch (err) {
        errors.push({ location: item.location, message: err.message });
      }
    })
  );

  // Prefer SSDP IGD:2, real routers over mock unless only mock exists
  results.sort((a, b) => {
    if (a.isMock !== b.isMock) return a.isMock ? 1 : -1;
    if (a.source !== b.source) return a.source === 'manual' ? -1 : 1;
    if (a.isIgd2 !== b.isIgd2) return a.isIgd2 ? -1 : 1;
    return a.friendlyName.localeCompare(b.friendlyName);
  });

  return { gateways: results, errors };
}

export async function addPortMapping(
  gateway,
  {
    externalPort,
    internalPort,
    internalClient,
    protocol,
    description = 'Cievel-Remote-Gateway',
    leaseDuration = 86400,
    remoteHost = '',
  }
) {
  const cleanProto = String(protocol).toUpperCase() === 'UDP' ? 'UDP' : 'TCP';
  const safeDesc = String(description || 'Cievel-Remote-Gateway').slice(0, 63);
  const lease = Math.max(0, Math.min(604800, Number(leaseDuration) || 0));

  await soapCall(gateway, 'AddPortMapping', {
    NewRemoteHost: remoteHost || '',
    NewExternalPort: Number(externalPort),
    NewProtocol: cleanProto,
    NewInternalPort: Number(internalPort),
    NewInternalClient: String(internalClient).trim(),
    NewEnabled: 1,
    NewPortMappingDescription: safeDesc,
    NewLeaseDuration: lease,
  });

  return { protocol: cleanProto, externalPort: Number(externalPort), leaseDuration: lease };
}

export async function deletePortMapping(gateway, { externalPort, protocol, remoteHost = '' }) {
  const cleanProto = String(protocol).toUpperCase() === 'UDP' ? 'UDP' : 'TCP';
  await soapCall(gateway, 'DeletePortMapping', {
    NewRemoteHost: remoteHost || '',
    NewExternalPort: Number(externalPort),
    NewProtocol: cleanProto,
  });
}

export async function getSpecificPortMapping(gateway, { externalPort, protocol, remoteHost = '' }) {
  const cleanProto = String(protocol).toUpperCase() === 'UDP' ? 'UDP' : 'TCP';
  try {
    const doc = await soapCall(gateway, 'GetSpecificPortMappingEntry', {
      NewRemoteHost: remoteHost || '',
      NewExternalPort: Number(externalPort),
      NewProtocol: cleanProto,
    });
    return {
      remoteHost: remoteHost || '',
      externalPort: Number(externalPort),
      protocol: cleanProto,
      internalPort: Number(getDescendantText(doc, 'NewInternalPort', '0')) || 0,
      internalClient: getDescendantText(doc, 'NewInternalClient', ''),
      enabled: getDescendantText(doc, 'NewEnabled', '1') === '1',
      description: getDescendantText(doc, 'NewPortMappingDescription', ''),
      leaseDuration: Number(getDescendantText(doc, 'NewLeaseDuration', '0')) || 0,
    };
  } catch (err) {
    if (err instanceof UpnpError && err.code === 714) {
      return null;
    }
    throw err;
  }
}

export async function listPortMappings(gateway, maxEntries = 256) {
  const mappings = [];
  for (let index = 0; index < maxEntries; index++) {
    try {
      const doc = await soapCall(
        gateway,
        'GetGenericPortMappingEntry',
        { NewPortMappingIndex: index },
        3500
      );
      const externalPort = Number(getDescendantText(doc, 'NewExternalPort', '0')) || 0;
      const internalPort = Number(getDescendantText(doc, 'NewInternalPort', '0')) || 0;
      const protocol = getDescendantText(doc, 'NewProtocol', 'TCP').toUpperCase();
      mappings.push({
        index,
        remoteHost: getDescendantText(doc, 'NewRemoteHost', ''),
        externalPort,
        protocol: protocol === 'UDP' ? 'UDP' : 'TCP',
        internalPort,
        internalClient: getDescendantText(doc, 'NewInternalClient', ''),
        enabled: getDescendantText(doc, 'NewEnabled', '1') === '1',
        description: getDescendantText(doc, 'NewPortMappingDescription', ''),
        leaseDuration: Number(getDescendantText(doc, 'NewLeaseDuration', '0')) || 0,
      });
    } catch (err) {
      if (
        err instanceof UpnpError &&
        (err.code === 713 || err.code === 714 || err.code === 402 || err.code === 501)
      ) {
        break;
      }
      if (index === 0) throw err;
      break;
    }
  }
  return mappings;
}
