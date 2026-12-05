import path from 'node:path';
import {
  app,
  type BaseWindow,
  BrowserWindow,
  globalShortcut,
  Menu,
  nativeImage,
  protocol,
  screen,
  shell,
} from 'electron';
import started from 'electron-squirrel-startup';
import { IPC_STREAM } from '../shared/ipc-channels';
import { parseStroke, resolveKeymap, strokeAccelerator } from '../shared/keymap';
import type { BifrostConfig } from '../shared/types';
import { loadConfig, saveConfig } from './config';
import { subscribe } from './event-sink';
import { startInstance, stopInstance } from './instance';
import { connectMachinesInUse, linkInstances } from './instance-link';
import { ensureHooks } from './integration-installer';
import { registerIpcHandlers } from './ipc-handlers';
import { initNotificationService } from './notification-service';
import { relayStation } from './radio-relay';
import { startPolling } from './slack-service';

if (started) {
  app.quit();
}

app.name = 'Bifrost';

// The radio's stream reaches the window under its own scheme, which a media element may stream and measure.
const RADIO_SCHEME = 'bifrost-radio';
protocol.registerSchemesAsPrivileged([
  { scheme: RADIO_SCHEME, privileges: { standard: true, secure: true, stream: true, corsEnabled: true } },
]);

let mainWindow: BrowserWindow | null = null;

function setZoom(win: BaseWindow | undefined, zoom: (current: number) => number): void {
  if (!(win instanceof BrowserWindow)) return;
  const level = zoom(win.webContents.getZoomLevel());
  win.webContents.setZoomLevel(level);
  win.webContents.send('zoom-changed', Math.round(100 * 1.2 ** level));
  const config = loadConfig();
  config.zoomLevel = level;
  saveConfig(config);
}

const MIN_WIDTH = 800;
const MIN_HEIGHT = 600;
/** How much of the window a display must cover for the position to be reachable. */
const ON_SCREEN_MARGIN = 100;

type WindowBounds = NonNullable<BifrostConfig['windowBounds']>;

/**
 * Saved bounds survive a display being unplugged or rearranged, so they are
 * only reused while some display still shows enough of the window to grab.
 */
function reachable(bounds: WindowBounds | undefined): WindowBounds | undefined {
  if (!bounds) return undefined;
  const visible = screen.getAllDisplays().some(({ workArea: a }) => {
    const overlapX = Math.min(bounds.x + bounds.width, a.x + a.width) - Math.max(bounds.x, a.x);
    const overlapY = Math.min(bounds.y + bounds.height, a.y + a.height) - Math.max(bounds.y, a.y);
    return overlapX >= ON_SCREEN_MARGIN && overlapY >= ON_SCREEN_MARGIN;
  });
  if (!visible) return undefined;
  return { ...bounds, width: Math.max(bounds.width, MIN_WIDTH), height: Math.max(bounds.height, MIN_HEIGHT) };
}

let boundsTimer: ReturnType<typeof setTimeout> | null = null;

