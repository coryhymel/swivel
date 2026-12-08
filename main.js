// Swivel — main process.
// Owns accounts, one persistent session partition per Google account, and one
// WebContentsView per (account, service). The renderer (renderer/) only draws
// the chrome around the content slot and talks to us through preload.js.

const { app, BrowserWindow, WebContentsView, ipcMain, session, shell, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { fileURLToPath } = require('url');

const SERVICES = [
  { id: 'mail', name: 'Gmail', url: 'https://mail.google.com/mail/u/0/' },
  { id: 'calendar', name: 'Calendar', url: 'https://calendar.google.com/calendar/u/0/r' },
  { id: 'drive', name: 'Drive', url: 'https://drive.google.com/drive/u/0/my-drive' },
];
const serviceById = (id) => SERVICES.find((s) => s.id === id);

const PALETTE = ['#1a73e8', '#d93025', '#188038', '#e37400', '#9334e6', '#007b83', '#b31412', '#5f6368'];

// Present as the Chrome build Electron is based on: no Electron/app tokens, and
// the reduced version (156.0.0.0) real Chrome sends instead of the full build.
const CHROME_MAJOR = process.versions.chrome.split('.')[0];
app.userAgentFallback = app.userAgentFallback
  .replace(/\s(?:Electron|swivel|Swivel)\/\S+/g, '')
  .replace(/Chrome\/[\d.]+/, `Chrome/${CHROME_MAJOR}.0.0.0`);

// Google's sign-in rejects embedded browsers ("This browser or app may not be
// secure"). Following Ferdium, pages on accounts.google.com get the same UA
// without a Chrome version once they have loaded. See signInIdentity().
const SIGN_IN_USER_AGENT = app.userAgentFallback.replace(/Chrome\/[\d.]+/, 'Chrome');

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.quit();

// TEMP DIAGNOSTIC (do not commit): SWIVEL_DEBUG_NAV=1 logs every navigation's
// origin + path only (no query/fragment: sign-in URLs carry tokens).
if (process.env.SWIVEL_DEBUG_NAV) {
  const safe = (u) => {
    try {
      const x = new URL(u);
      return x.protocol.startsWith('http') ? `${x.origin}${x.pathname}` : `${x.protocol}…`;
    } catch {
      return '?';
    }
  };
  app.on('web-contents-created', (_e, wc) => {
    const id = wc.id;
    wc.on('did-start-navigation', ({ url, isMainFrame, isSameDocument }) => {
      if (isMainFrame && !isSameDocument) console.log(`[nav ${id}] start    ${safe(url)}`);
    });
    wc.on('did-redirect-navigation', ({ url, isMainFrame }) => {
      if (isMainFrame) console.log(`[nav ${id}] redirect ${safe(url)}`);
    });
    wc.on('did-navigate', (_ev, url, code) => console.log(`[nav ${id}] commit   ${code} ${safe(url)}`));
    wc.on('did-fail-load', (_ev, code, desc, url, isMainFrame) => {
      if (isMainFrame) console.log(`[nav ${id}] FAIL     ${code} ${desc} ${safe(url)}`);
    });
  });
}

// ---------------------------------------------------------------- config ----

const configFile = () => path.join(app.getPath('userData'), 'swivel-config.json');
let config = { accounts: [], active: null, windowBounds: null };

function loadConfig() {
  try {
    config = { ...config, ...JSON.parse(fs.readFileSync(configFile(), 'utf8')) };
  } catch {
    // First run or unreadable config: start empty.
  }
}

function saveConfig() {
  fs.mkdirSync(path.dirname(configFile()), { recursive: true });
  fs.writeFileSync(configFile(), JSON.stringify(config, null, 2));
}

// Optional per-design window options, so a design can change the frame
// without touching this file. See docs/ARCHITECTURE.md.
function loadWindowOptions() {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, 'renderer', 'window.json'), 'utf8'));
  } catch {
    return {};
  }
}

// ----------------------------------------------------------------- state ----

let win = null;
const views = new Map(); // `${accountId}:${serviceId}` -> WebContentsView
const unread = {}; // accountId -> number
const loading = {}; // view key -> boolean
const configuredSessions = new Set(); // accountIds
let overlay = false;
let contentBounds = { x: 0, y: 0, width: 0, height: 0 };

const viewKey = (accountId, serviceId) => `${accountId}:${serviceId}`;
const partitionFor = (accountId) => `persist:account-${accountId}`;
const findAccount = (id) => config.accounts.find((a) => a.id === id);

