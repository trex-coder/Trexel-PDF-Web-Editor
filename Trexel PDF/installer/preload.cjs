const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("trexelInstaller", {
  getInitialState: () => ipcRenderer.invoke("installer:initial-state"),
  chooseDirectory: () => ipcRenderer.invoke("installer:choose-directory"),
  install: options => ipcRenderer.invoke("installer:install", options),
  launch: () => ipcRenderer.invoke("installer:launch"),
  minimize: () => ipcRenderer.send("installer:minimize"),
  close: () => ipcRenderer.send("installer:close"),
  onProgress: callback => {
    if (typeof callback !== "function") throw new TypeError("A progress callback is required.");
    const listener = (_event, update) => callback(update);
    ipcRenderer.on("installer:progress", listener);
    return () => ipcRenderer.removeListener("installer:progress", listener);
  }
});
