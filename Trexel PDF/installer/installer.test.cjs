const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {
  createUninstallerFiles,
  ensureAppUpdateConfig,
  normalizeInstallPath,
  parseLatestRelease,
  resolvePayloadPath,
  validatePayloadFiles
} = require("./main.cjs");

const digest = "a".repeat(64);

function makeRelease(overrides) {
  return {
    tag_name: "v1.2.3",
    assets: [{
      name: "win-unpacked.zip",
      state: "uploaded",
      size: 1024,
      digest: "sha256:" + digest,
      browser_download_url: "https://github.com/trex-coder/Trexel-PDF-Web-Editor/releases/download/v1.2.3/win-unpacked.zip"
    }],
    ...overrides
  };
}

test("parses the latest public GitHub archive and digest", () => {
  assert.deepEqual(parseLatestRelease(makeRelease()), {
    version: "1.2.3",
    size: 1024,
    downloadUrl: "https://github.com/trex-coder/Trexel-PDF-Web-Editor/releases/download/v1.2.3/win-unpacked.zip",
    sha256: digest
  });
});

test("rejects releases without a verifiable archive", () => {
  assert.throws(() => parseLatestRelease(makeRelease({ assets: [] })), /does not contain/);
  assert.throws(() => parseLatestRelease(makeRelease({
    assets: [{ ...makeRelease().assets[0], digest: null }]
  })), /SHA-256 digest/);
});

test("rejects archive URLs outside the configured public repository", () => {
  const release = makeRelease();
  release.assets[0].browser_download_url = "https://example.com/win-unpacked.zip";
  assert.throws(() => parseLatestRelease(release), /unexpected application download URL/);
});

test("rejects a drive root as an installation directory", () => {
  assert.throws(() => normalizeInstallPath("C:\\"), /below the drive root/);
});

test("resolves app payloads at ZIP root or under win-unpacked", async t => {
  const extractedDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "trexel-archive-test-"));
  t.after(() => fs.rm(extractedDirectory, { recursive: true, force: true }));

  const wrappedPayload = path.join(extractedDirectory, "win-unpacked");
  await fs.mkdir(wrappedPayload);
  await fs.writeFile(path.join(wrappedPayload, "Trexel PDF.exe"), "");
  assert.equal(await resolvePayloadPath(extractedDirectory), wrappedPayload);

  await fs.writeFile(path.join(extractedDirectory, "Trexel PDF.exe"), "");
  assert.equal(await resolvePayloadPath(extractedDirectory), extractedDirectory);
});

test("rejects an archive without the app executable", async t => {
  const extractedDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "trexel-archive-test-"));
  t.after(() => fs.rm(extractedDirectory, { recursive: true, force: true }));
  await assert.rejects(resolvePayloadPath(extractedDirectory), /does not contain/);
});

test("validates the app payload files, including app.asar", async t => {
  const payloadDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "trexel-payload-test-"));
  t.after(() => fs.rm(payloadDirectory, { recursive: true, force: true }));
  const resourcesDirectory = path.join(payloadDirectory, "resources");
  await fs.mkdir(resourcesDirectory);
  await Promise.all([
    fs.writeFile(path.join(payloadDirectory, "Trexel PDF.exe"), ""),
    fs.writeFile(path.join(resourcesDirectory, "app.asar"), ""),
    fs.writeFile(path.join(resourcesDirectory, "app-update.yml"), "")
  ]);
  await validatePayloadFiles(payloadDirectory);
  await fs.rm(path.join(resourcesDirectory, "app.asar"));
  await assert.rejects(validatePayloadFiles(payloadDirectory), { code: "ENOENT" });
});

test("repairs a missing app-update.yml from the installer bundle", async t => {
  const payloadDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "trexel-payload-test-"));
  t.after(() => fs.rm(payloadDirectory, { recursive: true, force: true }));
  const resourcesDirectory = path.join(payloadDirectory, "resources");
  await fs.mkdir(resourcesDirectory);
  await Promise.all([
    fs.writeFile(path.join(payloadDirectory, "Trexel PDF.exe"), ""),
    fs.writeFile(path.join(resourcesDirectory, "app.asar"), "")
  ]);

  await ensureAppUpdateConfig(payloadDirectory);

  const installedConfig = await fs.readFile(path.join(resourcesDirectory, "app-update.yml"));
  const bundledConfig = await fs.readFile(path.join(__dirname, "..", "build", "app-update.yml"));
  assert.deepEqual(installedConfig, bundledConfig);
  await validatePayloadFiles(payloadDirectory);
});

test("preserves a non-empty app-update.yml already in the payload", async t => {
  const payloadDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "trexel-payload-test-"));
  t.after(() => fs.rm(payloadDirectory, { recursive: true, force: true }));
  const resourcesDirectory = path.join(payloadDirectory, "resources");
  await fs.mkdir(resourcesDirectory);
  const configPath = path.join(resourcesDirectory, "app-update.yml");
  const existingConfig = Buffer.from("provider: generic\nurl: https://updates.example.test\n");
  await fs.writeFile(configPath, existingConfig);

  await ensureAppUpdateConfig(payloadDirectory);

  assert.deepEqual(await fs.readFile(configPath), existingConfig);
});

test("creates the uninstaller separately in the install directory", async t => {
  const installDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "trexel-uninstaller-test-"));
  t.after(() => fs.rm(installDirectory, { recursive: true, force: true }));

  await createUninstallerFiles(installDirectory);
  const names = (await fs.readdir(installDirectory)).sort();
  assert.deepEqual(names, ["Uninstall Trexel PDF.cmd", "Uninstall Trexel PDF.ps1"]);

  const script = await fs.readFile(path.join(installDirectory, "Uninstall Trexel PDF.ps1"), "utf8");
  assert.match(script, /\$PSScriptRoot/);
  assert.match(script, /Remove-Item -LiteralPath/);
});