function snapshot() {
  return {
    accounts: config.accounts,
    services: SERVICES,
    palette: PALETTE,
    active: config.active,
    unread,
    loading,
  };
}

function broadcast() {
  if (win && !win.isDestroyed()) win.webContents.send('swivel:state', snapshot());
}

// ----------------------------------------------------------------- views ----

const isGoogleHost = (host) =>
  host === 'google.com' || host.endsWith('.google.com') || host.endsWith('.googleusercontent.com');

// Beyond Identity, the passwordless IdP some Workspace domains federate to.
const isBeyondIdentityHost = (host) =>
  ['byndid.com', 'beyondidentity.com'].some((domain) => host === domain || host.endsWith(`.${domain}`));

// Desktop authenticator apps a sign-in page may hand off to through a URL
// scheme, and the hosts allowed to do it. Everything else that tries to open
// an external app is refused.
const AUTHENTICATOR_SCHEMES = {
  'beyond-identity-endpoint:': isBeyondIdentityHost,
};

function schemeOf(url) {
  try {
    return new URL(url).protocol;
  } catch {
    return '';
  }
}

// True when the page at `fromUrl` may open `targetUrl` in a desktop authenticator.
function opensAuthenticator(targetUrl, fromUrl) {
  const rule = AUTHENTICATOR_SCHEMES[schemeOf(targetUrl)];
  return Boolean(rule && fromUrl && fromUrl.startsWith('https://') && rule(hostOf(fromUrl)));
}

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

// Gmail wraps outbound links in https://www.google.com/url?q=<target>,
// sometimes more than once.
function unwrapGoogleRedirect(url) {
  for (let i = 0; i < 5; i++) {
    let inner = null;
    try {
      const u = new URL(url);
      if (isGoogleHost(u.hostname) && u.pathname === '/url') inner = u.searchParams.get('q') || u.searchParams.get('url');
    } catch {}
    if (!inner) break;
    url = inner;
  }
  return url;
}

// Which pop-ups stay in a Swivel window. From Gmail and Calendar that's only
// the app itself and sign-in: every link (Meet and Docs included) goes to the
// default browser. Drive keeps Google pages (Docs) in Swivel, signed in to the
// account.
const IN_APP_HOSTS = {
  mail: ['mail.google.com', 'accounts.google.com'],
  calendar: ['calendar.google.com', 'accounts.google.com'],
};

function staysInApp(url, serviceId) {
  if (url === 'about:blank') return true;
  const host = hostOf(url);
  const hosts = IN_APP_HOSTS[serviceId];
  return hosts ? hosts.includes(host) : isGoogleHost(host);
}

function configureSession(accountId) {
  if (configuredSessions.has(accountId)) return;
  configuredSessions.add(accountId);
  const ses = session.fromPartition(partitionFor(accountId));
  ses.setUserAgent(app.userAgentFallback);
  // Electron grants every permission by default. Only Google's own pages get
  // the few they need, and only Meet gets the camera and microphone.
  ses.setPermissionRequestHandler((_wc, permission, callback, details) => {
    const allowed =
      permission === 'openExternal'
        ? opensAuthenticator(details.externalURL, details.requestingUrl)
        : permitted(permission, details.requestingUrl);
    if (!allowed) logDenied(permission, details);
    callback(allowed);
  });
  ses.setPermissionCheckHandler((_wc, permission, requestingOrigin) => permitted(permission, requestingOrigin));
}

const PERMISSIONS = {
  notifications: isGoogleHost,
  'clipboard-sanitized-write': isGoogleHost,
  'clipboard-read': isGoogleHost,
  fullscreen: isGoogleHost,
  media: (host) => host === 'meet.google.com',
  // The Beyond Identity sign-in page talks to its desktop Authenticator on
  // 127.0.0.1. Electron 45 doesn't gate loopback behind Local Network Access
  // yet (checked 2026-11); these keep it working once it does. Loopback only:
  // no page gets the wider local network.
  'loopback-network': isBeyondIdentityHost,
  'local-network-access': isBeyondIdentityHost,
};

function permitted(permission, url) {
  const rule = PERMISSIONS[permission];
  return Boolean(rule && url && url.startsWith('https://') && rule(hostOf(url)));
}

