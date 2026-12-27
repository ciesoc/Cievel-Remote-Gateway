import { app, BrowserWindow, Tray, Menu, ipcMain, dialog, shell, Notification, nativeImage } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

let mainWindow = null;
let tray = null;
let backend = null;
let isQuitting = false;

app.setName('Cievel Remote Gateway');
if (process.platform === 'win32') {
  app.setAppUserModelId('com.cievel.remote-gateway');
}

const gotSingleInstance = app.requestSingleInstanceLock();
if (!gotSingleInstance) {
  app.quit();
}

function getIconPath() {
  const ico = path.join(ROOT_DIR, 'build', 'icon.ico');
  const png = path.join(ROOT_DIR, 'build', 'icon.png');
  if (process.platform === 'win32' && fs.existsSync(ico)) return ico;
  if (fs.existsSync(png)) return png;
  return undefined;
}

function getTrayImage() {
  const trayPng = path.join(ROOT_DIR, 'build', 'tray.png');
  const iconPng = path.join(ROOT_DIR, 'build', 'icon.png');
  const target = fs.existsSync(trayPng) ? trayPng : iconPng;
  if (fs.existsSync(target)) {
    const img = nativeImage.createFromPath(target);
    return img.resize({ width: 16, height: 16 });
  }
  return nativeImage.createEmpty();
}

function applyLaunchAtStartup(enabled, startMinimized = false) {
  try {
    if (process.platform === 'win32' || process.platform === 'darwin') {
      app.setLoginItemSettings({
        openAtLogin: Boolean(enabled),
        args: startMinimized ? ['--minimized'] : [],
      });
    } else if (process.platform === 'linux') {
      const autostartDir = path.join(os.homedir(), '.config', 'autostart');
      const desktopFile = path.join(autostartDir, 'cievel-remote-gateway.desktop');
      if (!enabled) {
        if (fs.existsSync(desktopFile)) fs.unlinkSync(desktopFile);
        return;
      }
      fs.mkdirSync(autostartDir, { recursive: true });
      const execPath = process.env.APPIMAGE || process.execPath;
      const args = startMinimized ? ' --minimized' : '';
      const entry = [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Cievel Remote Gateway',
        'Comment=Material Design 3 Multi-Provider Tunnel & UPnP Gateway Manager',
        `Exec="${execPath}"${args}`,
        'Terminal=false',
        'Categories=Network;',
        'X-GNOME-Autostart-enabled=true',
        '',
      ].join('\n');
      fs.writeFileSync(desktopFile, entry, 'utf8');
    }
  } catch (err) {
    console.warn('设置开机自启失败:', err.message);
  }
}

