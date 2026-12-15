# Windows releases and updates

The public GitHub repository `trex-coder/Trexel-PDF-Web-Editor` hosts the
downloadable application archive, installer, and updater feed.

## Build

Run these commands from this directory:

```powershell
npm ci
npm run test:installer
npm run build:win
npm run build:portable
npm run build:web-installer
Compress-Archive -Path .\release\win-unpacked\* -DestinationPath .\release\win-unpacked.zip -Force
```

The desktop editor uses the stable local origin `http://localhost:41739` so
Firebase local sign-in and editor preferences persist across restarts. Keep this
port unchanged unless a sign-in migration is planned; startup reports an error
if another service is already using it.

The plugin manager lists manifests under `plugins/system`, `plugins/languages`,
and the user's `userData/plugins` folder. This build has no plugin execution
runtime or online catalog: detected manifests are displayed as metadata only,
and install/update actions are unavailable rather than simulated.

Outputs:

- `release/Trexel-PDF-Setup.exe` and its `.blockmap`: conventional NSIS setup
  used by the app's automatic updater.
- `release/latest.yml`: metadata required by `electron-updater`.
- `release/win-unpacked/`: app payload.
- `release/win-unpacked/resources/app-update.yml`: GitHub updater configuration,
  included for both NSIS and portable builds.
- `release/win-unpacked.zip`: payload downloaded by the custom HTML web installer.
- `release/web-installer/Trexel-PDF-Web-Installer.exe`: custom Electron installer
  that hosts `installer/installer.html`, downloads the latest public
  `win-unpacked.zip` (whether its contents are at ZIP root or inside a
  `win-unpacked/` folder), verifies GitHub's SHA-256 digest, extracts it, and
  repairs missing updater metadata from its bundled configuration before
  validating the app, then creates an uninstaller in the installed app directory.

The standalone web installer contains the Electron runtime needed to display the
custom UI. The downloaded app archive does not contain the generated
`Uninstall Trexel PDF.cmd` and `.ps1` files; the installer creates them after
verifying and extracting the archive.

## Publish

Create a **public, published** GitHub release (not a draft or prerelease) for
each new app version. Upload these assets to every release:

- `Trexel-PDF-Web-Installer.exe`
- `win-unpacked.zip`
- `Trexel-PDF-Setup.exe`
- `Trexel-PDF-Setup.exe.blockmap`
- `latest.yml`

Keep these asset names stable to preserve the `releases/latest/download/...`
links. Increment `version` in `package.json` before building each new app
release. The app's automatic updates use the NSIS setup and `latest.yml`; the
web installer always downloads the latest `win-unpacked.zip` from GitHub
Releases.

No GitHub token belongs in the installer or app. Builds are not code-signed;
Windows may display a SmartScreen warning until a trusted publisher certificate
is used.
