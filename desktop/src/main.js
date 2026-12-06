'use strict';

const path = require('path');
const fs = require('fs');
const {
  app,
  BrowserWindow,
  ipcMain,
  screen,
  Tray,
  Menu,
  nativeImage,
} = require('electron');
const { collectAll } = require('./collectors/aggregator');

// Disable GPU compositing for transparent frameless overlay on Windows
// to avoid GPU process 0xC0000005 crashes on certain display drivers.
app.disableHardwareAcceleration();

const COLLAPSED_W = 456;
const COLLAPSED_H = 56;
const EXPANDED_W = 564;
const EXPANDED_H = 776;
const TOP_MARGIN = 6;

let mainWindow = null;
let tray = null;
let isExpanded = true;
let isPinned = false;
let anchorCenterX = null;
let refreshTimer = null;
let cachedSnapshot = null;

// Single-instance guard
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      createWindow();
      return;
    }
    if (!mainWindow.isVisible()) mainWindow.show();
    setIslandState({ expanded: true, pinned: isPinned });
    mainWindow.focus();
  });
}

function getWorkArea() {
  const display = screen.getPrimaryDisplay();
  return display.workArea || display.bounds;
}

function computeBounds(expanded) {
  const area = getWorkArea();
  const w = expanded ? EXPANDED_W : COLLAPSED_W;
  const h = expanded ? EXPANDED_H : COLLAPSED_H;

  if (anchorCenterX === null) {
    anchorCenterX = area.x + Math.round(area.width / 2);
  }

  let x = Math.round(anchorCenterX - w / 2);
  const minX = area.x + 8;
  const maxX = area.x + area.width - w - 8;
  if (x < minX) x = minX;
  if (x > maxX) x = maxX;

  const y = area.y + TOP_MARGIN;
  return { x, y, width: w, height: h };
}

function setIslandState({ expanded, pinned }) {
  if (typeof expanded === 'boolean') isExpanded = expanded;
  if (typeof pinned === 'boolean') isPinned = pinned;
  if (!mainWindow || mainWindow.isDestroyed()) return { expanded: isExpanded, pinned: isPinned };

  const bounds = computeBounds(isExpanded);
  mainWindow.setBounds(bounds, false);
  mainWindow.setAlwaysOnTop(true, 'floating');
  mainWindow.webContents.send('island:state-sync', {
    expanded: isExpanded,
    pinned: isPinned,
  });
  updateTrayMenu();
  return { expanded: isExpanded, pinned: isPinned };
}

async function refreshAndBroadcast() {
  try {
    cachedSnapshot = await collectAll();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('usage:update', cachedSnapshot);
    }
    return cachedSnapshot;
  } catch (err) {
    console.error('[AgentPulse] collect error:', err);
    return cachedSnapshot;
  }
}