function showWindow() {
  if (!mainWindow) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function refreshTrayMenu() {
  if (!tray) return;
  const settings = backend?.store?.getSettings() || {};
  const snap = backend?.manager?.getStateSnapshot();
  const activeCount = snap?.summary?.activeTunnels || 0;
  tray.setToolTip(`Cievel Remote Gateway — ${activeCount} 条隧道运行中`);

  const menu = Menu.buildFromTemplate([
    { label: `Cievel Remote Gateway (${activeCount} 运行中)`, enabled: false },
    { type: 'separator' },
    { label: '打开主窗口', click: () => showWindow() },
    {
      label: '全部启动',
      click: async () => {
        if (!backend) return;
        for (const g of backend.store.getGroups()) {
          await backend.manager.startGroup(g.id).catch(() => {});
        }
      },
    },
    {
      label: '全部停止',
      click: async () => {
        if (!backend) return;
        for (const g of backend.store.getGroups()) {
          await backend.manager.stopGroup(g.id).catch(() => {});
        }
      },
    },
    { type: 'separator' },
    {
      label: '开机自动启动',
      type: 'checkbox',
      checked: Boolean(settings.launchAtStartup),
      click: (item) => {
        if (!backend) return;
        const next = backend.store.updateSettings({ launchAtStartup: item.checked });
        applyLaunchAtStartup(next.launchAtStartup, next.startMinimized);
        backend.manager._emitChange('settings');
      },
    },
    {
      label: '关闭时最小化到托盘',
      type: 'checkbox',
      checked: settings.closeToTray !== false,
      click: (item) => {
        if (!backend) return;
        backend.store.updateSettings({ closeToTray: item.checked });
        backend.manager._emitChange('settings');
      },
    },
    { type: 'separator' },
    {
      label: '彻底退出',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);

  tray.setContextMenu(menu);
}

function createTray() {
  tray = new Tray(getTrayImage());
  tray.on('click', () => {
    if (mainWindow && mainWindow.isVisible() && mainWindow.isFocused()) {
      mainWindow.hide();
    } else {
      showWindow();
    }
  });
  tray.on('double-click', () => showWindow());
  refreshTrayMenu();
}

function createWindow({ startHidden = false } = {}) {
  const iconPath = getIconPath();
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 940,
    minHeight: 620,
    show: false,
    frame: false,
    backgroundColor: '#f8f9ff',
    autoHideMenuBar: true,
    icon: iconPath,
    title: 'Cievel Remote Gateway',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow.on('maximize', () => {
    mainWindow?.webContents.send('window:maximized-changed', true);
  });
  mainWindow.on('unmaximize', () => {
    mainWindow?.webContents.send('window:maximized-changed', false);
  });

  mainWindow.on('close', (event) => {
    const closeToTray = backend?.store?.getSettings()?.closeToTray !== false;
    if (!isQuitting && closeToTray) {
      event.preventDefault();
      mainWindow.hide();
      return;
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  mainWindow.once('ready-to-show', () => {
    if (!startHidden) {
      mainWindow.show();
    }
  });

  mainWindow.loadURL(backend.url);
}

function registerIpc() {
  ipcMain.handle('window:minimize', () => {
    mainWindow?.minimize();
  });
  ipcMain.handle('window:toggleMaximize', () => {
    if (!mainWindow) return false;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
    return mainWindow.isMaximized();
  });
  ipcMain.handle('window:close', () => {
    mainWindow?.close();
  });
  ipcMain.handle('window:isMaximized', () => Boolean(mainWindow?.isMaximized()));
  ipcMain.handle('dialog:pickFile', async (_event, options = {}) => {
    const result = await dialog.showOpenDialog(mainWindow || undefined, {
      title: options.title || '选择文件',
      properties: ['openFile'],
      filters: Array.isArray(options.filters) ? options.filters : undefined,
    });
    if (result.canceled || !result.filePaths.length) return null;
    return result.filePaths[0];
  });
  ipcMain.handle('dialog:pickDirectory', async (_event, options = {}) => {
    const result = await dialog.showOpenDialog(mainWindow || undefined, {
      title: options.title || '选择目录',
      properties: ['openDirectory'],
    });
    if (result.canceled || !result.filePaths.length) return null;
    return result.filePaths[0];
  });
  ipcMain.handle('shell:openExternal', async (_event, url) => {
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
      await shell.openExternal(url);
      return true;
    }
    return false;
  });
  ipcMain.handle('app:getDesktopInfo', () => ({
    version: app.getVersion(),
    platform: process.platform,
    isPackaged: app.isPackaged,
    userDataDir: app.getPath('userData'),
  }));
  ipcMain.handle('app:quit', () => {
    isQuitting = true;
    app.quit();
  });
}

app.on('second-instance', () => {
  showWindow();
});

app.whenReady().then(async () => {
  const dataDir = app.isPackaged
    ? path.join(app.getPath('userData'), 'data')
    : path.join(ROOT_DIR, 'data');

  backend = await startServer({
    port: 0, // pick free local port cleanly inside Electron
    dataDir,
    onSettingsChanged: (next) => {
      applyLaunchAtStartup(next.launchAtStartup, next.startMinimized);
      refreshTrayMenu();
    },
    onNotify: ({ title, body }) => {
      if (Notification.isSupported()) {
        new Notification({ title: title || 'Cievel Remote Gateway', body: body || '' }).show();
      }
    },
    onShutdownRequest: async () => {
      isQuitting = true;
      app.quit();
    },
  });

  backend.manager.on('change', () => refreshTrayMenu());

  const settings = backend.store.getSettings();
  if (app.isPackaged && settings.launchAtStartup) {
    applyLaunchAtStartup(true, settings.startMinimized);
  }

  registerIpc();
  createTray();
  const launchedMinimized = process.argv.includes('--minimized') || Boolean(settings.startMinimized);
  createWindow({ startHidden: launchedMinimized });
});

app.on('before-quit', async (event) => {
  if (!isQuitting && backend?.store?.getSettings()?.closeToTray !== false) {
    return;
  }
  if (backend) {
    event.preventDefault();
    const current = backend;
    backend = null;
    await current.shutdown().catch(() => {});
    app.exit(0);
  }
});

app.on('window-all-closed', () => {
  if (!tray && process.platform !== 'darwin') {
    app.quit();
  }
});
