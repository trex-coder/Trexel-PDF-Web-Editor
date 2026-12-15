const { app, BrowserWindow, dialog, ipcMain, Menu, shell } = require("electron");
const { autoUpdater } = require("electron-updater");
const { loadPluginInventory } = require("./plugin-manager.cjs");
const http = require("node:http");
const fs = require("node:fs/promises");
const path = require("node:path");
const applicationPackage = require("../package.json");

const editorPath = path.resolve(__dirname, "..", "PDF editorView.html");
const EDITOR_SERVER_PORT = 41739;
const MAX_RECENT_PDFS = 30;
let firebaseAuthDomain = "";
let editorServer = null;
let editorUrl = "";
let startupSplashWindow = null;
let startupSplashStartedAt = 0;
const MIN_SPLASH_DURATION_MS = 700;
const splashHtml = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Trexel PDF</title>
<style>
*{box-sizing:border-box}
html,body{width:100%;height:100%;margin:0}
body{display:grid;place-items:center;background:#0b0d12;color:#f8fafc;font-family:"Segoe UI",Arial,sans-serif}
main{text-align:center}
h1{margin:0;font-size:42px;font-weight:650;letter-spacing:-.04em}
p{margin:12px 0 0;color:#cbd5e1;font-size:15px;font-weight:300;letter-spacing:.08em}
</style>
</head>
<body><main><h1>Trexel PDF</h1><p>Advanced PDF Editor</p></main></body>
</html>`;

app.setName("Trexel PDF");
Menu.setApplicationMenu(null);
const hasSingleInstanceLock = app.requestSingleInstanceLock();

if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    const window = BrowserWindow.getAllWindows().find(candidate => !candidate.isDestroyed());
    if (!window) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  });
}

function createStartupSplash() {
  startupSplashStartedAt = Date.now();
  const splash = new BrowserWindow({
    width: 520,
    height: 300,
    title: "Trexel PDF",
    icon: path.join(__dirname, "..", "build", "trexel.ico"),
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    skipTaskbar: true,
    show: false,
    center: true,
    backgroundColor: "#0b0d12",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  startupSplashWindow = splash;
  splash.once("ready-to-show", () => {
    if (!splash.isDestroyed()) splash.show();
  });
  splash.once("closed", () => {
    if (startupSplashWindow === splash) startupSplashWindow = null;
  });
  splash.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(splashHtml)).catch(error => {
    console.error("Could not load the Trexel PDF startup splash.", error);
  });
}

async function startEditorServer() {
  if (editorServer) return editorUrl;
  const assets = new Map([
    ["/", {
      content: await fs.readFile(editorPath),
      contentType: "text/html; charset=utf-8"
    }],
    ["/auth-dialog.css", {
      content: await fs.readFile(path.join(__dirname, "..", "auth-dialog.css")),
      contentType: "text/css; charset=utf-8"
    }]
  ]);
  const server = http.createServer((request, response) => {
    let asset;
    try {
      asset = assets.get(new URL(request.url, "http://localhost").pathname);
    } catch {
      asset = null;
    }

    if (request.headers.host !== "localhost:" + server.address().port ||
        (request.method !== "GET" && request.method !== "HEAD") || !asset) {
      response.writeHead(404);
      response.end();
      return;
    }

    response.writeHead(200, {
      "Cache-Control": "no-store",
      "Content-Type": asset.contentType,
      "X-Content-Type-Options": "nosniff"
    });
    if (request.method === "HEAD") response.end();
    else response.end(asset.content);
  });

  await new Promise((resolve, reject) => {
    const onError = error => reject(error);
    server.once("error", onError);
    server.listen(EDITOR_SERVER_PORT, "127.0.0.1", () => {
      server.removeListener("error", onError);
      editorServer = server;
      editorUrl = "http://localhost:" + EDITOR_SERVER_PORT + "/";
      resolve();
    });
  });
  return editorUrl;
}

function isEditorUrl(url) {
  try {
    const candidate = new URL(url);
    const editor = new URL(editorUrl);
    return candidate.origin === editor.origin && candidate.pathname === editor.pathname;
  } catch {
    return false;
  }
}

function isEditorOrigin(url) {
  try {
    return new URL(url).origin === new URL(editorUrl).origin;
  } catch {
    return false;
  }
}

function showMainWindow(window) {
  const splash = startupSplashWindow;
  const delay = Math.max(0, MIN_SPLASH_DURATION_MS - (Date.now() - startupSplashStartedAt));
  setTimeout(() => {
    if (window.isDestroyed()) return;
    window.show();
    if (splash && !splash.isDestroyed()) splash.close();
  }, delay);
}

function getWindowFromEvent(event) {
  const window = BrowserWindow.fromWebContents(event.sender);
  if (!window) throw new Error("The Electron window is no longer available.");
  return window;
}

function recentFilesPath() {
  return path.join(app.getPath("userData"), "recent-pdfs.json");
}

function normalizedFilePath(filePath) {
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

let recentFiles = null;
async function loadRecentFiles() {
  if (recentFiles) return recentFiles;
  try {
    const stored = JSON.parse(await fs.readFile(recentFilesPath(), "utf8"));
    if (!Array.isArray(stored)) throw new Error("The recent PDF list is invalid.");
    recentFiles = stored.filter(item =>
      item && typeof item.path === "string" && path.isAbsolute(item.path) &&
      typeof item.name === "string" && typeof item.lastOpenedAt === "string"
    ).slice(0, MAX_RECENT_PDFS);
  } catch (error) {
    if (error.code === "ENOENT") {
      recentFiles = [];
      return recentFiles;
    }
    throw new Error("Could not load recent PDFs: " + error.message);
  }
  return recentFiles;
}

async function persistRecentFiles() {
  await fs.mkdir(path.dirname(recentFilesPath()), { recursive: true });
  await fs.writeFile(recentFilesPath(), JSON.stringify(recentFiles, null, 2), "utf8");
}

function validatePdfPath(filePath) {
  if (typeof filePath !== "string" || !path.isAbsolute(filePath) || path.extname(filePath).toLowerCase() !== ".pdf") {
    throw new Error("Choose a valid PDF file.");
  }
  return path.resolve(filePath);
}

async function rememberRecentPdf(filePath) {
  const resolved = validatePdfPath(filePath);
  const stats = await fs.stat(resolved);
  if (!stats.isFile()) throw new Error("The selected PDF is not a file.");
  await loadRecentFiles();
  const key = normalizedFilePath(resolved);
  recentFiles = [
    { path: resolved, name: path.basename(resolved), lastOpenedAt: new Date().toISOString() },
    ...recentFiles.filter(item => normalizedFilePath(item.path) !== key)
  ].slice(0, MAX_RECENT_PDFS);
  await persistRecentFiles();
  return recentFiles;
}

async function readPdfFileAtPath(filePath) {
  const resolved = validatePdfPath(filePath);
  const bytes = await fs.readFile(resolved);
  return { path: resolved, name: path.basename(resolved), bytes };
}

ipcMain.handle("trexel:open-pdf", async event => {
  const result = await dialog.showOpenDialog(getWindowFromEvent(event), {
    title: "Open PDF",
    properties: ["openFile"],
    filters: [{ name: "PDF documents", extensions: ["pdf"] }]
  });
  if (result.canceled) return null;
  return readPdfFileAtPath(result.filePaths[0]);
});

ipcMain.handle("trexel:list-recent-pdfs", async () => {
  return (await loadRecentFiles()).slice();
});

ipcMain.handle("trexel:open-recent-pdf", async (_event, filePath) => {
  const list = await loadRecentFiles();
  const key = normalizedFilePath(validatePdfPath(filePath));
  if (!list.some(item => normalizedFilePath(item.path) === key)) {
    throw new Error("This PDF is no longer in the recent files list.");
  }
  return readPdfFileAtPath(filePath);
});

ipcMain.handle("trexel:get-recent-pdf-preview", async (_event, filePath) => {
  const resolved = validatePdfPath(filePath);
  const list = await loadRecentFiles();
  const key = normalizedFilePath(resolved);
  if (!list.some(item => normalizedFilePath(item.path) === key)) {
    throw new Error("This PDF is no longer in the recent files list.");
  }
  const stats = await fs.stat(resolved);
  if (!stats.isFile()) throw new Error("The selected PDF is not a file.");
  if (stats.size > 16 * 1024 * 1024) return null;
  return new Uint8Array(await fs.readFile(resolved));
});

ipcMain.handle("trexel:remember-recent-path", async (_event, filePath) => {
  return (await rememberRecentPdf(filePath)).slice();
});

ipcMain.handle("trexel:remember-recent-pdf", async (_event, filePath) => {
  return (await rememberRecentPdf(filePath)).slice();
});

ipcMain.handle("trexel:remove-recent-pdf", async (_event, filePath) => {
  const key = normalizedFilePath(validatePdfPath(filePath));
  await loadRecentFiles();
  recentFiles = recentFiles.filter(item => normalizedFilePath(item.path) !== key);
  await persistRecentFiles();
  return recentFiles.slice();
});

ipcMain.handle("trexel:get-firebase-config", async () => {
  const firebaseConfig = applicationPackage.trexel?.firebaseConfig;
  const requiredFields = ["apiKey", "authDomain", "projectId", "appId"];
  const missingFields = requiredFields.filter(field =>
    typeof firebaseConfig?.[field] !== "string" || !firebaseConfig[field].trim()
  );
  if (missingFields.length) {
    throw new Error("Firebase client configuration is incomplete: " + missingFields.join(", ") + ".");
  }
  firebaseAuthDomain = firebaseConfig.authDomain;
  return { firebaseConfig: { ...firebaseConfig } };
});

ipcMain.handle("trexel:get-plugin-inventory", async () => {
  const appPlugins = path.join(app.getAppPath(), "plugins");
  return loadPluginInventory({
    systemDirectory: path.join(appPlugins, "system"),
    languageDirectory: path.join(appPlugins, "languages"),
    customDirectory: path.join(app.getPath("userData"), "plugins")
  });
});

ipcMain.handle("trexel:open-plugin-directory", async () => {
  const directory = path.join(app.getPath("userData"), "plugins");
  await fs.mkdir(directory, { recursive: true });
  const error = await shell.openPath(directory);
  if (error) throw new Error("Could not open the custom plugin folder: " + error);
  return true;
});

ipcMain.handle("trexel:save-pdf-as", async (event, payload) => {
  if (!payload || typeof payload.suggestedName !== "string" ||
      (!(payload.bytes instanceof Uint8Array) && !(payload.bytes instanceof ArrayBuffer))) {
    throw new Error("The PDF could not be prepared for saving.");
  }
  const bytes = Buffer.from(payload.bytes);
  if (!bytes.length) throw new Error("The PDF is empty and could not be saved.");
  const result = await dialog.showSaveDialog(getWindowFromEvent(event), {
    title: "Save As",
    defaultPath: path.basename(payload.suggestedName),
    filters: [{ name: "PDF documents", extensions: ["pdf"] }]
  });
  if (result.canceled || !result.filePath) return { canceled: true };
  const filePath = path.extname(result.filePath).toLowerCase() === ".pdf"
    ? result.filePath
    : result.filePath + ".pdf";
  await fs.writeFile(filePath, bytes);
  let warning = "";
  try {
    await rememberRecentPdf(filePath);
  } catch (error) {
    warning = "The PDF was saved, but the recent files list could not be updated: " + error.message;
  }
  return { canceled: false, filePath, warning };
});

ipcMain.handle("trexel-window:minimize", event => {
  getWindowFromEvent(event).minimize();
});

ipcMain.handle("trexel-window:toggle-maximize", event => {
  const window = getWindowFromEvent(event);
  if (window.isMaximized()) window.unmaximize();
  else window.maximize();
  return window.isMaximized();
});

ipcMain.handle("trexel-window:close", event => {
  getWindowFromEvent(event).close();
});

ipcMain.handle("trexel-window:is-maximized", event => {
  return getWindowFromEvent(event).isMaximized();
});

function openExternalUrl(url) {
  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch (error) {
    console.error("Blocked an invalid external URL.", error);
    return;
  }

  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    console.error("Blocked an unsupported external URL protocol:", parsedUrl.protocol);
    return;
  }

  shell.openExternal(parsedUrl.href).catch(error => {
    console.error("Could not open the external URL.", error);
  });
}

function isFirebaseAuthPopup(url) {
  try {
    const parsedUrl = new URL(url);
    return parsedUrl.protocol === "https:" &&
      parsedUrl.pathname === "/__/auth/handler" &&
      (parsedUrl.hostname === firebaseAuthDomain || parsedUrl.hostname.endsWith(".firebaseapp.com"));
  } catch {
    return false;
  }
}

async function createWindow() {
  createStartupSplash();
  try {
    await startEditorServer();
  } catch (error) {
    console.error("Could not start the local Trexel PDF editor server.", error);
    if (startupSplashWindow && !startupSplashWindow.isDestroyed()) startupSplashWindow.close();
    dialog.showErrorBox("Trexel PDF could not start", error.message);
    app.quit();
    return;
  }

  const window = new BrowserWindow({
    width: 1440,
    height: 960,
    minWidth: 900,
    minHeight: 640,
    title: "Trexel PDF",
    icon: path.join(__dirname, "..", "build", "trexel.ico"),
    frame: false,
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  window.on("maximize", () => window.webContents.send("trexel-window:maximized", true));
  window.on("unmaximize", () => window.webContents.send("trexel-window:maximized", false));
  window.once("ready-to-show", () => showMainWindow(window));
  window.once("closed", () => {
    if (startupSplashWindow && !startupSplashWindow.isDestroyed()) startupSplashWindow.close();
  });

  window.webContents.setWindowOpenHandler(({ url }) => {
    if (isFirebaseAuthPopup(url)) return { action: "allow" };
    openExternalUrl(url);
    return { action: "deny" };
  });

  window.webContents.on("will-navigate", (event, url) => {
    if (isEditorUrl(url)) return;
    event.preventDefault();
    if (isEditorOrigin(url)) return;
    openExternalUrl(url);
  });

  try {
    await window.loadURL(editorUrl);
  } catch (error) {
    console.error("Could not load PDF editorView.html.", error);
    if (startupSplashWindow && !startupSplashWindow.isDestroyed()) startupSplashWindow.close();
    dialog.showErrorBox("Trexel PDF could not start", error.message);
    window.destroy();
    app.quit();
  }
}

function configureAutoUpdates() {
  if (!app.isPackaged || process.platform !== "win32") return;

  autoUpdater.installDirectory = path.dirname(app.getPath("exe"));
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on("error", error => {
    console.error("Trexel PDF update check or download failed.", error);
  });
  autoUpdater.on("update-available", async info => {
    try {
      const { response } = await dialog.showMessageBox({
        type: "info",
        title: "Trexel PDF update available",
        message: "Trexel PDF " + info.version + " is available.",
        detail: "Download the update now? You can continue working while it downloads.",
        buttons: ["Download", "Later"],
        defaultId: 0,
        cancelId: 1
      });
      if (response === 0) await autoUpdater.downloadUpdate();
    } catch (error) {
      console.error("Could not download the Trexel PDF update.", error);
      dialog.showErrorBox("Trexel PDF update failed", error.message);
    }
  });
  autoUpdater.on("update-downloaded", async info => {
    try {
      const { response } = await dialog.showMessageBox({
        type: "info",
        title: "Trexel PDF update ready",
        message: "Trexel PDF " + info.version + " has been downloaded.",
        detail: "Restart now, or close the app later to finish installing.",
        buttons: ["Restart now", "Later"],
        defaultId: 0,
        cancelId: 1
      });
      if (response === 0) autoUpdater.quitAndInstall();
    } catch (error) {
      console.error("Could not prompt to install the Trexel PDF update.", error);
      dialog.showErrorBox("Trexel PDF update failed", error.message);
    }
  });
  autoUpdater.checkForUpdates().catch(error => {
    console.error("Could not check for Trexel PDF updates.", error);
  });
}

app.whenReady().then(async () => {
  if (!hasSingleInstanceLock) return;
  await createWindow();
  configureAutoUpdates();
});
app.on("before-quit", () => {
  if (editorServer) editorServer.close();
});

app.on("activate", () => {
  if (hasSingleInstanceLock && BrowserWindow.getAllWindows().length === 0) createWindow();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
