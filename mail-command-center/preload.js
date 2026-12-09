const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('mcc', {
  getState: () => ipcRenderer.invoke('state:get'),
  addAccount: (a) => ipcRenderer.invoke('accounts:add', a),
  updateAccount: (a) => ipcRenderer.invoke('accounts:update', a),
  removeAccount: (id, clearData) => ipcRenderer.invoke('accounts:remove', { id, clearData }),
  reorder: (ids) => ipcRenderer.invoke('accounts:reorder', ids),
  layout: (l) => ipcRenderer.send('layout', l),
  modal: (open) => ipcRenderer.send('modal', open),
  action: (id, action) => ipcRenderer.send('view:action', { id, action }),
  openCalendarDay: (id, day) => ipcRenderer.send('calendar:open', { id, day }),
  getCalendars: () => ipcRenderer.invoke('calendars:get'),
  refreshCalendars: () => ipcRenderer.send('calendars:refresh'),
  saveOtherCalendar: (c) => ipcRenderer.invoke('othercal:save', c),
  removeOtherCalendar: (id) => ipcRenderer.invoke('othercal:remove', id),
  agent: {
    get: () => ipcRenderer.invoke('agent:get'),
    settings: (s) => ipcRenderer.invoke('agent:settings', s),
    scan: (days) => ipcRenderer.invoke('agent:scan', days),
    review: () => ipcRenderer.invoke('agent:review'),
    cancel: () => ipcRenderer.send('agent:cancel'),
    rule: (r) => ipcRenderer.invoke('agent:rule', r),
    approveConfident: () => ipcRenderer.invoke('agent:approve-confident'),
    person: (p) => ipcRenderer.invoke('agent:person', p),
    confirmPeople: () => ipcRenderer.invoke('agent:confirm-people'),
  },
  installUpdate: () => ipcRenderer.send('update:install'),
  openUpdatePage: () => ipcRenderer.send('update:open'),
  on: (channel, fn) => {
    const ok = ['account:update', 'nav', 'update:ready', 'update:available', 'calendars:update', 'agent:progress', 'agent:update'];
    if (ok.includes(channel)) ipcRenderer.on(channel, (_e, p) => fn(p));
  },
});
