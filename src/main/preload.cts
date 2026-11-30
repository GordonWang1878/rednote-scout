// Preload for local UI windows only (toolbar, tasks); never attached to the xhs view.
import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('rednote', {
  nav: (action: string, url?: string) => ipcRenderer.invoke('nav', action, url),
  exportNote: () => ipcRenderer.invoke('export'),
  onState: (cb: (s: unknown) => void) => ipcRenderer.on('state', (_e, s) => cb(s)),
  tasks: {
    list: () => ipcRenderer.invoke('tasks:list'),
    save: (t: unknown) => ipcRenderer.invoke('tasks:save', t),
    remove: (id: number) => ipcRenderer.invoke('tasks:delete', id),
    run: (id: number) => ipcRenderer.invoke('tasks:run', id),
  },
  resume: () => ipcRenderer.invoke('pause:resume'),
  picker: {
    get: () => ipcRenderer.invoke('picker:get'),
    exportSelected: (ids: string[]) => ipcRenderer.invoke('picker:export', ids),
    onItems: (cb: (items: unknown) => void) => ipcRenderer.on('picker:items', (_e, items) => cb(items)),
  },
  onStatus: (cb: (s: unknown) => void) => ipcRenderer.on('status', (_e, s) => cb(s)),
});
