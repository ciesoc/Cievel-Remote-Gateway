// Standalone Mock UPnP IGD:2 Router for local testing & demos.
// Implements HTTP device description XML, SOAP actions, and optional SSDP multicast responder.

import http from 'node:http';
import dgram from 'node:dgram';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { escapeXml, parseXml, getDescendantText } from '../lib/xml.js';

const __filename = fileURLToPath(import.meta.url);

export async function startMockIgd({
  host = '127.0.0.1',
  port = 0,
  externalIp = '203.0.113.42',
  friendlyName = 'Mock M3 Fiber Router',
  serviceType = 'urn:schemas-upnp-org:service:WANIPConnection:2',
  enableSsdp = false,
  leaseMode = 'normal', // normal | permanent-only | non-permanent-only
  initialMappings = [],
} = {}) {
  const mappings = new Map(); // `${proto}:${extPort}` -> entry
  const startedAt = Date.now();

  for (const m of initialMappings) {
    const key = `${String(m.protocol).toUpperCase()}:${Number(m.externalPort)}`;
    mappings.set(key, {
      remoteHost: m.remoteHost || '',
      externalPort: Number(m.externalPort),
      protocol: String(m.protocol).toUpperCase(),
      internalPort: Number(m.internalPort ?? m.externalPort),
      internalClient: m.internalClient || '192.168.1.50',
      enabled: m.enabled !== false,
      description: m.description || 'External App',
      leaseDuration: Number(m.leaseDuration ?? 0),
    });
  }

  let server;
  let actualPort = port;

  const soapResponse = (action, innerXml) =>
    `<?xml version="1.0" encoding="utf-8"?>` +
    `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">` +
    `<s:Body><u:${action}Response xmlns:u="${escapeXml(serviceType)}">${innerXml}</u:${action}Response></s:Body>` +
    `</s:Envelope>`;

  const soapFault = (code, description) =>
    `<?xml version="1.0" encoding="utf-8"?>` +
    `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">` +
    `<s:Body><s:Fault><faultcode>s:Client</faultcode><faultstring>UPnPError</faultstring>` +
    `<detail><UPnPError xmlns="urn:schemas-upnp-org:control-1-0">` +
    `<errorCode>${code}</errorCode><errorDescription>${escapeXml(description)}</errorDescription>` +
    `</UPnPError></detail></s:Fault></s:Body></s:Envelope>`;

  const sendXml = (res, status, xml) => {
    res.writeHead(status, {
      'Content-Type': 'text/xml; charset="utf-8"',
      Server: 'MockIGD/2.0 UPnP/1.1 Cievel-Remote-Gateway-Test/1.0',
    });
    res.end(xml);
  };

  server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', `http://${host}:${actualPort}`);

    if (req.method === 'GET' && url.pathname === '/rootDesc.xml') {
      const desc = `<?xml version="1.0"?>
<root xmlns="urn:schemas-upnp-org:device-1-0">
  <specVersion><major>1</major><minor>0</minor></specVersion>
  <URLBase>http://${host}:${actualPort}</URLBase>
  <device>
    <deviceType>urn:schemas-upnp-org:device:InternetGatewayDevice:2</deviceType>
    <friendlyName>${escapeXml(friendlyName)}</friendlyName>
    <manufacturer>MockNet Lab</manufacturer>
    <manufacturerURL>http://127.0.0.1</manufacturerURL>
    <modelDescription>Simulated UPnP IGD v2 Gateway</modelDescription>
    <modelName>MockRouter AX9000</modelName>
    <modelNumber>2.0</modelNumber>
    <serialNumber>MOCK-0001</serialNumber>
    <UDN>uuid:11111111-2222-3333-4444-555555555555</UDN>
    <deviceList>
      <device>
        <deviceType>urn:schemas-upnp-org:device:WANDevice:2</deviceType>
        <friendlyName>WANDevice</friendlyName>
        <deviceList>
          <device>
            <deviceType>urn:schemas-upnp-org:device:WANConnectionDevice:2</deviceType>
            <friendlyName>WANConnectionDevice</friendlyName>
            <serviceList>
              <service>
                <serviceType>${escapeXml(serviceType)}</serviceType>
                <serviceId>urn:upnp-org:serviceId:WANIPConn1</serviceId>
                <controlURL>/ctl/IPConn</controlURL>
                <eventSubURL>/evt/IPConn</eventSubURL>
                <SCPDURL>/WANIPCn.xml</SCPDURL>
              </service>
            </serviceList>
          </device>
        </deviceList>
      </device>
    </deviceList>
  </device>
</root>`;
      sendXml(res, 200, desc);
      return;
    }

    if (req.method === 'POST' && url.pathname === '/ctl/IPConn') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const actionHeader = String(req.headers.soapaction || '').replace(/^"|"$/g, '');
        const action = actionHeader.split('#')[1] || '';
        const doc = parseXml(body);

        if (action === 'GetExternalIPAddress') {
          sendXml(res, 200, soapResponse(action, `<NewExternalIPAddress>${escapeXml(externalIp)}</NewExternalIPAddress>`));
          return;
        }

        if (action === 'GetStatusInfo') {
          const uptime = Math.floor((Date.now() - startedAt) / 1000) + 3720;
          sendXml(
            res,
            200,
            soapResponse(
              action,
              `<NewConnectionStatus>Connected</NewConnectionStatus><NewLastConnectionError>ERROR_NONE</NewLastConnectionError><NewUptime>${uptime}</NewUptime>`
            )
          );
          return;
        }

        if (action === 'GetConnectionTypeInfo') {
          sendXml(
            res,
            200,
            soapResponse(
              action,
              `<NewConnectionType>IP_Routed</NewConnectionType><NewPossibleConnectionTypes>IP_Routed</NewPossibleConnectionTypes>`
            )
          );
          return;
        }

        if (action === 'GetNATRSIPStatus') {
          sendXml(res, 200, soapResponse(action, `<NewRSIPAvailable>0</NewRSIPAvailable><NewNATEnabled>1</NewNATEnabled>`));
          return;
        }

        if (action === 'AddPortMapping') {
          const remoteHost = getDescendantText(doc, 'NewRemoteHost', '');
          const externalPort = Number(getDescendantText(doc, 'NewExternalPort', '0'));
          const protocol = getDescendantText(doc, 'NewProtocol', 'TCP').toUpperCase();
          const internalPort = Number(getDescendantText(doc, 'NewInternalPort', '0'));
          const internalClient = getDescendantText(doc, 'NewInternalClient', '').trim();
          const enabled = getDescendantText(doc, 'NewEnabled', '1') === '1';
          const description = getDescendantText(doc, 'NewPortMappingDescription', '');
          const leaseDuration = Number(getDescendantText(doc, 'NewLeaseDuration', '0'));

          if (!externalPort || !internalPort || !internalClient) {
            sendXml(res, 500, soapFault(402, 'Invalid Args'));
            return;
          }
          if (leaseMode === 'permanent-only' && leaseDuration !== 0) {
            sendXml(res, 500, soapFault(725, 'OnlyPermanentLeasesSupported'));
            return;
          }
          if (leaseMode === 'non-permanent-only' && leaseDuration === 0) {
            sendXml(res, 500, soapFault(402, 'Permanent lease unsupported'));
            return;
          }

          const key = `${protocol}:${externalPort}`;
          const existing = mappings.get(key);
          if (existing && (existing.internalClient !== internalClient || existing.internalPort !== internalPort)) {
            sendXml(res, 500, soapFault(718, 'ConflictInMappingEntry'));
            return;
          }

          mappings.set(key, {
            remoteHost,
            externalPort,
            protocol,
            internalPort,
            internalClient,
            enabled,
            description,
            leaseDuration,
          });
          sendXml(res, 200, soapResponse(action, ''));
          return;
        }

        if (action === 'DeletePortMapping') {
          const externalPort = Number(getDescendantText(doc, 'NewExternalPort', '0'));
          const protocol = getDescendantText(doc, 'NewProtocol', 'TCP').toUpperCase();
          const key = `${protocol}:${externalPort}`;
          if (!mappings.has(key)) {
            sendXml(res, 500, soapFault(714, 'NoSuchEntryInArray'));
            return;
          }
          mappings.delete(key);
          sendXml(res, 200, soapResponse(action, ''));
          return;
        }

        if (action === 'GetSpecificPortMappingEntry') {
          const externalPort = Number(getDescendantText(doc, 'NewExternalPort', '0'));
          const protocol = getDescendantText(doc, 'NewProtocol', 'TCP').toUpperCase();
          const entry = mappings.get(`${protocol}:${externalPort}`);
          if (!entry) {
            sendXml(res, 500, soapFault(714, 'NoSuchEntryInArray'));
            return;
          }
          sendXml(
            res,
            200,
            soapResponse(
              action,
              `<NewInternalPort>${entry.internalPort}</NewInternalPort>` +
                `<NewInternalClient>${escapeXml(entry.internalClient)}</NewInternalClient>` +
                `<NewEnabled>${entry.enabled ? 1 : 0}</NewEnabled>` +
                `<NewPortMappingDescription>${escapeXml(entry.description)}</NewPortMappingDescription>` +
                `<NewLeaseDuration>${entry.leaseDuration}</NewLeaseDuration>`
            )
          );
          return;
        }

        if (action === 'GetGenericPortMappingEntry') {
          const index = Number(getDescendantText(doc, 'NewPortMappingIndex', '-1'));
          const list = Array.from(mappings.values());
          if (index < 0 || index >= list.length) {
            sendXml(res, 500, soapFault(713, 'SpecifiedArrayIndexInvalid'));
            return;
          }
          const entry = list[index];
          sendXml(
            res,
            200,
            soapResponse(
              action,
              `<NewRemoteHost>${escapeXml(entry.remoteHost)}</NewRemoteHost>` +
                `<NewExternalPort>${entry.externalPort}</NewExternalPort>` +
                `<NewProtocol>${entry.protocol}</NewProtocol>` +
                `<NewInternalPort>${entry.internalPort}</NewInternalPort>` +
                `<NewInternalClient>${escapeXml(entry.internalClient)}</NewInternalClient>` +
                `<NewEnabled>${entry.enabled ? 1 : 0}</NewEnabled>` +
                `<NewPortMappingDescription>${escapeXml(entry.description)}</NewPortMappingDescription>` +
                `<NewLeaseDuration>${entry.leaseDuration}</NewLeaseDuration>`
            )
          );
          return;
        }

        sendXml(res, 500, soapFault(401, `Unknown action: ${action}`));
      });
      return;
    }

    res.writeHead(404);
    res.end('Not Found');
  });

  await new Promise((resolve) => server.listen(port, host, resolve));
  actualPort = server.address().port;
  const descriptionUrl = `http://${host}:${actualPort}/rootDesc.xml`;

  let ssdpSocket = null;
  if (enableSsdp) {
    ssdpSocket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    ssdpSocket.on('error', () => {});
    ssdpSocket.on('message', (msg, rinfo) => {
      const text = msg.toString('utf8');
      if (!text.startsWith('M-SEARCH')) return;
      const reply = Buffer.from(
        [
          'HTTP/1.1 200 OK',
          'CACHE-CONTROL: max-age=1800',
          'EXT:',
          `LOCATION: ${descriptionUrl}`,
          'SERVER: MockIGD/2.0 UPnP/1.1',
          'ST: urn:schemas-upnp-org:device:InternetGatewayDevice:2',
          'USN: uuid:11111111-2222-3333-4444-555555555555::urn:schemas-upnp-org:device:InternetGatewayDevice:2',
          '',
          '',
        ].join('\r\n')
      );
      ssdpSocket.send(reply, rinfo.port, rinfo.address);
    });
    ssdpSocket.bind(1900, () => {
      try {
        ssdpSocket.addMembership('239.255.255.250');
      } catch {
        // ignore if multicast membership fails
      }
    });
  }

  return {
    descriptionUrl,
    port: actualPort,
    mappings,
    async close() {
      if (ssdpSocket) {
        try {
          ssdpSocket.close();
        } catch {
          // ignore
        }
      }
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isDirect) {
  const port = Number(process.env.MOCK_IGD_PORT || 18888);
  const mock = await startMockIgd({
    port,
    enableSsdp: true,
    externalIp: '203.0.113.88',
    initialMappings: [
      {
        externalPort: 51413,
        internalPort: 51413,
        internalClient: '192.168.1.42',
        protocol: 'TCP',
        description: 'qBittorrent External',
        leaseDuration: 0,
      },
      {
        externalPort: 9999,
        internalPort: 9999,
        internalClient: '192.168.1.99',
        protocol: 'UDP',
        description: 'Conflict Demo Device',
        leaseDuration: 3600,
      },
    ],
  });
  console.log('');
  console.log('  模拟 UPnP IGD 路由器已启动！');
  console.log(`  手动连接 URL: ${mock.descriptionUrl}`);
  console.log('  预置映射: TCP :51413 (qBittorrent External), UDP :9999 (冲突演示)');
  console.log('  按 Ctrl+C 退出。');
  console.log('');
}