function getAppIconPath(ext) {
  const candidates = [
    path.join(__dirname, '..', 'assets', `icon.${ext}`),
    path.join(process.resourcesPath || '', 'app', 'assets', `icon.${ext}`),
    path.join(process.resourcesPath || '', 'assets', `icon.${ext}`),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function createWindow() {
  const bounds = computeBounds(isExpanded);
  const winIcon = getAppIconPath('png') || getAppIconPath('ico') || undefined;
  mainWindow = new BrowserWindow({
    title: 'AgentPulse',
    icon: winIcon,
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    alwaysOnTop: true,
    skipTaskbar: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    hasShadow: false,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  mainWindow.setAlwaysOnTop(true, 'floating');
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  mainWindow.once('ready-to-show', () => {
    mainWindow.webContents.send('island:state-sync', {
      expanded: isExpanded,
      pinned: isPinned,
    });
    mainWindow.show();
    mainWindow.focus();
    refreshAndBroadcast();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function updateTrayMenu() {
  if (!tray) return;
  const visible = mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible();
  const menu = Menu.buildFromTemplate([
    {
      label: visible ? (isExpanded ? '收起灵动岛' : '展开灵动岛') : '显示灵动岛',
      click: () => {
        if (!mainWindow || mainWindow.isDestroyed()) {
          createWindow();
          return;
        }
        if (!mainWindow.isVisible()) {
          mainWindow.show();
          setIslandState({ expanded: true, pinned: isPinned });
        } else {
          setIslandState({ expanded: !isExpanded, pinned: isPinned });
        }
      },
    },
    {
      label: isPinned ? '取消固定展开' : '固定展开面板',
      click: () => {
        if (!mainWindow || mainWindow.isDestroyed()) {
          isPinned = true;
          isExpanded = true;
          createWindow();
          return;
        }
        if (!mainWindow.isVisible()) mainWindow.show();
        const nextPin = !isPinned;
        setIslandState({ expanded: nextPin ? true : isExpanded, pinned: nextPin });
      },
    },
    { type: 'separator' },
    {
      label: '立即刷新三端用量',
      click: () => refreshAndBroadcast(),
    },
    {
      label: '重置位置到顶部居中',
      click: () => {
        anchorCenterX = null;
        setIslandState({ expanded: isExpanded, pinned: isPinned });
      },
    },
    {
      label: visible ? '隐藏到托盘' : '从托盘恢复',
      click: () => {
        if (!mainWindow || mainWindow.isDestroyed()) {
          createWindow();
          return;
        }
        if (mainWindow.isVisible()) mainWindow.hide();
        else mainWindow.show();
        updateTrayMenu();
      },
    },
    { type: 'separator' },
    {
      label: '退出 AgentPulse',
      click: () => app.quit(),
    },
  ]);
  tray.setContextMenu(menu);
}

function createTray() {
  try {
    const pngPath = getAppIconPath('png');
    const icoPath = getAppIconPath('ico');
    let img = nativeImage.createEmpty();
    if (pngPath) {
      img = nativeImage.createFromPath(pngPath).resize({ width: 32, height: 32 });
    } else if (icoPath) {
      img = nativeImage.createFromPath(icoPath);
    }
    tray = new Tray(img);
    tray.setToolTip('AgentPulse · 三端 AI 用量灵动岛');
    tray.on('click', () => {
      if (!mainWindow || mainWindow.isDestroyed()) {
        createWindow();
        return;
      }
      if (!mainWindow.isVisible()) {
        mainWindow.show();
        setIslandState({ expanded: true, pinned: isPinned });
      } else {
        setIslandState({ expanded: !isExpanded, pinned: isPinned });
      }
    });
    updateTrayMenu();
  } catch (err) {
    console.error('[AgentPulse] tray init warning:', err);
  }
}

app.whenReady().then(() => {
  createWindow();
  createTray();

  ipcMain.handle('usage:get', async () => cachedSnapshot || (await refreshAndBroadcast()));
  ipcMain.handle('usage:refresh', async () => await refreshAndBroadcast());
  ipcMain.handle('island:set-state', (_event, next) => setIslandState(next || {}));

  ipcMain.on('island:drag-x', (_event, deltaX) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const area = getWorkArea();
    if (anchorCenterX === null) {
      anchorCenterX = area.x + Math.round(area.width / 2);
    }
    anchorCenterX += Math.round(Number(deltaX) || 0);
    const w = isExpanded ? EXPANDED_W : COLLAPSED_W;
    const half = Math.round(w / 2);
    anchorCenterX = Math.max(area.x + half + 8, Math.min(area.x + area.width - half - 8, anchorCenterX));
    const bounds = computeBounds(isExpanded);
    mainWindow.setBounds(bounds, false);
  });

  ipcMain.on('island:hide', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      isExpanded = false;
      mainWindow.hide();
      updateTrayMenu();
    }
  });

  ipcMain.on('island:quit', () => app.quit());

  screen.on('display-metrics-changed', () => {
    anchorCenterX = null;
    setIslandState({ expanded: isExpanded, pinned: isPinned });
  });

  refreshTimer = setInterval(() => {
    refreshAndBroadcast();
  }, 20000);
});

app.on('before-quit', () => {
  if (refreshTimer) clearInterval(refreshTimer);
});

app.on('window-all-closed', () => {
  app.quit();
});
