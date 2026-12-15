const fs = require("node:fs/promises");
const path = require("node:path");

const MAX_PLUGIN_MANIFESTS = 200;
const MAX_MANIFEST_BYTES = 32 * 1024;
const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

function manifestText(value, limit) {
  return typeof value === "string" ? value.trim().slice(0, limit) : "";
}

async function readPluginDirectory(directory, source, defaultCategory, warnings) {
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw new Error("Could not read the " + source + " plugin directory: " + error.message);
  }

  const plugins = [];
  const directories = entries.filter(item => item.isDirectory());
  if (directories.length > MAX_PLUGIN_MANIFESTS) warnings.push(source + ": only the first " + MAX_PLUGIN_MANIFESTS + " plugin manifests were checked.");
  for (const entry of directories.slice(0, MAX_PLUGIN_MANIFESTS)) {
    const manifestPath = path.join(directory, entry.name, "plugin.json");
    try {
      const stats = await fs.stat(manifestPath);
      if (!stats.isFile() || stats.size > MAX_MANIFEST_BYTES) {
        warnings.push(entry.name + ": plugin.json is not a valid small manifest.");
        continue;
      }

      const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
      if (!manifest || typeof manifest !== "object" || Array.isArray(manifest) ||
          typeof manifest.id !== "string" || !PLUGIN_ID_PATTERN.test(manifest.id) ||
          typeof manifest.name !== "string" || !manifest.name.trim() ||
          typeof manifest.version !== "string" || !manifest.version.trim()) {
        warnings.push(entry.name + ": plugin.json is missing a valid id, name, or version.");
        continue;
      }

      plugins.push({
        id: manifest.id,
        name: manifestText(manifest.name, 128),
        version: manifestText(manifest.version, 48),
        description: manifestText(manifest.description, 500),
        author: manifestText(manifest.author, 128),
        category: defaultCategory === "language" || manifest.type === "language" ? "language" : defaultCategory,
        source
      });
    } catch (error) {
      if (error.code !== "ENOENT") {
        warnings.push(entry.name + ": " + error.message);
        console.error("Could not read a plugin manifest.", error);
      }
    }
  }
  return plugins;
}

async function loadPluginInventory({ systemDirectory, languageDirectory, customDirectory }) {
  const warnings = [];
  const [bundledPlugins, languagePacks, customPlugins] = await Promise.all([
    readPluginDirectory(systemDirectory, "system", "system", warnings),
    readPluginDirectory(languageDirectory, "system", "language", warnings),
    readPluginDirectory(customDirectory, "custom", "custom", warnings)
  ]);
  const bundledLanguages = bundledPlugins.filter(plugin => plugin.category === "language");
  const customLanguages = customPlugins.filter(plugin => plugin.category === "language");
  return {
    systemPlugins: bundledPlugins.filter(plugin => plugin.category !== "language"),
    customPlugins: customPlugins.filter(plugin => plugin.category !== "language"),
    languagePacks: languagePacks.concat(bundledLanguages, customLanguages),
    onlinePlugins: [],
    catalogAvailable: false,
    runtimeAvailable: false,
    warnings
  };
}

module.exports = { loadPluginInventory };
