const { app, BrowserWindow, dialog, ipcMain, shell } = require("electron");
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const fsSync = require("node:fs");
const fsOriginal = process.versions.electron ? require("original-fs") : fsSync;
const path = require("node:path");
const { execFile, spawn } = require("node:child_process");
const { promisify } = require("node:util");
const { pipeline } = require("node:stream/promises");
const { Readable, Transform } = require("node:stream");

const execFileAsync = promisify(execFile);
const originalAccess = promisify(fsOriginal.access);
const RELEASE_API = "https://api.github.com/repos/trex-coder/Trexel-PDF-Web-Editor/releases/latest";
const RELEASE_ASSET_NAME = "win-unpacked.zip";
const APP_EXE_NAME = "Trexel PDF.exe";
const PRODUCT_NAME = "Trexel PDF";
let installerWindow = null;
let activeInstallController = null;
let installedExecutablePath = "";

function sendProgress(update) {
  if (installerWindow && !installerWindow.isDestroyed()) {
    installerWindow.webContents.send("installer:progress", update);
  }
}

function localDefaultInstallPath() {
  const localAppData = process.env.LOCALAPPDATA || app.getPath("home");
  return path.join(localAppData, "Programs", PRODUCT_NAME);
}

function parseLatestRelease(release) {
  if (!release || typeof release !== "object") {
    throw new Error("GitHub returned invalid release metadata.");
  }
  const asset = Array.isArray(release.assets)
    ? release.assets.find(item => item.name === RELEASE_ASSET_NAME && item.state === "uploaded")
    : null;
  if (!asset || !Number.isSafeInteger(asset.size) || asset.size <= 0) {
    throw new Error("The latest public release does not contain " + RELEASE_ASSET_NAME + ".");
  }

  const digestMatch = typeof asset.digest === "string"
    ? asset.digest.match(/^sha256:([a-f0-9]{64})$/i)
    : null;
  if (!digestMatch) {
    throw new Error("GitHub did not provide a SHA-256 digest for the application archive.");
  }

  let downloadUrl;
  try {
    downloadUrl = new URL(asset.browser_download_url);
  } catch {
    throw new Error("GitHub returned an invalid application download URL.");
  }
  if (downloadUrl.protocol !== "https:" ||
      downloadUrl.hostname !== "github.com" ||
      !downloadUrl.pathname.startsWith("/trex-coder/Trexel-PDF-Web-Editor/releases/download/")) {
    throw new Error("GitHub returned an unexpected application download URL.");
  }

  const version = String(release.tag_name || "").replace(/^v/i, "");
  if (!version) throw new Error("GitHub returned a release without a version tag.");

  return {
    version,
    size: asset.size,
    downloadUrl: downloadUrl.toString(),
    sha256: digestMatch[1].toLowerCase()
  };
}

async function getLatestRelease() {
  const response = await fetch(RELEASE_API, {
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "Trexel-PDF-Web-Installer"
    },
    signal: AbortSignal.timeout(30000)
  });
  if (!response.ok) {
    throw new Error("GitHub Releases returned HTTP " + response.status + ".");
  }
  return parseLatestRelease(await response.json());
}

function normalizeInstallPath(value) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("Choose an installation folder.");
  }
  const installPath = path.resolve(value.trim());
  if (installPath === path.parse(installPath).root) {
    throw new Error("Choose a folder below the drive root.");
  }
  return installPath;
}

async function assertWritableDirectory(directory) {
  await fs.mkdir(directory, { recursive: true });
  const probePath = path.join(directory, ".trexel-write-test-" + crypto.randomUUID());
  const probe = await fs.open(probePath, "wx");
  await probe.close();
  await fs.unlink(probePath);
}

