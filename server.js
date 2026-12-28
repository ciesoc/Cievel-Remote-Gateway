import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Logger } from './lib/logger.js';
import { Store } from './lib/store.js';
import { GatewayManager } from './lib/manager.js';
import { createApiHandler } from './lib/api.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PUBLIC_DIR = path.join(__dirname, 'public');
const DEFAULT_DATA_DIR = process.env.CIEVEL_DATA_DIR
  ? path.resolve(process.env.CIEVEL_DATA_DIR)
  : path.join(__dirname, 'data');

const HOST = process.env.CIEVEL_HOST || '127.0.0.1';
const PORT = Number(process.env.CIEVEL_PORT || process.env.PORT || 18760);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function serveStatic(req, res, url) {
  let reqPath = decodeURIComponent(url.pathname);
  if (reqPath === '/') reqPath = '/index.html';

  const resolved = path.resolve(PUBLIC_DIR, `.${reqPath}`);
  const relative = path.relative(PUBLIC_DIR, resolved);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  let filePath = resolved;
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    if (!path.extname(reqPath)) {
      filePath = path.join(PUBLIC_DIR, 'index.html');
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
  }

  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=60',
    'X-Content-Type-Options': 'nosniff',
  });
  fs.createReadStream(filePath).pipe(res);
}

export async function startServer({
  host = HOST,
  port = PORT,
  dataDir = DEFAULT_DATA_DIR,
  skipInitialScan = false,
  onSettingsChanged = null,
  onNotify = null,
  onShutdownRequest = null,
} = {}) {
  const logger = new Logger();
  const store = new Store(dataDir);
  const manager = new GatewayManager(store, logger, { onNotify });

  let server;
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    manager.destroy();
    await manager.cleanupOnExit().catch(() => {});
    if (server) {
      await new Promise((resolve) => server.close(() => resolve()));
    }
  };

  const handleApi = createApiHandler({
    manager,
    store,
    logger,
    onSettingsChanged,
    onShutdown: async () => {
      if (onShutdownRequest) {
        await onShutdownRequest();
        return;
      }
      await shutdown();
      process.exit(0);
    },
  });

  server = http.createServer((req, res) => {
    let url;
    try {
      url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    } catch {
      res.writeHead(400);
      res.end('Bad Request');
      return;
    }

    if (url.pathname.startsWith('/api/')) {
      handleApi(req, res, url);
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405);
      res.end('Method Not Allowed');
      return;
    }

    serveStatic(req, res, url);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  manager.consolePort = actualPort;
  const url = `http://${host}:${actualPort}`;
  logger.success('system', `Cievel Remote Gateway 已启动，监听地址: ${url}`);

  if (!skipInitialScan) {
    manager.init().catch((err) => {
      logger.error('system', `初始化失败: ${err.message}`);
    });
  }

  return { server, manager, store, logger, url, port: actualPort, shutdown };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectRun) {
  startServer()
    .then(({ url, shutdown }) => {
      console.log('');
      console.log('  ╔══════════════════════════════════════════════════╗');
      console.log('  ║        Cievel Remote Gateway (Material 3)        ║');
      console.log(`  ║   Web 控制台: ${url.padEnd(35)}║`);
      console.log('  ╚══════════════════════════════════════════════════╝');
      console.log('');

      const handleSignal = async () => {
        console.log('\n正在关闭 Cievel Remote Gateway...');
        await shutdown();
        process.exit(0);
      };
      process.on('SIGINT', handleSignal);
      process.on('SIGTERM', handleSignal);
    })
    .catch((err) => {
      if (err.code === 'EADDRINUSE') {
        console.error(`端口 ${PORT} 已被占用，请通过 CIEVEL_PORT 指定其他端口。`);
      } else {
        console.error('启动失败:', err);
      }
      process.exit(1);
    });
}
