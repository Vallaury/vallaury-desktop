import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("Find", {
    search: (text: string, forward: boolean, again: boolean) => ipcRenderer.send("find", text, forward, again),
    close: () => ipcRenderer.send("find-close"),
    onCount: (show: (at: number, of: number) => void) => ipcRenderer.on("find-count", (_e, at: number, of: number) => show(at, of)),
});