function rememberBounds(win: BrowserWindow): void {
  if (win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return;
  const config = loadConfig();
  // getNormalBounds is the un-maximized rectangle, so restoring down after a
  // restart puts the window back where it was before it was maximized.
  config.windowBounds = win.getNormalBounds();
  config.windowMaximized = win.isMaximized();
  saveConfig(config);
}

function rememberBoundsSoon(win: BrowserWindow): void {
  if (boundsTimer) clearTimeout(boundsTimer);
  boundsTimer = setTimeout(() => {
    boundsTimer = null;
    rememberBounds(win);
  }, 500);
}

const createWindow = () => {
  const saved = loadConfig();
  const bounds = reachable(saved.windowBounds);
  mainWindow = new BrowserWindow({
    ...(bounds ?? { width: 1200, height: 800 }),
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    backgroundColor: '#282a36',
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset' as const } : { autoHideMenuBar: true }),
    icon: path.join(__dirname, '../../assets/icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // The radio resumes on its own at start when it was playing.
      autoplayPolicy: 'no-user-gesture-required',
    },
  });

  // Open external links in the system browser instead of Electron windows
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url).catch(() => {
      /* ignore */
    });
    return { action: 'deny' };
  });

  if (saved.windowMaximized) mainWindow.maximize();

  const win = mainWindow;
  win.on('resized', () => rememberBoundsSoon(win));
  win.on('moved', () => rememberBoundsSoon(win));
  win.on('maximize', () => rememberBounds(win));
  win.on('unmaximize', () => rememberBounds(win));
  win.on('close', () => rememberBounds(win));

  // Restore saved zoom level
  if (saved.zoomLevel) mainWindow.webContents.setZoomLevel(saved.zoomLevel);

  if (MAIN_WINDOW_VITE_DEV_SERVER_URL) {
    mainWindow.loadURL(MAIN_WINDOW_VITE_DEV_SERVER_URL);
  } else {
    mainWindow.loadFile(path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`));
  }
};

let lastQuitAttempt = 0;
const DOUBLE_TAP_MS = 500;

function buildMenu() {
  const sendAction = (action: string) => {
    mainWindow?.webContents.send(IPC_STREAM.MENU_ACTION, action);
  };

  const config = loadConfig();
  const keymap = resolveKeymap(config.keybindings);
  const isMac = process.platform === 'darwin';
  // Shortcuts are written as on macOS. strokeOfEvent says what Cmd is elsewhere.
  const accel = (shortcut: string) => strokeAccelerator(parseStroke(shortcut), isMac);
  const accelFor = (actionId: string): string | undefined => {
    const binding = keymap.find((b) => b.actionId === actionId);
    // A chord of several strokes has no accelerator to show.
    return binding?.strokes.length === 1 ? strokeAccelerator(binding.strokes[0], isMac) : undefined;
  };
  const quitItem: Electron.MenuItemConstructorOptions = {
    label: 'Quit Bifrost',
    accelerator: accel('Cmd+Q'),
    click: () => {
      const now = Date.now();
      if (now - lastQuitAttempt < DOUBLE_TAP_MS) {
        app.quit();
      } else {
        lastQuitAttempt = now;
        mainWindow?.webContents.send(IPC_STREAM.MENU_ACTION, 'quit-confirm');
      }
    },
  };
  // Off macOS the Edit and Window roles would claim Ctrl+C, Ctrl+V, Ctrl+W and
  // the like from terminal programs. Text fields handle the editing keys
  // themselves, and terminals copy and paste on Ctrl+Shift+C and V.
  const roleAccelerators = isMac ? {} : { registerAccelerator: false };
  const template: Electron.MenuItemConstructorOptions[] = [
    // App menu (macOS only)
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: 'about' as const },
              { type: 'separator' as const },
              { role: 'hide' as const, registerAccelerator: false },
              { role: 'hideOthers' as const },
              { role: 'unhide' as const },
              { type: 'separator' as const },
              quitItem,
            ],
          },
        ]
      : []),
    // File
    {
      label: 'File',
      submenu: [
        {
          label: 'New Task',
          accelerator: accelFor('task.new'),
          registerAccelerator: false,
          click: () => sendAction('new-task'),
        },
        {
          label: 'Close Pane',
          accelerator: accelFor('task.close'),
          registerAccelerator: false,
          click: () => sendAction('close-pane'),
        },
        {
          label: 'Archive Task',
          accelerator: accelFor('task.archive'),
          registerAccelerator: false,
          click: () => sendAction('archive-task'),
        },
        ...(isMac ? [] : [{ type: 'separator' as const }, quitItem]),
      ],
    },
    // Edit
    {
      label: 'Edit',
      submenu: [
        { role: 'undo', ...roleAccelerators },
        { role: 'redo', ...roleAccelerators },
        { type: 'separator' },
        { role: 'cut', ...roleAccelerators },
        { role: 'copy', ...roleAccelerators },
        { role: 'paste', ...roleAccelerators },
        { role: 'selectAll', ...roleAccelerators },
      ],
    },
    // View
    {
      label: 'View',
      submenu: [
        {
          label: 'Toggle Dev Terminal',
          accelerator: accelFor('view.devTerminal'),
          registerAccelerator: false,
          click: () => sendAction('toggle-dev-terminal'),
        },
        { type: 'separator' },
        {
          label: 'Diff',
          accelerator: accelFor('view.diff'),
          registerAccelerator: false,
          click: () => sendAction('diff'),
        },
        {
          label: 'Task History',
          accelerator: accelFor('view.history'),
          registerAccelerator: false,
          click: () => sendAction('task-history'),
        },
        {
          label: 'Repositories',
          accelerator: accelFor('view.repos'),
          registerAccelerator: false,
          click: () => sendAction('repositories'),
        },
        { type: 'separator' },
        {
          label: 'Open in IDE',
          accelerator: accelFor('action.openIde'),
          registerAccelerator: false,
          click: () => sendAction('open-in-ide'),
        },
        { type: 'separator' },
        {
          label: 'Zoom In',
          accelerator: accel('Cmd+Shift+='),
          click: (_mi, win) => setZoom(win, (level) => level + 0.5),
        },
        {
          label: 'Zoom Out',
          accelerator: accel('Cmd+Shift+-'),
          click: (_mi, win) => setZoom(win, (level) => level - 0.5),
        },
        {
          label: 'Reset Zoom',
          accelerator: accel('Cmd+0'),
          click: (_mi, win) => setZoom(win, () => 0),
        },
        { type: 'separator' },
        { role: 'toggleDevTools' },
      ],
    },
    // Window
    {
      label: 'Window',
      submenu: [
        { role: 'minimize', ...roleAccelerators },
        { role: 'zoom' },
        ...(isMac ? [{ type: 'separator' as const }, { role: 'front' as const }] : []),
      ],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.on('ready', async () => {
  // Set dock icon on macOS (needed during development)
  if (process.platform === 'darwin' && app.dock) {
    const iconPath = path.join(__dirname, '../../assets/icon.png');
    app.dock.setIcon(nativeImage.createFromPath(iconPath));
  }

  buildMenu();
  // bifrost-radio://station/<n> plays the nth station of the channels file.
  protocol.handle(RADIO_SCHEME, (request) => {
    const file = loadConfig().radio?.channelsFile;
    const index = Number(new URL(request.url).pathname.slice(1));
    if (!file || !Number.isInteger(index)) return new Response('No such station', { status: 404 });
    return relayStation(file, index, (title) => mainWindow?.webContents.send(IPC_STREAM.RADIO_TITLE, title));
  });
  createWindow();
  // Read at each send, so a window created again on activate gets the events.
  subscribe((channel, args) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, ...args);
  });

  // Ensure plugin hooks are in the path Claude actually loads from
  ensureHooks();

  await startInstance();
  linkInstances();
  connectMachinesInUse();

  if (mainWindow) {
    registerIpcHandlers(mainWindow);
    initNotificationService(mainWindow);
    startPolling(mainWindow);
  }

  globalShortcut.register(strokeAccelerator(parseStroke('Cmd+Shift+B'), process.platform === 'darwin'), () => {
    if (mainWindow) {
      mainWindow.show();
      mainWindow.focus();
    }
  });
});

app.on('before-quit', async () => {
  await stopInstance();
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});

export { mainWindow };