// Sign-in URLs carry tokens, so log only the origin (and, for openExternal,
// only the scheme of the target).
function logDenied(permission, details) {
  let origin = '';
  try {
    origin = new URL(details.requestingUrl).origin;
  } catch {}
  const target = permission === 'openExternal' ? ` -> ${schemeOf(details.externalURL) || '?'}` : '';
  console.warn(`Swivel denied ${permission} for ${origin || '?'}${target}`);
}

function attachShortcuts(webContents) {
  webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const action = shortcutFor(input);
    if (!action) return;
    event.preventDefault();
    runShortcut(action);
  });
}

// Switch the UA only after a main-frame navigation has committed (did-navigate).
// Changing it while a navigation or redirect is pending makes Electron restart
// that navigation, which loops redirects and breaks form POSTs (e.g. SAML).
function signInIdentity(wc) {
  wc.on('did-navigate', (_e, url) => {
    const ua = url.startsWith('https://accounts.google.com') ? SIGN_IN_USER_AGENT : app.userAgentFallback;
    if (wc.getUserAgent() !== ua) wc.setUserAgent(ua);
  });
}

// Pop-ups the service keeps (see staysInApp) open in a Swivel window signed in
// to the same account; anything else goes to the default browser. Applied to
// every level of pop-up, not just the first.
function guardPopups(wc, accountId, serviceId) {
  wc.setWindowOpenHandler(({ url }) => {
    const target = unwrapGoogleRedirect(url);
    if (staysInApp(target, serviceId)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          autoHideMenuBar: true,
          webPreferences: { partition: partitionFor(accountId), sandbox: true, contextIsolation: true },
        },
      };
    }
    if (/^https?:|^mailto:/.test(target) || opensAuthenticator(target, wc.getURL())) shell.openExternal(target);
    return { action: 'deny' };
  });

  wc.on('did-create-window', (child) => {
    attachShortcuts(child.webContents);
    signInIdentity(child.webContents);
    guardPopups(child.webContents, accountId, serviceId);
    // Gmail opens some links as a blank pop-up and points it at the link
    // afterwards. Hand those to the default browser as soon as they start
    // loading. (Server redirects aren't checked: sign-in and attachments
    // redirect through other hosts as part of Google's own flows.)
    child.webContents.on('did-start-navigation', ({ url, isMainFrame, isSameDocument }) => {
      if (!isMainFrame || isSameDocument) return;
      const target = unwrapGoogleRedirect(url);
      // An authenticator hand-off is left to the session's openExternal check.
      if (!staysInApp(target, serviceId) && /^https?:/.test(target)) {
        shell.openExternal(target);
        child.close();
      }
    });
  });
}

function wireWebContents(wc, accountId, serviceId) {
  attachShortcuts(wc);
  signInIdentity(wc);
  guardPopups(wc, accountId, serviceId);

  if (serviceId === 'mail') {
    wc.on('page-title-updated', (_e, title) => {
      // "Inbox (12) - someone@example.com - Gmail"
      const count = /\((\d[\d,]*)\)/.exec(title);
      unread[accountId] = count ? Number(count[1].replace(/,/g, '')) : 0;
      const email = / - ([^\s]+@[^\s]+) - Gmail/.exec(title);
      const account = findAccount(accountId);
      if (email && account && account.email !== email[1]) {
        account.email = email[1];
        saveConfig();
      }
      broadcast();
    });
  }

  const key = viewKey(accountId, serviceId);
  wc.on('did-start-loading', () => {
    loading[key] = true;
    broadcast();
  });
  wc.on('did-stop-loading', () => {
    loading[key] = false;
    broadcast();
  });
}

function getView(accountId, serviceId) {
  const key = viewKey(accountId, serviceId);
  if (views.has(key)) return views.get(key);
  configureSession(accountId);
  const view = new WebContentsView({
    webPreferences: { partition: partitionFor(accountId), sandbox: true, contextIsolation: true },
  });
  view.setBackgroundColor('#ffffff');
  view.setVisible(false);
  win.contentView.addChildView(view);
  wireWebContents(view.webContents, accountId, serviceId);
  view.webContents.loadURL(serviceById(serviceId).url);
  views.set(key, view);
  return view;
}

function activeView() {
  const a = config.active;
  return a ? views.get(viewKey(a.accountId, a.service)) : null;
}

function layoutViews() {
  const current = activeView();
  for (const view of views.values()) {
    const visible = view === current && !overlay && contentBounds.width > 0 && contentBounds.height > 0;
    if (visible) view.setBounds(contentBounds);
    view.setVisible(visible);
  }
}

