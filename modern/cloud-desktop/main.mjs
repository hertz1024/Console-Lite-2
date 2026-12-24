import { app, BrowserWindow, dialog, ipcMain, Menu, net, powerSaveBlocker, screen, session } from 'electron';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeFilename } from '../common/save-filename.mjs';
import {
  buildDesktopCloudCsp, isAllowedNavigation, isLauncherFrameUrl, isValidConnectionHash, normalizeDefaultOrigin,
  parseSavedConnection, resolveBundledAssetPath, validateRecordContents,
} from './helpers.mjs';

const title = 'Console Lite 2 Cloud';
const launcher = fileURLToPath(new URL('./launcher.html', import.meta.url));
const rendererDir = fileURLToPath(new URL('../dist/cloud', import.meta.url));
const preload = fileURLToPath(new URL('./preload.cjs', import.meta.url));
const icon = fileURLToPath(new URL(app.isPackaged ? '../images/icon_256x256.png' : '../../images/icon_256x256.png', import.meta.url));
const isMac = process.platform === 'darwin';
const installedSessions = new WeakSet();
app.setName(title);
if (!isMac) app.setAppUserModelId('org.consolelite.cloud');

const settingsPath = join(app.getPath('userData'), 'connection.json');
const buildConfigPath = fileURLToPath(new URL('./build-config.json', import.meta.url));
const settings = {};
let defaultOrigin = '';
let initialized = false;
let settingsWrites = Promise.resolve();
let controller;
let projector;
let origin;
let problem;

function connectionUrl(value) {
  const url = new URL(value.trim());
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.pathname !== '/' || url.search
      || (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))
      || !isValidConnectionHash(url.hash)) {
    throw new Error('请使用 HTTPS 服务器地址或有效的会议邀请链接。');
  }
  return url;
}

function remember(key, value) {
  if (settings[key] === value) return;
  settings[key] = value;
  const data = JSON.stringify(settings);
  settingsWrites = settingsWrites.catch(() => {}).then(() => writeFile(settingsPath, data));
  settingsWrites.catch(() => {});
}

function rememberMeeting(key, value) {
  const url = new URL(value);
  if (url.origin === origin && /^#meeting=[a-f\d-]{36}$/i.test(url.hash)) remember(key, url.href);
}

function windowOn(display, options = {}) {
  const { workArea } = display;
  const width = Math.min(900, workArea.width);
  const height = Math.min(640, workArea.height);
  return {
    width, height, x: workArea.x + Math.round((workArea.width - width) / 2),
    y: workArea.y + Math.round((workArea.height - height) / 2), show: false,
    title, backgroundColor: '#fff', icon, ...options,
  };
}

function restrictNavigation(win) {
  const check = (event, destination) => {
    if (!isAllowedNavigation(destination, origin)) event.preventDefault();
  };
  win.webContents.on('will-navigate', check);
  win.webContents.on('will-redirect', check);
}

/**
 * 为云端会话注册协议拦截：同源静态页面与资产直接从本地 app.asar 内的 dist/cloud 读取，
 * /api/* 请求则经当前独立 session 转发至远端 API（保持 Cookie 隔离、Origin 校验与流式上传）。
 */
function installBundledProtocol(ses) {
  if (installedSessions.has(ses)) return;
  installedSessions.add(ses);
  const handler = async (request) => {
    if (!origin) return new Response('Not connected', { status: 403 });
    let url;
    try {
      url = new URL(request.url);
    } catch {
      return new Response('Bad request', { status: 400 });
    }
    if (url.origin !== origin || url.username || url.password) {
      return new Response('Forbidden', { status: 403 });
    }
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      const headers = new Headers(request.headers);
      const rawOrigin = headers.get('origin');
      if (rawOrigin && rawOrigin !== origin) {
        return new Response('Forbidden', { status: 403 });
      }
      const method = request.method.toUpperCase();
      // Electron protocol.handle 会剥离同源 fetch 的 Origin 头，确认同源后补回以通过服务端 CSRF 校验。
      if (method !== 'GET' && method !== 'HEAD' && !rawOrigin) {
        headers.set('origin', origin);
      }
      const init = {
        method: request.method,
        headers,
        redirect: 'error',
        bypassCustomProtocolHandlers: true,
      };
      if (request.body !== null) {
        init.body = request.body;
        init.duplex = 'half';
      }
      try {
        return await ses.fetch(request.url, init);
      } catch {
        // Preserve network failures for the renderer's retry and reconnect logic.
        return Response.error();
      }
    }

    const method = request.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
    }
    const asset = resolveBundledAssetPath(rendererDir, url.pathname);
    if (!asset) {
      return new Response('Not found', { status: 404 });
    }
    let body;
    try {
      body = await readFile(asset.filePath);
    } catch {
      return new Response('Not found', { status: 404 });
    }
    const headers = new Headers({
      'Content-Type': asset.contentType,
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
      'Cache-Control': asset.immutable ? 'public, max-age=31536000, immutable' : 'no-store',
    });
    if (asset.isHtml) {
      headers.set('Content-Security-Policy', buildDesktopCloudCsp(origin));
    }
    return new Response(method === 'HEAD' ? null : body, { status: 200, headers });
  };
  ses.protocol.handle('https', handler);
  ses.protocol.handle('http', handler);
}

