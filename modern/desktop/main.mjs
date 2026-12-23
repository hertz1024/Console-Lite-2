import { app, BrowserWindow, dialog, ipcMain, Menu, powerSaveBlocker, screen } from 'electron';
import { access, copyFile, writeFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Documents } from './documents.mjs';
import { sanitizeFilename, validateAttachmentBytes } from './helpers.mjs';

const title = 'Console Lite';
const isMac = process.platform === 'darwin';
const documentFilter = { name: 'Console Lite 会议', extensions: ['clmeeting'] };
const html = fileURLToPath(new URL('../dist/desktop-renderer/index.html', import.meta.url));
const icon = fileURLToPath(new URL(app.isPackaged ? '../images/icon_256x256.png' : '../../images/icon_256x256.png', import.meta.url));
const preload = fileURLToPath(new URL('./preload.cjs', import.meta.url));

let documents;
let controller = null;
let projector = null;
let projectorReady = false;
let loaded = false;
let canClose = false;
let closing = false;
let closeTimer = null;
let quitting = false;
let onAir = null;
let awake = null;
let launchPath = documentArgument(process.argv.slice(app.isPackaged ? 1 : 2));
let pendingMenuAction = null;

app.setName(title);
if (!isMac) app.setAppUserModelId('org.consolelite.desktop');

function documentArgument(args) {
  const value = args.find((arg) => !arg.startsWith('-') && /\.(clmeeting|json)$/i.test(arg));
  return value ? resolve(value) : null;
}

function command(name, path) {
  if (loaded && controller) controller.webContents.send('controller:command', name, path);
  else if (name === 'new' || name === 'open' || name === 'import-legacy-tar' || name === 'import-legacy-dir') {
    pendingMenuAction = name;
    if (!controller && documents) createController();
  }
}

function dispatchOpen() {
  if (!loaded || !launchPath) return;
  command('open', launchPath);
  launchPath = null;
}

function documentTitle(meeting, dirty) {
  if (!controller) return;
  const name = meeting.title.trim() || '未命名会议';
  controller.setTitle(`${name}${dirty && !isMac ? ' *' : ''} — ${title}`);
  if (isMac) {
    controller.setRepresentedFilename(documents.path ?? '');
    controller.setDocumentEdited(dirty);
  }
}