async function assertTargetCanBeInstalled(installPath) {
  let existing;
  try {
    existing = await fs.stat(installPath);
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }

  if (!existing.isDirectory()) {
    throw new Error("The selected installation path is not a folder.");
  }

  const contents = await fs.readdir(installPath);
  if (contents.length === 0) return true;
  try {
    await fs.access(path.join(installPath, APP_EXE_NAME));
    return true;
  } catch {
    throw new Error("The selected folder is not an existing Trexel PDF installation. Choose an empty folder.");
  }
}

async function resolvePayloadPath(extractedPath) {
  const candidates = [
    extractedPath,
    path.join(extractedPath, "win-unpacked")
  ];
  for (const candidate of candidates) {
    try {
      await fs.access(path.join(candidate, APP_EXE_NAME));
      return candidate;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  throw new Error("The downloaded archive does not contain the Trexel PDF application.");
}

async function validatePayloadFiles(payloadPath) {
  const requiredFiles = [
    path.join(payloadPath, APP_EXE_NAME),
    path.join(payloadPath, "resources", "app.asar"),
    path.join(payloadPath, "resources", "app-update.yml")
  ];
  await Promise.all(requiredFiles.map(filePath => originalAccess(filePath)));
}

async function ensureAppUpdateConfig(payloadPath) {
  const configPath = path.join(payloadPath, "resources", "app-update.yml");
  let existingConfig;
  try {
    existingConfig = await fs.stat(configPath);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  if (existingConfig) {
    if (!existingConfig.isFile() || existingConfig.size === 0) {
      throw new Error("The downloaded application contains an invalid auto-update configuration.");
    }
    return;
  }

  const bundledConfigPath = path.join(__dirname, "..", "build", "app-update.yml");
  let bundledConfig;
  try {
    bundledConfig = await fs.readFile(bundledConfigPath);
  } catch (error) {
    throw new Error("The installer could not load its auto-update configuration: " + error.message);
  }
  await fs.mkdir(path.dirname(configPath), { recursive: true });
  await fs.writeFile(configPath, bundledConfig, { flag: "wx" });
}

async function ensureAppIsClosed() {
  const { stdout } = await execFileAsync("tasklist.exe", [
    "/FI", "IMAGENAME eq " + APP_EXE_NAME,
    "/FO", "CSV",
    "/NH"
  ], { windowsHide: true });
  if (stdout.toLowerCase().includes('"' + APP_EXE_NAME.toLowerCase() + '"')) {
    throw new Error("Close Trexel PDF before installing or updating it.");
  }
}

function quotePowerShell(value) {
  return "'" + value.replace(/'/g, "''") + "'";
}

async function extractArchive(zipPath, destinationPath) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "Expand-Archive -LiteralPath " + quotePowerShell(zipPath) +
      " -DestinationPath " + quotePowerShell(destinationPath) + " -Force"
  ].join("\r\n");
  const encodedScript = Buffer.from(script, "utf16le").toString("base64");

  await new Promise((resolve, reject) => {
    const process = spawn("powershell.exe", [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-EncodedCommand",
      encodedScript
    ], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    let errorOutput = "";
    process.stderr.setEncoding("utf8");
    process.stderr.on("data", chunk => {
      errorOutput = (errorOutput + chunk).slice(-8000);
    });
    process.once("error", reject);
    process.once("close", exitCode => {
      if (exitCode === 0) resolve();
      else reject(new Error("Could not unpack the Trexel PDF archive. " + errorOutput.trim()));
    });
    if (activeInstallController) {
      activeInstallController.signal.addEventListener("abort", () => process.kill(), { once: true });
    }
  });
}

function createUninstallerFiles(installPath) {
  const uninstallCommand = [
    "@echo off",
    'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Uninstall Trexel PDF.ps1"',
    ""
  ].join("\r\n");
  const uninstallScript = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Windows.Forms",
    "$installPath = $PSScriptRoot",
    "$answer = [System.Windows.Forms.MessageBox]::Show(",
    '  "Remove Trexel PDF? Files saved inside the installation folder will also be removed.",',
    '  "Uninstall Trexel PDF",',
    "  [System.Windows.Forms.MessageBoxButtons]::YesNo,",
    "  [System.Windows.Forms.MessageBoxIcon]::Question",
    ")",
    "if ($answer -ne [System.Windows.Forms.DialogResult]::Yes) { exit 0 }",
    "$running = Get-Process -Name 'Trexel PDF' -ErrorAction SilentlyContinue",
    "if ($running) {",
    '  [System.Windows.Forms.MessageBox]::Show("Close Trexel PDF, then run the uninstaller again.", "Trexel PDF is running", [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Warning) | Out-Null',
    "  exit 1",
    "}",
    "$desktop = [Environment]::GetFolderPath('Desktop')",
    "$programs = [Environment]::GetFolderPath('Programs')",
    "Remove-Item -LiteralPath (Join-Path $desktop 'Trexel PDF.lnk') -Force -ErrorAction SilentlyContinue",
    "Remove-Item -LiteralPath (Join-Path $programs 'Trexel PDF') -Recurse -Force -ErrorAction SilentlyContinue",
    "$cleanupPath = Join-Path $env:TEMP ('Trexel-PDF-uninstall-' + [guid]::NewGuid().ToString('N') + '.ps1')",
    "$quotedInstallPath = $installPath.Replace(\"'\", \"''\")",
    "$cleanupScript = @(",
    "  'Start-Sleep -Seconds 2',",
    "  'Set-Location -LiteralPath $env:TEMP',",
    "  ('Remove-Item -LiteralPath ' + \"'\" + $quotedInstallPath + \"'\" + ' -Recurse -Force -ErrorAction Stop'),",
    "  'Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue'",
    ")",
    "Set-Content -LiteralPath $cleanupPath -Value $cleanupScript -Encoding UTF8",
    "$arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File \"' + $cleanupPath + '\"'",
    "Start-Process -FilePath 'powershell.exe' -ArgumentList $arguments -WorkingDirectory $env:TEMP -WindowStyle Hidden",
    '[System.Windows.Forms.MessageBox]::Show("Trexel PDF has been scheduled for removal.", "Uninstall Trexel PDF", [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Information) | Out-Null',
    ""
  ].join("\r\n");

  return Promise.all([
    fs.writeFile(path.join(installPath, "Uninstall Trexel PDF.cmd"), uninstallCommand, "utf8"),
    fs.writeFile(path.join(installPath, "Uninstall Trexel PDF.ps1"), uninstallScript, "utf8")
  ]);
}

async function createShortcut(shortcutPath, targetPath, description, iconPath) {
  await fs.mkdir(path.dirname(shortcutPath), { recursive: true });
  const success = shell.writeShortcutLink(shortcutPath, "create", {
    target: targetPath,
    description,
    icon: iconPath
  });
  if (!success) throw new Error("Windows could not create " + path.basename(shortcutPath) + ".");
}

async function createShortcuts(installPath, createDesktopShortcut) {
  const warnings = [];
  const executablePath = path.join(installPath, APP_EXE_NAME);
  const programsPath = path.join(app.getPath("appData"), "Microsoft", "Windows", "Start Menu", "Programs");
  const appMenuPath = path.join(programsPath, PRODUCT_NAME);
  const uninstallerPath = path.join(installPath, "Uninstall Trexel PDF.cmd");

  try {
    await createShortcut(
      path.join(appMenuPath, PRODUCT_NAME + ".lnk"),
      executablePath,
      PRODUCT_NAME,
      executablePath
    );
    await createShortcut(
      path.join(appMenuPath, "Uninstall " + PRODUCT_NAME + ".lnk"),
      uninstallerPath,
      "Uninstall " + PRODUCT_NAME,
      executablePath
    );
  } catch (error) {
    warnings.push(error.message);
  }

  if (createDesktopShortcut) {
    try {
      await createShortcut(
        path.join(app.getPath("desktop"), PRODUCT_NAME + ".lnk"),
        executablePath,
        PRODUCT_NAME,
        executablePath
      );
    } catch (error) {
      warnings.push(error.message);
    }
  }
  return warnings;
}

async function installLatestRelease(options) {
  if (process.platform !== "win32") throw new Error("This installer supports Windows only.");
  if (activeInstallController) throw new Error("An installation is already in progress.");

  const installPath = normalizeInstallPath(options && options.installPath);
  const installParent = path.dirname(installPath);
  const archivePath = path.join(app.getPath("temp"), "trexel-pdf-" + crypto.randomUUID() + ".zip");
  const stagingPath = path.join(installParent, ".trexel-pdf-stage-" + crypto.randomUUID());
  const backupPath = path.join(installParent, ".trexel-pdf-backup-" + crypto.randomUUID());
  const controller = new AbortController();
  activeInstallController = controller;
  let oldMoved = false;
  let newInstalled = false;

  try {
    sendProgress({ stage: "Checking release", progress: 1, detail: "Finding the latest Trexel PDF release." });
    const release = await getLatestRelease();
    const existingTarget = await assertTargetCanBeInstalled(installPath);
    await assertWritableDirectory(installParent);
    await ensureAppIsClosed();

    sendProgress({
      stage: "Downloading Trexel PDF",
      progress: 3,
      detail: release.version + " · " + (release.size / (1024 * 1024)).toFixed(0) + " MB"
    });

    const downloadResponse = await fetch(release.downloadUrl, {
      headers: { "User-Agent": "Trexel-PDF-Web-Installer" },
      redirect: "follow",
      signal: controller.signal
    });
    if (!downloadResponse.ok || !downloadResponse.body) {
      throw new Error("The application download failed with HTTP " + downloadResponse.status + ".");
    }

    const hash = crypto.createHash("sha256");
    let downloaded = 0;
    const meter = new Transform({
      transform(chunk, _encoding, callback) {
        downloaded += chunk.length;
        hash.update(chunk);
        const progress = 3 + Math.floor((downloaded / release.size) * 67);
        sendProgress({
          stage: "Downloading Trexel PDF",
          progress: Math.min(70, progress),
          detail: (downloaded / (1024 * 1024)).toFixed(1) + " / " +
            (release.size / (1024 * 1024)).toFixed(1) + " MB"
        });
        callback(null, chunk);
      }
    });
    await pipeline(
      Readable.fromWeb(downloadResponse.body),
      meter,
      fsSync.createWriteStream(archivePath, { flags: "wx" }),
      { signal: controller.signal }
    );

    if (downloaded !== release.size) {
      throw new Error("The downloaded archive size did not match GitHub's release metadata.");
    }
    if (hash.digest("hex") !== release.sha256) {
      throw new Error("The downloaded archive failed its SHA-256 integrity check.");
    }

    sendProgress({ stage: "Verifying archive", progress: 72, detail: "Archive integrity verified." });
    await fs.mkdir(stagingPath, { recursive: false });
    sendProgress({ stage: "Unpacking application files", progress: 76, detail: "Extracting verified files." });
    await extractArchive(archivePath, stagingPath);

    const payloadPath = await resolvePayloadPath(stagingPath);
    await ensureAppUpdateConfig(payloadPath);
    await validatePayloadFiles(payloadPath);
    await createUninstallerFiles(payloadPath);

    await ensureAppIsClosed();
    if (existingTarget) {
      await fs.rename(installPath, backupPath);
      oldMoved = true;
    }
    await fs.rename(payloadPath, installPath);
    newInstalled = true;
    installedExecutablePath = path.join(installPath, APP_EXE_NAME);

    sendProgress({ stage: "Creating shortcuts", progress: 95, detail: "Adding Trexel PDF to Start Menu." });
    const warnings = await createShortcuts(installPath, Boolean(options && options.createDesktopShortcut));
    if (oldMoved) {
      try {
        await fs.rm(backupPath, { recursive: true, force: true });
        oldMoved = false;
      } catch (error) {
        warnings.push("The previous installation could not be removed from " + backupPath + ": " + error.message);
      }
    }

    sendProgress({
      stage: "Installation complete",
      progress: 100,
      detail: "Trexel PDF " + release.version + " installed to " + installPath
    });
    return {
      installPath,
      version: release.version,
      warnings
    };
  } catch (error) {
    if (newInstalled) {
      await fs.rm(installPath, { recursive: true, force: true }).catch(cleanupError => {
        console.error("Could not remove the incomplete Trexel PDF installation.", cleanupError);
      });
    }
    if (oldMoved) {
      await fs.rename(backupPath, installPath).catch(rollbackError => {
        console.error("Could not restore the previous Trexel PDF installation.", rollbackError);
        throw new Error(error.message + " The previous installation remains at " + backupPath + ".");
      });
    }
    throw error;
  } finally {
    activeInstallController = null;
    await fs.rm(archivePath, { force: true }).catch(cleanupError => {
      console.error("Could not remove the temporary Trexel PDF archive.", cleanupError);
    });
    await fs.rm(stagingPath, { recursive: true, force: true }).catch(cleanupError => {
      console.error("Could not remove temporary Trexel PDF installation files.", cleanupError);
    });
  }
}

function createInstallerWindow() {
  installerWindow = new BrowserWindow({
    width: 820,
    height: 560,
    title: "Trexel PDF Setup",
    icon: path.join(__dirname, "..", "build", "trexel.ico"),
    frame: false,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    show: false,
    center: true,
    backgroundColor: "#0d1117",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  installerWindow.once("ready-to-show", () => installerWindow.show());
  installerWindow.on("closed", () => {
    installerWindow = null;
    if (activeInstallController) activeInstallController.abort();
  });
  installerWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  installerWindow.loadFile(path.join(__dirname, "installer.html")).catch(error => {
    console.error("Could not load the Trexel PDF installer interface.", error);
    dialog.showErrorBox("Trexel PDF Setup could not start", error.message);
    app.quit();
  });
}

function registerIpcHandlers() {
  ipcMain.handle("installer:initial-state", async () => {
    const release = await getLatestRelease();
    return {
      installPath: localDefaultInstallPath(),
      release: {
        version: release.version,
        size: release.size
      }
    };
  });

  ipcMain.handle("installer:choose-directory", async event => {
    const parentWindow = BrowserWindow.fromWebContents(event.sender);
    const result = await dialog.showOpenDialog(parentWindow, {
      title: "Choose Trexel PDF installation folder",
      defaultPath: localDefaultInstallPath(),
      properties: ["openDirectory", "createDirectory"]
    });
    return result.canceled ? null : result.filePaths[0];
  });

  ipcMain.handle("installer:install", async (_event, options) => installLatestRelease(options));
  ipcMain.handle("installer:launch", async () => {
    if (!installedExecutablePath) throw new Error("Trexel PDF has not been installed in this session.");
    const error = await shell.openPath(installedExecutablePath);
    if (error) throw new Error(error);
  });
  ipcMain.on("installer:minimize", () => {
    if (installerWindow && !installerWindow.isDestroyed()) installerWindow.minimize();
  });
  ipcMain.on("installer:close", () => {
    if (installerWindow && !installerWindow.isDestroyed()) installerWindow.close();
  });
}

if (require.main === module) {
  registerIpcHandlers();
  app.whenReady().then(createInstallerWindow);
  app.on("before-quit", () => {
    if (activeInstallController) activeInstallController.abort();
  });
  app.on("window-all-closed", () => app.quit());
}

module.exports = {
  createUninstallerFiles,
  ensureAppUpdateConfig,
  normalizeInstallPath,
  parseLatestRelease,
  resolvePayloadPath,
  validatePayloadFiles
};
