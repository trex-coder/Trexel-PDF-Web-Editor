const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { loadPluginInventory } = require("./plugin-manager.cjs");

async function writeManifest(directory, folder, manifest) {
  const pluginDirectory = path.join(directory, folder);
  await fs.mkdir(pluginDirectory, { recursive: true });
  await fs.writeFile(path.join(pluginDirectory, "plugin.json"), JSON.stringify(manifest), "utf8");
}

test("lists only real plugin manifests and separates plugin categories", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "trexel-plugin-inventory-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const systemDirectory = path.join(root, "system");
  const languageDirectory = path.join(root, "languages");
  const customDirectory = path.join(root, "user-plugins");

  await writeManifest(systemDirectory, "reader", {
    id: "reader",
    name: "Reader integration",
    version: "1.2.0",
    description: "Bundled plugin metadata."
  });
  await writeManifest(languageDirectory, "en", {
    id: "en",
    name: "English language pack",
    version: "1.0.0",
    type: "language"
  });
  await writeManifest(customDirectory, "translator", {
    id: "translator",
    name: "Translator metadata",
    version: "0.5.0",
    type: "language"
  });
  const invalidDirectory = path.join(customDirectory, "invalid");
  await fs.mkdir(invalidDirectory, { recursive: true });
  await fs.writeFile(path.join(invalidDirectory, "plugin.json"), "{", "utf8");

  const inventory = await loadPluginInventory({ systemDirectory, languageDirectory, customDirectory });

  assert.deepEqual(inventory.systemPlugins.map(plugin => plugin.id), ["reader"]);
  assert.deepEqual(inventory.languagePacks.map(plugin => plugin.id), ["en", "translator"]);
  assert.deepEqual(inventory.customPlugins, []);
  assert.deepEqual(inventory.onlinePlugins, []);
  assert.equal(inventory.catalogAvailable, false);
  assert.equal(inventory.runtimeAvailable, false);
  assert.equal(inventory.warnings.length, 1);
});

test("missing plugin directories produce an empty live inventory", async () => {
  const inventory = await loadPluginInventory({
    systemDirectory: path.join(os.tmpdir(), "trexel-missing-system-plugins"),
    languageDirectory: path.join(os.tmpdir(), "trexel-missing-language-plugins"),
    customDirectory: path.join(os.tmpdir(), "trexel-missing-custom-plugins")
  });

  assert.deepEqual(inventory.systemPlugins, []);
  assert.deepEqual(inventory.languagePacks, []);
  assert.deepEqual(inventory.customPlugins, []);
  assert.deepEqual(inventory.warnings, []);
});