function createController() {
  controller = new BrowserWindow(windowOn(screen.getPrimaryDisplay(), {
    webPreferences: { preload, sandbox: true, contextIsolation: true, nodeIntegration: false, partition: 'persist:cloud-controller' },
  }));
  restrictNavigation(controller);
  controller.webContents.setWindowOpenHandler(({ url, frameName }) => {
    if (frameName === 'console-lite-projector') {
      try {
        const invitation = connectionUrl(url);
        if (invitation.origin === origin && invitation.hash.startsWith('#invite=')) void openProjector(invitation);
      } catch {
        // An unrelated popup has no native window.
      }
    }
    return { action: 'deny' };
  });
  controller.webContents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
    if (isMainFrame) rememberMeeting('controller', url);
  });
  controller.on('page-title-updated', (event) => event.preventDefault());
  controller.once('ready-to-show', () => controller?.show());
  controller.on('closed', () => {
    connectSeq += 1;
    activeConnectSeq = 0;
    autoConnectUrl = '';
    controller = null;
    projector?.close();
  });
}

function safeUrl(value) {
  if (typeof value !== 'string' || !value) return null;
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

let connectSeq = 0;
let activeConnectSeq = 0;
let autoConnectUrl = '';
let pendingDisplayMove = null;

async function connect(value) {
  if (activeConnectSeq !== 0) return '正在连接服务器，请稍候。';
  let url;
  try {
    url = connectionUrl(value);
  } catch {
    return '请使用 HTTPS 服务器地址或有效的会议邀请链接。';
  }
  const seq = ++connectSeq;
  activeConnectSeq = seq;
  const previousOrigin = origin;
  try {
    const health = await net.fetch(new URL('/api/health', url).href, { redirect: 'error', signal: AbortSignal.timeout(5000) });
    if (!health.ok || (await health.json()).status !== 'ok') throw new Error('Service unavailable');
    if (seq !== connectSeq || !controller || controller.isDestroyed()) return null;
    if (previousOrigin && previousOrigin !== url.origin) projector?.close();
    origin = url.origin;
    await controller.loadURL(url.href);
    if (seq !== connectSeq) return null;
    const savedEndpoint = safeUrl(settings.endpoint);
    if (!savedEndpoint || savedEndpoint.origin !== url.origin) {
      remember('controller', undefined);
      remember('projector', undefined);
    }
    remember('endpoint', url.origin + '/');
    rememberMeeting('controller', url.href);
    return null;
  } catch {
    if (seq !== connectSeq) return null;
    origin = previousOrigin;
    return '无法连接 Console Lite 2 云端服务，请检查地址和网络。';
  } finally {
    if (activeConnectSeq === seq) activeConnectSeq = 0;
  }
}

function betweenDisplays(win, display) {
  if (pendingDisplayMove) {
    win.removeListener('leave-full-screen', pendingDisplayMove);
    pendingDisplayMove = null;
  }
  const move = () => {
    pendingDisplayMove = null;
    if (win.isDestroyed()) return;
    win.setPosition(display.bounds.x + 24, display.bounds.y + 24);
    win.setFullScreen(true);
  };
  if (win.isFullScreen()) {
    pendingDisplayMove = move;
    win.once('leave-full-screen', move);
    win.setFullScreen(false);
  } else move();
}

async function openProjector(destination, display) {
  const url = destination ?? safeUrl(settings.projector);
  if (!controller || !url || url.origin !== origin) {
    if (controller) await dialog.showMessageBox(controller, { message: '请先从「设备与权限」打开一份投影邀请。' });
    return;
  }
  if (destination && projector) projector.destroy();
  if (projector?.isDestroyed()) projector = null;
  if (projector) {
    if (display) betweenDisplays(projector, display);
    else projector.focus();
    return;
  }
  const current = screen.getDisplayMatching(controller.getBounds());
  const target = display ?? screen.getAllDisplays().find(({ id }) => id !== current.id) ?? current;
  const win = new BrowserWindow(windowOn(target, {
    title: title + ' — 会场投影', autoHideMenuBar: true,
    webPreferences: {
      preload, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
      partition: 'persist:cloud-projector', additionalArguments: ['--console-lite-projector'],
    },
  }));
  let awake;
  projector = win;
  if (!isMac) win.removeMenu();
  restrictNavigation(win);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.key === 'F11' && !input.isAutoRepeat) {
      event.preventDefault();
      win.setFullScreen(!win.isFullScreen());
    }
  });
  win.webContents.on('did-navigate-in-page', (_event, address, isMainFrame) => {
    if (isMainFrame) rememberMeeting('projector', address);
  });
  win.once('ready-to-show', () => {
    win.showInactive();
    if (display) win.setFullScreen(true);
    awake = powerSaveBlocker.start('prevent-display-sleep');
  });
  const forgetWindow = () => {
    if (projector === win) projector = null;
  };
  win.once('close', forgetWindow);
  win.once('closed', () => {
    if (awake !== undefined) powerSaveBlocker.stop(awake);
    forgetWindow();
  });
  try {
    await win.loadURL(url.href);
  } catch {
    if (win.isDestroyed() || projector !== win) return;
    win.close();
    if (controller && !controller.isDestroyed()) {
      await dialog.showMessageBox(controller, { message: '无法打开会场投影。' });
    }
  }
}

