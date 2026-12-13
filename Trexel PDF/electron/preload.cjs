const { contextBridge, ipcRenderer, webUtils } = require("electron");

contextBridge.exposeInMainWorld("trexelWindowControls", {
  openPdf: () => ipcRenderer.invoke("trexel:open-pdf"),
  listRecentPdfs: () => ipcRenderer.invoke("trexel:list-recent-pdfs"),
  openRecentPdf: filePath => ipcRenderer.invoke("trexel:open-recent-pdf", filePath),
  getRecentPdfPreview: filePath => ipcRenderer.invoke("trexel:get-recent-pdf-preview", filePath),
  rememberRecentPath: filePath => ipcRenderer.invoke("trexel:remember-recent-path", filePath),
  rememberRecentPdf: file => {
    const filePath = webUtils.getPathForFile(file);
    if (!filePath) throw new Error("The selected PDF path is unavailable.");
    return ipcRenderer.invoke("trexel:remember-recent-pdf", filePath);
  },
  removeRecentPdf: filePath => ipcRenderer.invoke("trexel:remove-recent-pdf", filePath),
  savePdfAs: (suggestedName, bytes) => ipcRenderer.invoke("trexel:save-pdf-as", { suggestedName, bytes }),
  getFirebaseConfig: () => ipcRenderer.invoke("trexel:get-firebase-config"),
  minimize: () => ipcRenderer.invoke("trexel-window:minimize"),
  toggleMaximize: () => ipcRenderer.invoke("trexel-window:toggle-maximize"),
  close: () => ipcRenderer.invoke("trexel-window:close"),
  isMaximized: () => ipcRenderer.invoke("trexel-window:is-maximized"),
  onMaximizedChange: callback => {
    if (typeof callback !== "function") throw new TypeError("A maximize-state callback is required.");
    const listener = (_event, isMaximized) => callback(isMaximized);
    ipcRenderer.on("trexel-window:maximized", listener);
    return () => ipcRenderer.removeListener("trexel-window:maximized", listener);
  }
});