function makeWindow(options, stage = false) {
  const { workAreaSize } = screen.getPrimaryDisplay();
  const win = new BrowserWindow({
    width: Math.min(800, workAreaSize.width), height: Math.min(600, workAreaSize.height),
    useContentSize: true, show: false, backgroundColor: '#ffffff', icon,
    ...(isMac ? { titleBarStyle: stage ? 'hidden' : 'hiddenInset' } : {}),
    ...options,
    webPreferences: {
      preload, contextIsolation: true, sandbox: true, nodeIntegration: false,
      backgroundThrottling: !stage, additionalArguments: stage ? ['--console-lite-projector'] : [],
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.webContents.on('will-redirect', (event) => event.preventDefault());
  return win;
}

function clearCloseTimer() {
  if (!closeTimer) return;
  clearTimeout(closeTimer);
  closeTimer = null;
}

function createController() {
  loaded = false;
  canClose = false;
  closing = false;
  clearCloseTimer();
  controller = makeWindow({ title, minWidth: 560, minHeight: 400 });
  const win = controller;
  win.on('page-title-updated', (event) => event.preventDefault());
  const scheduleCloseTimeout = () => {
    clearCloseTimer();
    closeTimer = setTimeout(async () => {
      closeTimer = null;
      if (!closing || win.isDestroyed()) return;
      const { response } = await dialog.showMessageBox(win, {
        type: 'warning',
        message: '等待保存响应超时。',
        detail: '主席台尚未完成恢复保存，可继续等待或强制关闭窗口。',
        buttons: ['继续等待', '强制关闭'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      });
      if (win.isDestroyed()) return;
      if (response === 1) {
        closing = false;
        canClose = true;
        if (quitting) app.quit();
        else win.close();
      } else if (closing) {
        // 用户选择继续等待时重新安排超时提示，避免窗口永久无法关闭
        scheduleCloseTimeout();
      }
    }, 5000);
  };
  win.on('close', (event) => {
    if (canClose || !loaded || win.webContents.isCrashed()) return;
    event.preventDefault();
    if (closing) return;
    closing = true;
    scheduleCloseTimeout();
    command('flush');
  });
  win.on('closed', () => {
    clearCloseTimer();
    closing = false;
    controller = null;
    loaded = false;
    projector?.close();
    onAir = null;
  });
  win.once('ready-to-show', () => win.show());
  win.loadFile(html).catch((error) => dialog.showErrorBox(title, error.message));
}

function notifyProjection() {
  controller?.webContents.send('controller:projection-state', Boolean(projector && projectorReady));
}

function sendProjection() {
  if (projectorReady) projector?.webContents.send('projection:frame', onAir);
}

let pendingDisplayMove = null;

function openProjection(action = 'open', display = null) {
  if (!controller) return;
  if (projector) {
    if (action === 'toggle') projector.close();
    else if (display) {
      if (pendingDisplayMove) {
        projector.removeListener('leave-full-screen', pendingDisplayMove);
        pendingDisplayMove = null;
      }
      const position = () => {
        pendingDisplayMove = null;
        if (!projector || projector.isDestroyed()) return;
        const { x, y } = display.bounds;
        projector.setPosition(x + 24, y + 24);
        projector.setFullScreen(true);
      };
      if (projector.isFullScreen()) {
        pendingDisplayMove = position;
        projector.once('leave-full-screen', position);
        projector.setFullScreen(false);
      } else position();
    } else if (action === 'focus') {
      if (projector.isMinimized()) projector.restore();
      projector.focus();
    }
    return;
  }
  const current = screen.getDisplayMatching(controller.getBounds());
  const target = display ?? screen.getAllDisplays().find(({ id }) => id !== current.id) ?? current;
  const { x, y, width, height } = target.workArea;
  projectorReady = false;
  const win = makeWindow({
    title: `${title} — 投影`, autoHideMenuBar: true,
    width: Math.min(width, 800), height: Math.min(height, 600),
    x: x + Math.max(0, Math.round((width - 800) / 2)), y: y + Math.max(0, Math.round((height - 600) / 2)),
  }, true);
  projector = win;
  if (!isMac) win.removeMenu();
  const fullscreenState = () => {
    win.webContents.send('projection:fullscreen-state', win.isFullScreen());
  };
  win.on('enter-full-screen', fullscreenState);
  win.on('leave-full-screen', fullscreenState);
  win.once('ready-to-show', () => {
    win.showInactive();
    if (display) win.setFullScreen(true);
    awake = powerSaveBlocker.start('prevent-display-sleep');
  });
  win.on('closed', () => {
    projector = null;
    projectorReady = false;
    if (awake !== null) powerSaveBlocker.stop(awake);
    awake = null;
    notifyProjection();
  });
  win.loadFile(html, { hash: 'projector=desktop' }).catch((error) => dialog.showErrorBox(title, error.message));
}

function makeMenu() {
  const file = (id, label, accelerator) => ({ id: `document-${id}`, label, accelerator, click: () => command(id) });
  const view = (id, label, accelerator) => ({ label, accelerator, click: () => command(id) });
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    { label: '文件', submenu: [
      file('new', '新建会议', 'CmdOrCtrl+N'),
      file('open', '打开会议…', 'CmdOrCtrl+O'),
      { type: 'separator' },
      file('import-legacy-tar', '导入旧版归档 (.tar)…'),
      file('import-legacy-dir', '导入旧版数据目录…'),
      { type: 'separator' },
      file('save', '保存', 'CmdOrCtrl+S'),
      file('save-as', '另存为…', 'CmdOrCtrl+Shift+S'),
      { type: 'separator' },
      file('export-record-html', '导出会议记录 (HTML)…'),
      file('export-ballots-csv', '导出表决记录 (CSV)…'),
      { type: 'separator' },
      { label: '关闭窗口', role: 'close' },
    ] },
    { label: '编辑', submenu: [
      { label: '撤销', role: 'undo' }, { label: '重做', role: 'redo' }, { type: 'separator' },
      { label: '剪切', role: 'cut' }, { label: '复制', role: 'copy' }, { label: '粘贴', role: 'paste' },
      { label: '全选', role: 'selectAll' },
    ] },
    { label: '投影', submenu: [
      { label: '打开投影窗口', click: () => openProjection('focus'), accelerator: 'CmdOrCtrl+Shift+P' },
      { label: '选择显示器', submenu: screen.getAllDisplays().map((display, index) => ({
        label: display.label || `显示器 ${index + 1}`,
        click: () => {
          const target = screen.getAllDisplays().find(({ id }) => id === display.id) ?? display;
          openProjection('open', target);
        },
      })) },
      { type: 'separator' },
      view('preview', '预览当前页面'),
      view('publish', '投影当前页面', 'CmdOrCtrl+Enter'),
      view('freeze', '定格或恢复', 'CmdOrCtrl+Shift+F'),
      view('blackout', '黑屏或恢复', 'CmdOrCtrl+Shift+B'),
      view('clear-projection', '清除投影'),
    ] },
    ...(isMac ? [{ role: 'windowMenu' }] : []),
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function controllerHandle(channel, handle) {
  ipcMain.handle(channel, (event, ...args) => {
    if (event.sender !== controller?.webContents || event.senderFrame !== event.sender.mainFrame) return;
    return handle(...args);
  });
}

controllerHandle('document:restore', async () => {
  try { return await documents.restore(); } catch (error) { return { error: error.message }; }
});
controllerHandle('document:recover', async (snapshot, dirty) => {
  await documents.saveRecovery(snapshot, dirty);
  documentTitle(snapshot.meeting, dirty);
});
controllerHandle('document:save', async (snapshot, saveAs) => {
  let path = documents.path;
  if (saveAs || !path) {
    const name = sanitizeFilename(snapshot.meeting.title);
    ({ filePath: path } = await dialog.showSaveDialog(controller, {
      title: '保存会议', defaultPath: documents.path ?? `${name}.clmeeting`, filters: [documentFilter],
    }));
    if (!path) return null;
    if (!/\.clmeeting$/i.test(path)) path += '.clmeeting';
  }
  return documents.save(snapshot, path);
});
controllerHandle('document:open', async (path) => {
  if (!path) {
    const { filePaths } = await dialog.showOpenDialog(controller, {
      title: '打开会议', filters: [documentFilter, { name: '本地版 JSON', extensions: ['json'] }],
      properties: ['openFile'],
    });
    [path] = filePaths;
  }
  return path ? documents.open(path) : null;
});
controllerHandle('document:clear', () => { documents.path = null; });
controllerHandle('document:confirm-replace', async () => {
  const result = await dialog.showMessageBox(controller, {
    type: 'question', title: title, message: '将当前会议的更改保存到文件？',
    buttons: ['保存', '不保存', '取消'], defaultId: 0, cancelId: 2, noLink: true,
  });
  return ['save', 'discard', 'cancel'][result.response];
});
controllerHandle('document:put-attachment', (bytes) => documents.putAttachment(validateAttachmentBytes(bytes)));
controllerHandle('document:read-attachment', (id) => documents.readAttachment(id));
controllerHandle('document:export-attachment', async (id, name) => {
  const sourcePath = documents.attachmentPath(id);
  await access(sourcePath);
  const safeName = sanitizeFilename(typeof name === 'string' ? name : '附件', '附件');
  const ext = extname(safeName).slice(1).toLowerCase();
  const { canceled, filePath } = await dialog.showSaveDialog(controller, {
    title: '保存资料原文件',
    defaultPath: safeName,
    ...(ext && /^[a-z0-9]{1,10}$/.test(ext) ? { filters: [{ name: `${ext.toUpperCase()} 文件`, extensions: [ext] }] } : {}),
  });
  if (canceled || !filePath) return false;
  await copyFile(sourcePath, filePath);
  return true;
});
controllerHandle('document:export-text', async (name, contents, kind) => {
  if (typeof contents !== 'string' || (kind !== 'html' && kind !== 'csv')) {
    throw new Error('不支持的导出文件类型。');
  }
  const ext = kind;
  const fallback = kind === 'html' ? '会议记录.html' : '表决记录.csv';
  const safeName = sanitizeFilename(typeof name === 'string' ? name : fallback, fallback);
  const defaultPath = safeName.toLowerCase().endsWith(`.${ext}`) ? safeName : `${safeName}.${ext}`;
  const filter = kind === 'html'
    ? { name: 'HTML 会议记录', extensions: ['html'] }
    : { name: 'CSV 表决记录', extensions: ['csv'] };
  const { canceled, filePath } = await dialog.showSaveDialog(controller, {
    title: kind === 'html' ? '导出会议记录' : '导出表决记录',
    defaultPath,
    filters: [filter],
  });
  if (canceled || !filePath) return false;
  const finalPath = filePath.toLowerCase().endsWith(`.${ext}`) ? filePath : `${filePath}.${ext}`;
  await writeFile(finalPath, contents, 'utf8');
  return true;
});
controllerHandle('document:import-legacy', async (kind) => {
  const isDir = kind === 'dir';
  const { canceled, filePaths } = await dialog.showOpenDialog(controller, {
    title: isDir ? '选择旧版 Console Lite 数据目录（storage）' : '选择旧版 Console Lite 导出归档 (.tar)',
    properties: [isDir ? 'openDirectory' : 'openFile'],
    ...(!isDir ? { filters: [{ name: '旧版 TAR 归档', extensions: ['tar', 'tgz', 'gz'] }] } : {}),
  });
  if (canceled || !filePaths.length) return null;
  const [sourcePath] = filePaths;
  // 仅读取并解析一次旧版归档/目录，避免大归档双次解析。
  const conferences = await documents.readLegacyConferences(sourcePath);
  let chosen = conferences[0];
  if (conferences.length > 1) {
    const shown = conferences.slice(0, 8);
    const buttons = [...shown.map((c) => c.name), '取消'];
    const lines = shown.map((c) => `${c.name}（${c.seatCount ?? c.seats.length} 席 · ${c.timers.length} 计时 · ${c.speakerLists.length} 名单 · ${c.files.length} 资料）`);
    if (conferences.length > shown.length) {
      lines.push(`另有 ${conferences.length - shown.length} 个委员会未列出，可使用命令行 npm run import:legacy 批量导出。`);
    }
    const { response } = await dialog.showMessageBox(controller, {
      type: 'question',
      title,
      message: '选择要导入的旧版委员会',
      detail: lines.join('\n'),
      buttons,
      defaultId: 0,
      cancelId: buttons.length - 1,
      noLink: true,
    });
    if (response === buttons.length - 1) return null;
    chosen = shown[response];
  }
  return documents.importLegacyConference(chosen);
});

ipcMain.on('projection:open', (event, action) => {
  if (event.sender === controller?.webContents && event.senderFrame === event.sender.mainFrame) openProjection(action);
});
ipcMain.on('projection:publish', (event, scene) => {
  if (event.sender !== controller?.webContents || event.senderFrame !== event.sender.mainFrame) return;
  if (scene?.kind === 'markdown-scroll') {
    const ratio = typeof scene.scrollRatio === 'number' && Number.isFinite(scene.scrollRatio)
      ? Math.max(0, Math.min(1, scene.scrollRatio))
      : null;
    if (ratio !== null && onAir?.mode === 'files' && onAir.file?.kind === 'markdown'
        && Boolean(onAir.file.key) && onAir.file.key === scene.key
        && (onAir.file.version ?? 1) === (scene.version ?? 1)) {
      const patch = { kind: 'markdown-scroll', key: scene.key, version: scene.version ?? 1, scrollRatio: ratio };
      onAir = { ...onAir, file: { ...onAir.file, scrollRatio: ratio } };
      if (projectorReady) projector?.webContents.send('projection:frame', patch);
    }
    return;
  }
  onAir = scene;
  sendProjection();
});
ipcMain.on('projection:ready', (event) => {
  if (event.sender !== projector?.webContents || event.senderFrame !== event.sender.mainFrame) return;
  projectorReady = true;
  sendProjection();
  notifyProjection();
  event.sender.send('projection:fullscreen-state', projector.isFullScreen());
});
ipcMain.on('projection:fullscreen', (event) => {
  if (event.sender === projector?.webContents && event.senderFrame === event.sender.mainFrame) {
    projector.setFullScreen(!projector.isFullScreen());
  }
});
ipcMain.on('controller:ready', (event) => {
  if (event.sender !== controller?.webContents || event.senderFrame !== event.sender.mainFrame) return;
  loaded = true;
  notifyProjection();
  if (launchPath) dispatchOpen();
  else if (pendingMenuAction) command(pendingMenuAction);
  pendingMenuAction = null;
});
ipcMain.on('controller:close-ready', async (event, success) => {
  if (event.sender !== controller?.webContents || event.senderFrame !== event.sender.mainFrame || !closing) return;
  clearCloseTimer();
  closing = false;
  const win = controller;
  if (!win || win.isDestroyed()) return;
  if (!success) {
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning', message: '无法保存恢复副本。', detail: '可返回主席台，将会议另存到其他位置。',
      buttons: ['返回', '退出'], defaultId: 0, cancelId: 0,
    });
    if (win.isDestroyed()) return;
    if (response === 0) {
      quitting = false;
      return;
    }
  }
  canClose = true;
  if (quitting) app.quit();
  else win.close();
});

if (!app.requestSingleInstanceLock()) app.quit();
else {
  let quitCancelled = false;
  let flushedCleanup = null;
  let flushingCleanup = false;
  app.on('open-file', (event, path) => {
    event.preventDefault();
    quitCancelled = true;
    launchPath = path;
    if (!controller && documents) createController();
    dispatchOpen();
  });
  app.on('second-instance', (_event, argv) => {
    quitCancelled = true;
    launchPath = documentArgument(argv.slice(1));
    if (!controller) createController();
    controller.restore();
    controller.focus();
    dispatchOpen();
  });
  app.whenReady().then(() => {
    documents = new Documents(join(app.getPath('userData'), 'local-edition'));
    makeMenu();
    screen.on('display-added', makeMenu);
    screen.on('display-removed', makeMenu);
    screen.on('display-metrics-changed', makeMenu);
    createController();
  });
  app.on('activate', () => {
    if (!controller) {
      quitCancelled = true;
      createController();
    }
  });
  app.on('before-quit', (event) => {
    if (!controller || !loaded || canClose || controller.webContents.isCrashed()) return;
    event.preventDefault();
    quitting = true;
    controller.close();
  });
  app.on('will-quit', (event) => {
    const pending = documents?.flushCleanup();
    if (!pending || pending === flushedCleanup) return;
    event.preventDefault();
    quitCancelled = false;
    if (flushingCleanup) return;
    flushingCleanup = true;
    let timer;
    const timeout = new Promise((done) => {
      timer = setTimeout(done, 2000);
    });
    Promise.race([pending.catch(() => {}), timeout]).finally(() => {
      clearTimeout(timer);
      flushedCleanup = pending;
      flushingCleanup = false;
      if (!quitCancelled) app.quit();
    });
  });
  app.on('window-all-closed', () => { if (!isMac) app.quit(); });
}