function makeMenu() {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(isMac ? [{ role: 'appMenu' }] : []),
    { label: '会议', submenu: [
      { label: '连接服务器…', accelerator: 'CmdOrCtrl+O', click: () => {
        if (!controller) createController();
        connectSeq += 1;
        activeConnectSeq = 0;
        autoConnectUrl = '';
        origin = undefined;
        problem = '';
        void controller.loadFile(launcher);
      } },
      { label: '关闭窗口', role: 'close' },
    ] },
    { label: '编辑', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
    { label: '会场', submenu: [
      { id: 'cloud-reopen-projector', label: '打开投影窗口', accelerator: 'CmdOrCtrl+Shift+P', click: () => void openProjector() },
      { label: '投影到显示器', submenu: screen.getAllDisplays().map((display, index) => ({
        label: display.label || `显示器 ${index + 1}`,
        click: () => {
          const target = screen.getAllDisplays().find(({ id }) => id === display.id) ?? display;
          void openProjector(undefined, target);
        },
      })) },
      { id: 'cloud-projector-fullscreen', label: '全屏投影', click: () => { if (projector) projector.setFullScreen(!projector.isFullScreen()); } },
    ] },
  ]));
}

const fromLauncher = (event) => event.sender === controller?.webContents
  && event.senderFrame === event.sender.mainFrame
  && isLauncherFrameUrl(event.senderFrame?.url, launcher);