function show(accountId, serviceId) {
  if (!findAccount(accountId) || !serviceById(serviceId)) return;
  getView(accountId, serviceId);
  config.active = { accountId, service: serviceId };
  saveConfig();
  layoutViews();
  broadcast();
}

function destroyAccountViews(accountId) {
  for (const service of SERVICES) {
    const key = viewKey(accountId, service.id);
    const view = views.get(key);
    if (!view) continue;
    win.contentView.removeChildView(view);
    view.webContents.close();
    views.delete(key);
    delete loading[key];
  }
}

// ------------------------------------------------------------- shortcuts ----

// Returns an action name for the key press, or null to let it through.
function shortcutFor(input) {
  const ctrl = input.control || input.meta;
  const key = input.key;
  if (ctrl && !input.alt && !input.shift && /^[1-9]$/.test(key)) return `account:${Number(key) - 1}`;
  if (input.alt && !ctrl && !input.shift && /^[1-3]$/.test(key)) return `service:${SERVICES[Number(key) - 1].id}`;
  if (ctrl && key === 'Tab') return input.shift ? 'account:prev' : 'account:next';
  if (ctrl && input.shift && key.toLowerCase() === 'k') return 'palette';
  if (key === 'F5' || (ctrl && !input.shift && key.toLowerCase() === 'r')) return 'reload';
  if (input.alt && key === 'ArrowLeft') return 'back';
  if (input.alt && key === 'ArrowRight') return 'forward';
  if (key === 'F12') return 'devtools';
  return null;
}

function runShortcut(action) {
  const accounts = config.accounts;
  const active = config.active;
  const service = active ? active.service : 'mail';
  const index = active ? accounts.findIndex((a) => a.id === active.accountId) : -1;

  if (action.startsWith('account:') && accounts.length) {
    const arg = action.slice('account:'.length);
    let next = index;
    if (arg === 'next') next = (index + 1) % accounts.length;
    else if (arg === 'prev') next = (index - 1 + accounts.length) % accounts.length;
    else next = Number(arg);
    if (accounts[next]) show(accounts[next].id, service);
  } else if (action.startsWith('service:') && active) {
    show(active.accountId, action.slice('service:'.length));
  } else if (action === 'reload') {
    activeView()?.webContents.reload();
  } else if (action === 'back') {
    activeView()?.webContents.navigationHistory.goBack();
  } else if (action === 'forward') {
    activeView()?.webContents.navigationHistory.goForward();
  } else if (action === 'devtools') {
    win.webContents.toggleDevTools();
  }
  // Every shortcut is also forwarded so the design can react (e.g. the palette).
  if (win && !win.isDestroyed()) win.webContents.send('swivel:shortcut', action);
}

// ------------------------------------------------------------------- IPC ----

// Only Swivel's own UI may use these channels: the top frame of the app window,
// showing renderer/index.html. (Google pages have no preload, so they can't
// reach IPC at all; this guards against the window ever showing anything else.)
const RENDERER_PATH = path.join(__dirname, 'renderer', 'index.html').toLowerCase();

function fromSwivelUi(event) {
  const frame = event.senderFrame;
  if (!win || event.sender !== win.webContents || !frame || frame !== win.webContents.mainFrame) return false;
  try {
    return fileURLToPath(frame.url.split(/[?#]/)[0]).toLowerCase() === RENDERER_PATH;
  } catch {
    return false;
  }
}

function handle(channel, fn) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!fromSwivelUi(event)) throw new Error(`Rejected ${channel} from untrusted sender`);
    return fn(event, ...args);
  });
}

function listen(channel, fn) {
  ipcMain.on(channel, (event, ...args) => {
    if (fromSwivelUi(event)) fn(event, ...args);
  });
}

const isColor = (value) => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);
const cleanLabel = (value) => (typeof value === 'string' ? value.trim().slice(0, 40) : '');

handle('swivel:getState', () => snapshot());

handle('swivel:show', (_e, accountId, serviceId) => show(accountId, serviceId));

handle('swivel:addAccount', (_e, { label, color } = {}) => {
  const account = {
    id: crypto.randomUUID(),
    label: cleanLabel(label) || `Account ${config.accounts.length + 1}`,
    email: null,
    color: isColor(color) ? color : PALETTE[config.accounts.length % PALETTE.length],
  };
  config.accounts.push(account);
  saveConfig();
  show(account.id, 'mail');
  return account;
});

