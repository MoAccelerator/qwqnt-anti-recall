import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('anti_recall_viewer', {
  getNowConfig: () => ipcRenderer.invoke('LiteLoader.anti_recall.getNowConfig'),
  getStorageStatus: () => ipcRenderer.invoke('LiteLoader.anti_recall.getStorageStatus'),
  getRecalledPage: (req: unknown) => ipcRenderer.invoke('LiteLoader.anti_recall.getRecalledPage', req),
  openMediaFile: (filePath: string) => ipcRenderer.invoke('LiteLoader.anti_recall.openMediaFile', filePath),
  revealMediaFile: (filePath: string) => ipcRenderer.invoke('LiteLoader.anti_recall.revealMediaFile', filePath),
  deleteRecalledRecord: (msgId: string) => ipcRenderer.invoke('LiteLoader.anti_recall.deleteRecalledRecord', msgId),
});