ipcMain.handle('cloud:current', (event) => {
  if (!fromLauncher(event)) return null;
  const autoConnect = autoConnectUrl;
  autoConnectUrl = '';
  return { endpoint: settings.endpoint || '', defaultOrigin, problem, autoConnect };
});
ipcMain.handle('cloud:connect', (event, value) => fromLauncher(event) ? connect(value) : null);
ipcMain.handle('cloud:save-record', async (event, path, name, contents) => {
  const win = controller;
  const frame = event.senderFrame;
  if (!win || event.sender !== win.webContents || !frame || frame.parent !== null || typeof path !== 'string') {
    throw new Error('Invalid record request');
  }
  let page;
  try {
    page = new URL(frame.url);
  } catch {
    throw new Error('Invalid record request');
  }
  const meeting = new URLSearchParams(page.hash.slice(1)).get('meeting');
  const recordMatch = path.match(/^\/api\/meetings\/([a-f\d-]{36})\/(?:record\/(?:meeting\.html|ballots\.csv|backup\.json)|votes\/[a-f\d-]{36}\/rounds\/[1-9]\d*\/ballots\.csv)$/);
  const fileMatch = path.match(/^\/api\/meetings\/([a-f\d-]{36})\/files\/[a-f\d-]{36}\/content\?download=1$/);
  if (page.origin !== origin || (!recordMatch && !fileMatch) || (recordMatch?.[1] ?? fileMatch?.[1]) !== meeting || typeof name !== 'string') {
    throw new Error('Invalid record file');
  }
  let safeName = name;
  let filters;
  if (recordMatch) {
    const ext = path.slice(path.lastIndexOf('.'));
    if (!/^console-lite-[a-z\d-]+\.(?:csv|html|json)$/i.test(name) || !name.toLowerCase().endsWith(ext.toLowerCase())) {
      throw new Error('Invalid record file');
    }
  } else {
    const ext = name.trim().match(/\.(?:pdf|png|jpe?g|gif|webp|md|markdown)$/i)?.[0];
    if (!ext) throw new Error('Invalid record file');
    safeName = sanitizeFilename(name, 'meeting-file');
    if (!safeName.endsWith(ext)) safeName = `meeting-file${ext}`;
    const extNoDot = ext.slice(1).toLowerCase();
    filters = [{ name: `${extNoDot.toUpperCase()} 文件`, extensions: [extNoDot] }];
  }
  const buffer = validateRecordContents(contents);
  const selection = await dialog.showSaveDialog(win, {
    title: recordMatch ? '保存会议记录' : '保存会议资料',
    defaultPath: safeName,
    ...(filters ? { filters } : {}),
  });
  if (!selection.canceled && selection.filePath) await writeFile(selection.filePath, buffer);
});

async function startWindow() {
  createController();
  const saved = settings.controller ?? settings.endpoint;
  const seq = ++connectSeq;
  activeConnectSeq = 0;
  problem = '';
  autoConnectUrl = saved || '';
  await controller.loadFile(launcher);
  if (seq !== connectSeq) autoConnectUrl = '';
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.whenReady().then(async () => {
    const [builtRaw, settingsRaw] = await Promise.all([
      app.isPackaged ? readFile(buildConfigPath, 'utf8').catch(() => null) : Promise.resolve(null),
      readFile(settingsPath, 'utf8').catch(() => null),
    ]);
    if (app.isPackaged) {
      if (builtRaw !== null) {
        try {
          defaultOrigin = normalizeDefaultOrigin(JSON.parse(builtRaw)?.defaultOrigin);
        } catch {
          defaultOrigin = '';
        }
      } else {
        defaultOrigin = '';
      }
    } else if (process.env.CONSOLE_LITE_CLOUD_DEFAULT_ORIGIN) {
      try {
        defaultOrigin = normalizeDefaultOrigin(process.env.CONSOLE_LITE_CLOUD_DEFAULT_ORIGIN);
      } catch {
        defaultOrigin = '';
      }
    }
    if (settingsRaw !== null) {
      try {
        Object.assign(settings, parseSavedConnection(JSON.parse(settingsRaw)));
      } catch {
        // First launch has no saved endpoint.
      }
    }
    initialized = true;
    installBundledProtocol(session.fromPartition('persist:cloud-controller'));
    installBundledProtocol(session.fromPartition('persist:cloud-projector'));
    makeMenu();
    screen.on('display-added', makeMenu);
    screen.on('display-removed', makeMenu);
    screen.on('display-metrics-changed', makeMenu);
    await startWindow();
  });
  app.on('second-instance', () => controller?.focus());
  app.on('activate', () => { if (initialized && !controller) void startWindow(); });
  app.on('window-all-closed', () => { if (!isMac) app.quit(); });
}