handle('swivel:updateAccount', (_e, id, patch = {}) => {
  const account = findAccount(id);
  if (!account) return null;
  if (cleanLabel(patch.label)) account.label = cleanLabel(patch.label);
  if (isColor(patch.color)) account.color = patch.color;
  saveConfig();
  broadcast();
  return account;
});

handle('swivel:removeAccount', async (_e, id) => {
  if (!findAccount(id)) return;
  destroyAccountViews(id);
  delete unread[id];
  config.accounts = config.accounts.filter((a) => a.id !== id);
  if (config.active?.accountId === id) {
    config.active = config.accounts.length ? { accountId: config.accounts[0].id, service: 'mail' } : null;
  }
  saveConfig();
  await session.fromPartition(partitionFor(id)).clearStorageData();
  if (config.active) show(config.active.accountId, config.active.service);
  else {
    layoutViews();
    broadcast();
  }
});

handle('swivel:reorderAccounts', (_e, ids) => {
  if (!Array.isArray(ids)) return;
  const byId = new Map(config.accounts.map((a) => [a.id, a]));
  const ordered = ids.map((id) => byId.get(id)).filter(Boolean);
  if (ordered.length !== config.accounts.length) return;
  config.accounts = ordered;
  saveConfig();
  broadcast();
});

listen('swivel:setContentBounds', (_e, rect) => {
  const n = (value) => (Number.isFinite(value) ? Math.round(value) : 0);
  contentBounds = { x: n(rect?.x), y: n(rect?.y), width: Math.max(0, n(rect?.width)), height: Math.max(0, n(rect?.height)) };
  layoutViews();
});

listen('swivel:setOverlay', (_e, open) => {
  overlay = Boolean(open);
  layoutViews();
});

listen('swivel:navigate', (_e, action) => {
  const view = activeView();
  if (!view) return;
  if (action === 'reload') view.webContents.reload();
  else if (action === 'back') view.webContents.navigationHistory.goBack();
  else if (action === 'forward') view.webContents.navigationHistory.goForward();
  else if (action === 'home') view.webContents.loadURL(serviceById(config.active.service).url);
});

// ---------------------------------------------------------------- window ----

function createWindow() {
  const options = loadWindowOptions();
  const saved = config.windowBounds || {};
  win = new BrowserWindow({
    width: saved.width || 1440,
    height: saved.height || 900,
    x: saved.x,
    y: saved.y,
    minWidth: options.minWidth || 800,
    minHeight: options.minHeight || 560,
    title: 'Swivel',
    backgroundColor: options.backgroundColor || '#ffffff',
    autoHideMenuBar: true,
    ...(options.titleBarStyle ? { titleBarStyle: options.titleBarStyle } : {}),
    ...(options.titleBarOverlay ? { titleBarOverlay: options.titleBarOverlay } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
    },
  });
  if (saved.maximized) win.maximize();

  attachShortcuts(win.webContents);
  // The app window only ever shows Swivel's own UI: no navigating away (e.g. a
  // link or file dropped onto it) and no pop-ups from it.
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  win.on('close', () => {
    config.windowBounds = { ...win.getNormalBounds(), maximized: win.isMaximized() };
    saveConfig();
  });
  win.on('closed', () => {
    win = null;
    views.clear();
  });

  // Restore the last account/service once the chrome has reported its slot.
  win.webContents.once('did-finish-load', () => {
    const a = config.active;
    if (a && findAccount(a.accountId)) show(a.accountId, a.service);
  });
}

// --------------------------------------------------------------- updates ----

// Installed builds check GitHub Releases for a newer version, download it in
// the background and install it on quit (Windows shows a notification). Dev
// runs (`npm start`) skip this.
const UPDATE_INTERVAL = 6 * 60 * 60 * 1000;

function startAutoUpdates() {
  if (!app.isPackaged) return;
  const { autoUpdater } = require('electron-updater');
  autoUpdater.on('error', (err) => console.error('Update check failed:', err.message));
  const check = () => autoUpdater.checkForUpdatesAndNotify().catch(() => {});
  check();
  setInterval(check, UPDATE_INTERVAL);
}

app.on('second-instance', () => {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.focus();
});

app.whenReady().then(() => {
  if (!gotLock) return;
  Menu.setApplicationMenu(null);
  loadConfig();
  createWindow();
  startAutoUpdates();
});

app.on('window-all-closed', () => app.quit());
