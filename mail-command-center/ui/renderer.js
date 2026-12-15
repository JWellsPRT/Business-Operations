// Mail Command Center — UI. Owns the layout; tells the main process where to
// place each live Gmail view.

const COLORS = ['#4f8cff', '#30a46c', '#e5484d', '#f5a524', '#8e4ec6', '#12a594', '#e93d82', '#9ba1a6'];

const $ = (s) => document.querySelector(s);
let state = { accounts: [] };
const live = {}; // id -> { unread, email, error }
let selectedId = null; // the account shown in Mail view
let viewMode = 'mail'; // 'mail': one account's Gmail · 'calendar': the combined agenda · 'agent': the email agent
let hiddenCals = new Set(); // calendars switched off in the sidebar (accounts or other calendars)
let calData = { events: [], errors: [], updatedAt: null, loading: false, days: 14 };
const IS_MAC = /Mac/i.test(navigator.platform || navigator.userAgent);
const ENCRYPTED_WITH = IS_MAC ? "your Mac's Keychain" : 'your Windows login';

// Remember the open account, the Mail/Calendar view and which calendars are
// hidden between launches (per-PC conveniences only).
const SELECTED_KEY = 'mcc.selected';
const VIEW_KEY = 'mcc.view';
const HIDDEN_KEY = 'mcc.calHidden';
try {
  selectedId = localStorage.getItem(SELECTED_KEY);
  if (['calendar', 'agent'].includes(localStorage.getItem(VIEW_KEY))) viewMode = localStorage.getItem(VIEW_KEY);
  hiddenCals = new Set(JSON.parse(localStorage.getItem(HIDDEN_KEY) || '[]'));
} catch { /* storage unavailable */ }
const remember = (k, v) => { try { localStorage.setItem(k, v); } catch { /* storage unavailable */ } };

// ---------- Layout sync ----------
let rafPending = false;
function syncLayout() {
  if (rafPending) return;
  rafPending = true;
  requestAnimationFrame(() => {
    rafPending = false;
    const rects = {};
    document.querySelectorAll('.tile').forEach((tile) => {
      if (tile.offsetParent === null) return; // hidden
      const id = tile.dataset.id;
      if (live[id]?.error) return;
      const r = tile.querySelector('.slot').getBoundingClientRect();
      rects[id] = { x: r.x, y: r.y, width: r.width, height: r.height };
    });
    window.mcc.layout({ rects });
  });
}
new ResizeObserver(syncLayout).observe($('#tiles'));
window.addEventListener('resize', syncLayout);

// ---------- Rendering ----------
function render() {
  const { accounts } = state;
  const inCal = viewMode === 'calendar';
  const inAgent = viewMode === 'agent';
  if (!accounts.some((a) => a.id === selectedId)) selectedId = accounts[0]?.id ?? null;
  $('#empty').hidden = viewMode !== 'mail' || accounts.length > 0;
  document.querySelectorAll('#view-toggle [data-view]').forEach((b) => b.classList.toggle('on', b.dataset.view === viewMode));
  $('#agenda').hidden = !inCal;
  $('#agent').hidden = !inAgent;
  $('#tiles').hidden = viewMode !== 'mail';
  $('#list-label').textContent = inCal ? 'Calendars' : inAgent ? 'Accounts to audit' : 'Accounts';
  $('#btn-add').textContent = inCal ? '+ Add calendar' : '+ Add account';
  if (inCal) renderAgenda();
  if (inAgent) renderAgent();

  const list = $('#account-list');
  list.innerHTML = '';
  if (inCal) renderCalendarList(list);
  else if (inAgent) renderAgentAccounts(list);
  else accounts.forEach((a) => {
    const info = live[a.id] || {};
    const li = document.createElement('li');
    li.draggable = true;
    li.dataset.id = a.id;
    li.innerHTML = `
      <button class="nav-item ${selectedId === a.id ? 'active' : ''}">
        <span class="dot" style="background:${a.color}"></span>
        <span class="meta">
          <div class="name"></div>
          <div class="email"></div>
        </span>
        ${info.unread ? `<span class="badge">${info.unread.toLocaleString()}</span>` : ''}
      </button>`;
    li.querySelector('.name').textContent = a.label;
    const saved = state.creds?.[a.id] || {};
    li.querySelector('.email').textContent = (info.email || saved.email || 'Not signed in yet') + (saved.hasPassword ? '  🔒' : '');
    li.querySelector('.email').title = saved.hasPassword ? 'Password saved (encrypted)' : '';
    li.querySelector('button').onclick = () => select(a.id);
    li.querySelector('button').ondblclick = () => openModal(a);
    wireDrag(li);
    list.appendChild(li);
  });

  // Tiles — reuse existing DOM nodes so layout doesn't flicker
  const tiles = $('#tiles');
  const existing = Object.fromEntries([...tiles.children].map((t) => [t.dataset.id, t]));
  accounts.forEach((a) => {
    let t = existing[a.id];
    if (!t) t = makeTile(a);
    delete existing[a.id];
    updateTile(t, a);
    tiles.appendChild(t); // keeps order in sync
  });
  Object.values(existing).forEach((t) => t.remove());

  const total = Object.values(live).reduce((s, x) => s + (x.unread || 0), 0);
  $('#total-unread').textContent = inCal ? todayText() : inAgent ? agentSubtitle()
    : total ? `${total.toLocaleString()} unread across ${accounts.length}` : `${accounts.length} account${accounts.length === 1 ? '' : 's'} · inbox zero`;

  syncLayout();
}

function makeTile(a) {
  const t = document.createElement('section');
  t.className = 'tile';
  t.dataset.id = a.id;
  t.innerHTML = `
    <header class="tile-head">
      <span class="name"></span>
      <span class="email"></span>
      <span class="badge"></span>
      <span class="actions">
        <button class="icon-btn" data-act="compose" title="Compose">✎</button>
        <button class="icon-btn" data-act="back" title="Back">←</button>
        <button class="icon-btn" data-act="home" title="Inbox">⌂</button>
        <button class="icon-btn" data-act="reload" title="Reload">↻</button>
        <button class="icon-btn" data-act="edit" title="Rename / color / remove">⋯</button>
      </span>
    </header>
    <div class="slot"></div>`;
  t.querySelector('.tile-head').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act]');
    const id = t.dataset.id;
    if (!btn) return;
    const act = btn.dataset.act;
    if (act === 'edit') openModal(state.accounts.find((x) => x.id === id));
    else if (act === 'compose') window.mcc.action(id, 'compose');
    else {
      if (act === 'reload' && live[id]) delete live[id].error;
      window.mcc.action(id, act);
      render();
    }
  });
  return t;
}

function updateTile(t, a) {
  const info = live[a.id] || {};
  t.style.setProperty('--tile-color', a.color);
  t.hidden = selectedId !== a.id;
  t.querySelector('.name').textContent = a.label;
  t.querySelector('.email').textContent = info.email || '';
  const b = t.querySelector('.badge');
  b.textContent = info.unread ? info.unread.toLocaleString() : '';
  b.hidden = !info.unread;
  const slot = t.querySelector('.slot');
  slot.innerHTML = info.error ? `<div class="error">Couldn't load: ${escapeHtml(info.error)}<br>Use ↻ to retry.</div>` : '';
}

// Mail view: one account's Gmail. Calendar view: the combined agenda.
function setViewMode(mode) {
  viewMode = mode;
  remember(VIEW_KEY, mode);
  render();
  if (mode === 'calendar') refreshIfStale();
  else if (mode === 'mail' && selectedId) window.mcc.action(selectedId, 'focus');
}

// Fetch fresh events if the last refresh is more than 5 minutes old.
function refreshIfStale() {
  if (feedsTotal() && (!calData.updatedAt || Date.now() - new Date(calData.updatedAt) > 5 * 60000)) window.mcc.refreshCalendars();
}

// ---------- Combined calendar ----------
const pad = (n) => String(n).padStart(2, '0');
const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const fromKey = (k) => { const [y, m, d] = k.split('-').map(Number); return new Date(y, m - 1, d); };
const timeText = (d) => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const feedsTotal = () => Object.values(state.calendarFeeds || {}).reduce((a, b) => a + b, 0);
// Everything that can own events on the Calendar page: accounts and other calendars.
const calendarOwners = () => [
  ...state.accounts.map((a) => ({ ...a, kind: 'account' })),
  ...(state.otherCalendars || []).map((c) => ({ ...c, kind: 'other' })),
];

function agoText(iso) {
  if (!iso) return '';
  const min = Math.round((Date.now() - new Date(iso)) / 60000);
  return min < 1 ? 'just now' : min < 60 ? `${min} min ago` : `${Math.round(min / 60)} h ago`;
}

// Place each event on the days it covers within the window. Timed events show
// on their start day (or today, if they started earlier and are still going).
function eventsByDay() {
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const last = new Date(today); last.setDate(last.getDate() + (calData.days || 14));
  const days = new Map();
  const put = (k, e) => { if (!days.has(k)) days.set(k, []); days.get(k).push(e); };
  for (const e of calData.events) {
    if (hiddenCals.has(e.accountId) || !calendarOwners().some((a) => a.id === e.accountId)) continue;
    if (e.allDay) {
      for (let d = fromKey(e.start); d < fromKey(e.end); d.setDate(d.getDate() + 1)) {
        if (d >= today && d <= last) put(dayKey(d), e);
      }
    } else {
      const s = new Date(e.start);
      put(dayKey(s < today ? today : s), e);
    }
  }
  return { today, days };
}

// Calendar view's sidebar: every calendar with a show/hide switch. Accounts
// that aren't connected yet open their settings to paste the address.
function renderCalendarList(list) {
  const counts = {};
  for (const e of calData.events) counts[e.accountId] = (counts[e.accountId] || 0) + 1;
  const row = (c) => {
    const connected = (state.calendarFeeds?.[c.id] || 0) > 0;
    const shown = connected && !hiddenCals.has(c.id);
    const li = document.createElement('li');
    li.innerHTML = `
      <button class="nav-item cal-row ${shown ? 'on' : ''} ${connected ? '' : 'unconnected'}">
        <span class="check"></span>
        <span class="meta"><div class="name"></div><div class="email"></div></span>
        <span class="row-edit" title="Settings">⋯</span>
      </button>`;
    const btn = li.querySelector('button');
    btn.style.setProperty('--c', c.color);
    li.querySelector('.name').textContent = c.label;
    const n = counts[c.id] || 0;
    li.querySelector('.email').textContent = !connected ? 'Not connected · click to set up'
      : hiddenCals.has(c.id) ? 'Hidden' : `${n} event${n === 1 ? '' : 's'} in ${calData.days || 14} days`;
    const edit = () => (c.kind === 'account' ? openModal(state.accounts.find((a) => a.id === c.id)) : openCalModal(c));
    btn.title = !connected ? 'Connect this calendar' : shown ? 'Hide from the calendar' : 'Show on the calendar';
    btn.onclick = (e) => {
      if (e.target.closest('.row-edit') || !connected) return edit();
      if (hiddenCals.has(c.id)) hiddenCals.delete(c.id); else hiddenCals.add(c.id);
      remember(HIDDEN_KEY, JSON.stringify([...hiddenCals]));
      render();
    };
    list.appendChild(li);
  };
  const accts = calendarOwners().filter((c) => c.kind === 'account');
  accts.forEach(row);
  const others = calendarOwners().filter((c) => c.kind === 'other');
  if (others.length && accts.length) { // a second heading only when there are accounts above
    const lbl = document.createElement('li');
    lbl.className = 'list-label';
    lbl.textContent = 'Other calendars';
    list.appendChild(lbl);
  }
  others.forEach(row);
}

function todayText() {
  if (!feedsTotal()) return 'No calendars connected';
  if (!calData.updatedAt) return 'Loading…';
  const { today, days } = eventsByDay();
  const now = new Date();
  const left = (days.get(dayKey(today)) || []).filter((e) => e.allDay || new Date(e.end) > now).length;
  return left ? `${left} more today` : 'Nothing else today';
}

// ---------- Other-calendar dialog ----------
let editingCal = null;
let calColor = COLORS[0];
function openCalModal(c) {
  editingCal = c || null;
  $('#cal-title').textContent = editingCal ? 'Edit calendar' : 'Add a calendar';
  $('#c-save').textContent = editingCal ? 'Save' : 'Add';
  $('#c-label').value = editingCal ? editingCal.label : '';
  $('#c-feed').value = '';
  $('#c-feed').disabled = !state.secureStorage;
  $('#c-feed').placeholder = editingCal ? 'Connected. Paste a new address to replace it.' : 'webcal://p…-caldav.icloud.com/published/2/…';
  $('#c-note').textContent = state.secureStorage
    ? `Stored encrypted with ${ENCRYPTED_WITH} and only sent to the calendar's own server.`
    : "Secure storage isn't available on this computer, so calendar addresses can't be saved.";
  $('#c-note').classList.toggle('warn', !state.secureStorage);
  $('#c-delete').hidden = !editingCal;
  calColor = editingCal ? editingCal.color : COLORS[(state.otherCalendars || []).length % COLORS.length];
  const sw = $('#c-colors');
  sw.innerHTML = '';
  COLORS.forEach((col) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'swatch' + (col === calColor ? ' sel' : '');
    b.style.background = col;
    b.onclick = () => { calColor = col; sw.querySelectorAll('.swatch').forEach((x) => x.classList.toggle('sel', x === b)); };
    sw.appendChild(b);
  });
  window.mcc.modal(true);
  $('#cal-backdrop').hidden = false;
  $('#c-label').focus();
}
function closeCalModal() {
  $('#c-feed').value = '';
  $('#cal-backdrop').hidden = true;
  window.mcc.modal(false);
}
$('#cal-modal').addEventListener('submit', async (e) => {
  e.preventDefault();
  const feed = $('#c-feed').value.trim();
  const next = await window.mcc.saveOtherCalendar({ id: editingCal?.id, label: $('#c-label').value.trim(), color: calColor, feed });
  if (next.warning) { alert(next.warning); return; } // keep the dialog open to fix the address
  state = next;
  closeCalModal();
  render();
});
$('#c-cancel').onclick = closeCalModal;
$('#c-delete').onclick = async () => {
  if (!editingCal || !confirm(`Remove "${editingCal.label}" from the Calendar page?`)) return;
  state = await window.mcc.removeOtherCalendar(editingCal.id);
  closeCalModal();
  render();
};
$('#cal-backdrop').addEventListener('mousedown', (e) => { if (e.target.id === 'cal-backdrop') closeCalModal(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#cal-backdrop').hidden) closeCalModal(); });

function renderAgenda() {
  const status = $('#agenda-status'), body = $('#agenda-body'), errs = $('#agenda-errors');
  const accountsById = Object.fromEntries(calendarOwners().map((a) => [a.id, a]));
  errs.innerHTML = '';
  if (!feedsTotal()) {
    status.textContent = 'Every account, one agenda';
    body.innerHTML = `<div class="agenda-setup">
      <h2>Connect your calendars</h2>
      <p>Use <b>+ Add calendar</b> in the sidebar for any calendar with an iCal link: your personal iCloud
      calendar, or a colleague's calendar they've shared with you. No email account needed.</p>
      ${state.accounts.length ? `<p>For a Gmail account's own calendar, click the account in the sidebar and paste its
      <b>Secret address in iCal format</b> from Google Calendar's settings.</p>` : ''}
      <p class="muted">The addresses are stored encrypted on this computer and only sent to the calendar's own server.</p>
    </div>`;
    return;
  }
  if (calendarOwners().every((c) => !state.calendarFeeds?.[c.id] || hiddenCals.has(c.id))) {
    status.textContent = '';
    body.innerHTML = '<div class="agenda-setup"><h2>All calendars are hidden</h2><p>Click a calendar in the sidebar to show it.</p></div>';
    return;
  }
  status.textContent = calData.loading ? 'Refreshing…'
    : calData.updatedAt ? `Next ${calData.days || 14} days · updated ${agoText(calData.updatedAt)}` : 'Loading…';
  for (const er of calData.errors || []) {
    const a = accountsById[er.accountId];
    if (!a || hiddenCals.has(a.id)) continue;
    const div = document.createElement('div');
    div.className = 'agenda-error';
    div.innerHTML = `<span class="dot"></span><b></b> <span></span>`;
    div.querySelector('.dot').style.background = a.color;
    div.querySelector('b').textContent = `${a.label}${(state.calendarFeeds?.[a.id] || 0) > 1 ? ` (calendar ${er.feed})` : ''}:`;
    div.querySelector('span:last-child').textContent = er.message;
    errs.appendChild(div);
  }

  const { today, days } = eventsByDay();
  const now = new Date();
  body.innerHTML = '';
  const keys = [...days.keys()].sort();
  if (!keys.includes(dayKey(today))) keys.unshift(dayKey(today));
  for (const k of keys) {
    const d = fromKey(k);
    const diff = Math.round((d - today) / 86400000);
    const sec = document.createElement('section');
    sec.className = 'agenda-day' + (diff === 0 ? ' today' : '');
    const h = document.createElement('h3');
    h.textContent = diff === 0 ? 'Today' : diff === 1 ? 'Tomorrow' : d.toLocaleDateString([], { weekday: 'long' });
    const small = document.createElement('span');
    small.textContent = d.toLocaleDateString([], { month: 'short', day: 'numeric' });
    h.appendChild(small);
    sec.appendChild(h);
    const list = (days.get(k) || []).slice().sort((x, y) => (y.allDay - x.allDay) || (x.start < y.start ? -1 : 1));
    if (!list.length) {
      const p = document.createElement('p'); p.className = 'muted'; p.textContent = 'Nothing scheduled';
      sec.appendChild(p);
    }
    for (const e of list) {
      const a = accountsById[e.accountId];
      const row = document.createElement('button');
      row.className = 'agenda-event';
      if (!e.allDay && new Date(e.end) < now) row.classList.add('past');
      row.style.setProperty('--c', a.color);
      row.innerHTML = '<span class="when"></span><span class="bar"></span><span class="what"><span class="title"></span><span class="meta"></span></span>';
      row.querySelector('.when').textContent = e.allDay ? 'All day'
        : `${timeText(new Date(e.start))} – ${timeText(new Date(e.end))}`;
      row.querySelector('.title').textContent = e.title;
      row.querySelector('.meta').textContent = [a.label, e.location].filter(Boolean).join(' · ');
      if (a.kind === 'account') {
        row.title = `Open this day in ${a.label}'s Google Calendar`;
        row.onclick = () => window.mcc.openCalendarDay(a.id, k);
      } else {
        row.classList.add('no-link');
        row.title = `From ${a.label}`;
      }
      sec.appendChild(row);
    }
    body.appendChild(sec);
  }
}


const escapeHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ---------- Switch account ----------
function select(id) {
  selectedId = id;
  remember(SELECTED_KEY, id);
  render();
  window.mcc.action(id, 'focus');
}

// ---------- Drag to reorder ----------
let dragId = null;
function wireDrag(li) {
  li.addEventListener('dragstart', () => { dragId = li.dataset.id; li.classList.add('dragging'); });
  li.addEventListener('dragend', () => { li.classList.remove('dragging'); document.querySelectorAll('.drop-target').forEach((x) => x.classList.remove('drop-target')); });
  li.addEventListener('dragover', (e) => { e.preventDefault(); li.classList.add('drop-target'); });
  li.addEventListener('dragleave', () => li.classList.remove('drop-target'));
  li.addEventListener('drop', async (e) => {
    e.preventDefault();
    const ids = state.accounts.map((a) => a.id).filter((x) => x !== dragId);
    ids.splice(ids.indexOf(li.dataset.id), 0, dragId);
    state = await window.mcc.reorder(ids);
    render();
  });
}

// ---------- Modal ----------
let editing = null;
let pickedColor = COLORS[0];
function openModal(account) {
  editing = account || null;
  $('#modal-title').textContent = editing ? 'Edit account' : 'Add account';
  $('#f-save').textContent = editing ? 'Save' : 'Add & sign in';
  $('#f-label').value = editing ? editing.label : '';
  const saved = (editing && state.creds?.[editing.id]) || { email: '', hasPassword: false };
  $('#f-email').value = saved.email;
  $('#f-password').value = '';
  $('#f-password').placeholder = saved.hasPassword ? '•••••••• saved — leave blank to keep' : '';
  $('#f-forget').checked = false;
  $('#f-forget-row').hidden = !saved.hasPassword;
  const note = $('#f-secure-note');
  note.classList.toggle('warn', !state.secureStorage);
  note.textContent = state.secureStorage
    ? `Your password is encrypted with ${ENCRYPTED_WITH} and only typed into accounts.google.com.`
    : 'Secure storage isn\'t available on this computer, so passwords can\'t be saved.';
  $('#f-password').disabled = !state.secureStorage;
  const feeds = (editing && state.calendarFeeds?.[editing.id]) || 0;
  $('#f-cal').value = '';
  $('#f-cal').disabled = !state.secureStorage;
  $('#f-cal').placeholder = feeds
    ? `${feeds} calendar${feeds === 1 ? '' : 's'} connected. Paste new addresses to replace ${feeds === 1 ? 'it' : 'them'}.`
    : 'Paste the "Secret address in iCal format", one per line';
  $('#f-cal-clear').checked = false;
  $('#f-cal-clear-row').hidden = !feeds;
  $('#f-cal-note').textContent = state.secureStorage
    ? `Stored encrypted with ${ENCRYPTED_WITH}. Anyone with this address can read the calendar, so don't share it.`
    : "Secure storage isn't available on this computer, so calendar addresses can't be saved.";
  $('#f-cal-note').classList.toggle('warn', !state.secureStorage);
  $('#f-delete').hidden = !editing;
  $('#f-delete-confirm').hidden = true;
  pickedColor = editing ? editing.color : COLORS[state.accounts.length % COLORS.length];
  const sw = $('#f-colors');
  sw.innerHTML = '';
  COLORS.forEach((c) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'swatch' + (c === pickedColor ? ' sel' : '');
    b.style.background = c;
    b.onclick = () => { pickedColor = c; sw.querySelectorAll('.swatch').forEach((x) => x.classList.toggle('sel', x === b)); };
    sw.appendChild(b);
  });
  window.mcc.modal(true);
  $('#modal-backdrop').hidden = false;
  $('#f-label').focus();
}
function closeModal() {
  $('#f-password').value = '';
  $('#f-cal').value = '';
  $('#modal-backdrop').hidden = true;
  window.mcc.modal(false);
}
$('#modal').addEventListener('submit', async (e) => {
  e.preventDefault();
  const label = $('#f-label').value.trim();
  const email = $('#f-email').value.trim();
  const password = $('#f-password').value;
  $('#f-password').value = '';
  // Calendar addresses: undefined keeps what's saved; '' disconnects.
  const calText = $('#f-cal').value.trim();
  const calendarFeeds = $('#f-cal-clear').checked ? '' : calText || undefined;
  $('#f-cal').value = '';
  if (editing) {
    state = await window.mcc.updateAccount({ id: editing.id, label, color: pickedColor, email, password, forgetPassword: $('#f-forget').checked, calendarFeeds });
    if (state.warning) alert(state.warning);
    closeModal();
    render();
  } else {
    state = await window.mcc.addAccount({ label, color: pickedColor, email, password, calendarFeeds });
    if (state.warning) alert(state.warning);
    closeModal();
    select(state.accounts[state.accounts.length - 1].id); // go straight to sign-in
  }
});
$('#f-cancel').onclick = closeModal;
$('#f-delete').onclick = () => { $('#f-delete-confirm').hidden = false; };
$('#f-delete-no').onclick = () => { $('#f-delete-confirm').hidden = true; };
$('#f-delete-yes').onclick = async () => {
  const id = editing.id;
  state = await window.mcc.removeAccount(id, $('#f-clear').checked);
  delete live[id];
  closeModal();
  render();
};
$('#modal-backdrop').addEventListener('mousedown', (e) => { if (e.target.id === 'modal-backdrop') closeModal(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#modal-backdrop').hidden) closeModal(); });

// ---------- Controls ----------
$('#btn-add').onclick = () => (viewMode === 'calendar' ? openCalModal() : openModal());
$('#btn-add-empty').onclick = () => openModal();
document.querySelectorAll('#view-toggle [data-view]').forEach((b) => { b.onclick = () => setViewMode(b.dataset.view); });
$('#btn-cal-refresh').onclick = () => window.mcc.refreshCalendars();
window.mcc.on('calendars:update', (data) => { calData = data; render(); });
setInterval(() => { if (viewMode === 'calendar') render(); }, 60000); // keep "updated … ago" and today's count current

// ---------- Events from main ----------
window.mcc.on('account:update', (p) => {
  live[p.id] = { ...live[p.id], ...p };
  if (p.unread !== undefined || p.email) delete live[p.id].error;
  render();
});
window.mcc.on('nav', (n) => {
  if (!$('#modal-backdrop').hidden) return;
  if (n.add) return openModal();
  if (n.reload && viewMode === 'calendar') return window.mcc.refreshCalendars();
  if (n.reload && selectedId) window.mcc.action(selectedId, 'reload');
});

// ---------- Updates ----------
// Windows: the update is downloaded and installs on restart.
window.mcc.on('update:ready', ({ version }) => {
  $('#update-title').textContent = 'Update ready';
  $('#update-version').textContent = ` · version ${version}`;
  $('#btn-update').textContent = 'Restart to update';
  $('#btn-update').onclick = () => window.mcc.installUpdate();
  $('#update-banner').hidden = false;
});
// macOS: a newer version exists; the button opens the download page.
window.mcc.on('update:available', ({ version }) => {
  $('#update-title').textContent = `Version ${version} available`;
  $('#update-version').textContent = '';
  $('#btn-update').textContent = 'Download';
  $('#btn-update').onclick = () => window.mcc.openUpdatePage();
  $('#update-banner').hidden = false;
});

// ---------- Email agent ----------
// Step 1 connect Claude, step 2 scan + AI review, step 3 approve rules.
let agent = null; // state from the main process (never includes the API key)
let agentJob = null; // { kind, text, done, total } while scanning or reviewing
let rulesTab = 'review';
let rulesQuery = '';
let rulesLimit = 150;
const VERDICTS = { skip: 'Skip', skip_unless: 'Skip unless…', triage: 'Always triage' };
const money = (n) => (n < 0.01 && n > 0 ? '<$0.01' : `$${n.toFixed(2)}`);

const JOB_TEXT = { scan: 'Scanning mailboxes…', review: 'Claude is reviewing…', check: 'Checking inboxes…', summarize: 'Claude is triaging…', ask: 'Claude is answering…', done: 'Updating Gmail…' };
function agentSubtitle() {
  if (!agent) return '';
  if (agentJob) return JOB_TEXT[agentJob.kind] || 'Working…';
  const needs = agent.triage.threads.filter((t) => t.bucket === 'needs_you' && !t.done).length;
  if (agent.triage.checkedAt) return `${needs} need${needs === 1 ? 's' : ''} you${agent.triage.proposals.length ? ` · ${agent.triage.proposals.length} suggestion${agent.triage.proposals.length === 1 ? '' : 's'}` : ''}`;
  const n = agent.senders.length;
  if (!n) return 'Not set up yet';
  const approved = agent.senders.filter((x) => x.approved).length;
  return `${approved} of ${n} sender rules approved`;
}

// Sidebar in Agent view: which accounts the scan covers.
function renderAgentAccounts(list) {
  const excluded = new Set(agent?.settings.excluded || []);
  state.accounts.forEach((a) => {
    const on = !excluded.has(a.id);
    const st = agent?.scan.accounts?.[a.id];
    const li = document.createElement('li');
    li.innerHTML = `
      <button class="nav-item cal-row ${on ? 'on' : ''}">
        <span class="check"></span>
        <span class="meta"><div class="name"></div><div class="email"></div></span>
      </button>`;
    const btn = li.querySelector('button');
    btn.style.setProperty('--c', a.color);
    li.querySelector('.name').textContent = a.label;
    const em = li.querySelector('.email');
    em.textContent = !on ? 'Not included'
      : !st ? 'Not scanned yet'
        : st.status === 'error' ? `Couldn't scan: ${st.error}`
          : `${st.conversations} conversations scanned`;
    if (st?.status === 'error') em.title = st.error;
    btn.onclick = async () => {
      if (agentJob) return;
      if (excluded.has(a.id)) excluded.delete(a.id); else excluded.add(a.id);
      agent = await window.mcc.agent.settings({ excluded: [...excluded] }); agentJob = agent.job || null;
      render();
    };
    list.appendChild(li);
  });
}

// Settings fields are filled from saved values only when the page loads or
// after saving, so a re-render never overwrites what you're typing.
function fillAgentSettings() {
  if (!agent) return;
  const sel = $('#ai-model');
  sel.innerHTML = '';
  for (const [id, label] of Object.entries(agent.models)) {
    const o = document.createElement('option');
    o.value = id; o.textContent = label;
    sel.appendChild(o);
  }
  sel.value = agent.settings.model;
  $('#ai-profile').value = agent.settings.profile;
  $('#ai-key').value = '';
  $('#ai-key').placeholder = agent.settings.hasKey ? `Saved (${agent.settings.keyHint}). Paste a new key to replace it.` : 'sk-ant-…';
  $('#ai-forget').checked = false;
  $('#ai-forget-row').hidden = !agent.settings.hasKey;
}

function renderAgent() {
  if (!agent) return;
  const s = agent.settings;
  if (!agentTab) agentTab = s.hasKey && agent.scan.scannedAt ? 'triage' : 'setup';
  for (const b of document.querySelectorAll('#agent-tabs .tab')) b.classList.toggle('on', b.dataset.tab === agentTab);
  $('#agent-triage').hidden = agentTab !== 'triage';
  $('#agent-setup').hidden = agentTab !== 'setup';
  $('#agent-sub').textContent = agentTab === 'triage'
    ? 'What in your inboxes needs you, summarized by Claude, with a quote from the email as evidence.'
    : 'Teach the agent who matters to you and which senders it can safely skip.';
  renderTriage();
  $('#ai-note').textContent = s.hasKey
    ? `Key saved, encrypted with ${ENCRYPTED_WITH}.${s.spentUSD ? ` Spent so far: ${money(s.spentUSD)}.` : ''}`
    : `Create a key at console.anthropic.com → API keys. It's stored encrypted with ${ENCRYPTED_WITH}.`;

  const busy = !!agentJob;
  $('#audit-scan').disabled = busy || !state.accounts.length;
  $('#audit-scan').textContent = agent.scan.scannedAt ? 'Scan again' : 'Scan mailboxes';
  $('#audit-cancel').hidden = !busy;
  const todo = agent.unreviewed + agent.peopleUnreviewed;
  $('#audit-review').hidden = busy || !todo;
  $('#audit-review').disabled = !s.hasKey;
  $('#audit-review').textContent = `Review ${[
    agent.peopleUnreviewed && `${agent.peopleUnreviewed} ${agent.peopleUnreviewed === 1 ? 'person' : 'people'}`,
    agent.unreviewed && `${agent.unreviewed} sender${agent.unreviewed === 1 ? '' : 's'}`,
  ].filter(Boolean).join(' and ')} with Claude (about ${money(agent.estimateUSD)})`;
  $('#audit-review').title = s.hasKey ? '' : 'Add your API key in step 1 first';

  const prog = $('#audit-progress');
  prog.hidden = !busy || !['scan', 'review'].includes(agentJob.kind);
  if (!prog.hidden) {
    const pct = agentJob.total ? Math.round((agentJob.done / agentJob.total) * 100) : 0;
    prog.querySelector('.bar span').style.width = `${Math.max(3, pct)}%`;
    prog.querySelector('.text').textContent = agentJob.text || '';
  }

  const sum = $('#audit-summary');
  sum.innerHTML = '';
  if (agent.scan.scannedAt && !busy) {
    const n = agent.senders.length;
    const p = document.createElement('div');
    const np = agent.people.length;
    p.textContent = `Last scan ${new Date(agent.scan.scannedAt).toLocaleString()} (${agent.scan.days} days): ${np} ${np === 1 ? 'person' : 'people'} you work with and ${n} bulk sender${n === 1 ? '' : 's'} found`
      + (todo ? `; ${todo} not reviewed by Claude yet.` : ', all reviewed.');
    sum.appendChild(p);
    for (const st of Object.values(agent.scan.accounts || {})) {
      if (st.status !== 'error') continue;
      const e = document.createElement('div');
      e.className = 'acct-status error';
      e.textContent = `${st.label}: ${st.error}`;
      sum.appendChild(e);
    }
  }

  $('#people-card').hidden = !agent.people.length;
  renderPeople();
  $('#rules-card').hidden = !agent.senders.some((x) => x.verdict);
  renderRules();
}

// ---------- Triage ----------
let agentTab = (() => { try { return localStorage.getItem('mcc.agentTab'); } catch { return null; } })();
const openSections = { needs_you: true, unread_later: false, fyi: true, low: false, skipped: false, unsorted: true, done: false };
const TRI_SECTIONS = [
  ['needs_you', 'Needs you'], ['fyi', 'FYI'], ['unsorted', 'Not summarized yet'], ['unread_later', "Couldn't read yet"], ['low', 'Low priority'],
  ['skipped', 'Skipped by your filters'], ['done', 'Done'],
];
const MOVE_TO = { needs_you: 'Needs you', fyi: 'FYI', low: 'Low priority' };
const URGENCY = { today: 'today', this_week: 'this week' };
let triControlsFilled = false;

function shortWhen(w) {
  const d = new Date(String(w || '').replace(' at ', ' '));
  if (Number.isNaN(d.getTime())) return w || '';
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    : d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

function fillTriageControls() {
  const tr = agent.triage;
  $('#tri-unread').value = tr.unreadOnly === false ? '0' : '1';
  $('#tri-days').value = String(tr.days ?? 7);
  $('#tri-cap').value = String(tr.capUSD);
  $('#tri-full').checked = tr.fullText !== false;
  $('#tri-archive').checked = tr.archiveOnDone;
  $('#watch-on').checked = !!agent.watch.enabled;
  $('#watch-min').value = String(agent.watch.minutes);
  $('#watch-max').value = String(agent.watch.dailyUSD);
  triControlsFilled = true;
}

function renderTriage() {
  const tr = agent.triage;
  if (!triControlsFilled) fillTriageControls();
  const busy = !!agentJob;
  const mine = busy && ['check', 'summarize'].includes(agentJob.kind);
  $('#tri-check').disabled = busy || !state.accounts.length;
  $('#tri-check').textContent = tr.checkedAt ? 'Check again' : 'Check inbox';
  $('#tri-cancel').hidden = !mine;
  $('#tri-run').hidden = busy || !tr.pending;
  $('#tri-run').disabled = !agent.settings.hasKey;
  $('#tri-run').title = agent.settings.hasKey ? '' : 'Add your API key in Setup first';
  $('#tri-cap-row').hidden = $('#tri-run').hidden;
  const cap = Number($('#tri-cap').value) || Infinity;
  $('#tri-run').textContent = tr.estimateUSD > cap
    ? `Summarize the most important of ${tr.pending} with Claude (all would be about ${money(tr.estimateUSD)})`
    : `Summarize ${tr.pending} with Claude (about ${money(tr.estimateUSD)})`;
  const prog = $('#tri-progress');
  prog.hidden = !mine;
  if (mine) {
    const pct = agentJob.total ? Math.round((agentJob.done / agentJob.total) * 100) : 0;
    prog.querySelector('.bar span').style.width = `${Math.max(3, pct)}%`;
    prog.querySelector('.text').textContent = agentJob.text || '';
  }
  const sum = $('#tri-summary');
  sum.innerHTML = '';
  if (busy && !mine) {
    const d = document.createElement('div');
    d.textContent = `Working: ${agentJob.text || JOB_TEXT[agentJob.kind] || '…'}`;
    sum.appendChild(d);
  }
  if (tr.checkedAt && !mine) {
    const n = (b) => tr.threads.filter((t) => t.bucket === b && !t.done).length;
    const d = document.createElement('div');
    d.textContent = `Checked ${new Date(tr.checkedAt).toLocaleString()}: ${tr.threads.length} thread${tr.threads.length === 1 ? '' : 's'}, `
      + `${n('skipped')} skipped by your filters${tr.pending ? `, ${tr.pending} waiting to be summarized` : ''}.`
      + (tr.corrections ? ` Claude is following ${tr.corrections} correction${tr.corrections === 1 ? '' : 's'} you made.` : '');
    sum.appendChild(d);
    for (const st of Object.values(tr.accounts || {})) {
      if (st.status !== 'error') continue;
      const e = document.createElement('div');
      e.className = 'acct-status error';
      e.textContent = `${st.label}: ${st.error}`;
      sum.appendChild(e);
    }
  } else if (!tr.checkedAt && !mine) {
    sum.textContent = agent.scan.scannedAt
      ? 'Checking reads the list of threads in your inboxes and applies your people and filters. It\'s free; Claude is only used when you summarize.'
      : 'Set up your people and filters in Setup first, so the triage knows what to skip.';
  }
  const w = agent.watch;
  const today = w.day === new Date().toDateString() ? w.spentToday : 0;
  $('#watch-note').textContent = w.enabled
    ? `Runs while Mail Command Center is open. Today: ${money(today)} of ${money(w.dailyUSD)} spent.`
      + (w.lastRun ? ` Last check ${new Date(w.lastRun).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}${w.lastResult ? `: ${w.lastResult}` : ''}.` : ' First check in a moment.')
    : '';

  $('#trouble-row').hidden = !agent.problems;
  $('#trouble-text').textContent = `${agent.problems} Gmail step${agent.problems === 1 ? '' : 's'} didn't work. Copy the details (button names and page layout only, no email content) and send them to the developer.`;

  renderProposals();

  const box = $('#tri-results');
  box.innerHTML = '';
  const groups = Object.fromEntries(TRI_SECTIONS.map(([k]) => [k, []]));
  for (const t of tr.threads) groups[t.done ? 'done' : t.bucket || 'unsorted'].push(t);
  const rank = (t) => (t.result?.urgency === 'today' ? 4 : 0) + (t.keyPerson ? 2 : 0) + (t.unread ? 1 : 0);
  groups.needs_you.sort((a, b) => rank(b) - rank(a));
  for (const [k, label] of TRI_SECTIONS) {
    const items = groups[k];
    if (!items.length) continue;
    const det = document.createElement('details');
    det.className = `card tri-section tri-${k}`;
    det.open = openSections[k];
    det.ontoggle = () => { openSections[k] = det.open; };
    const sm = document.createElement('summary');
    sm.innerHTML = '<h2></h2>';
    sm.querySelector('h2').textContent = `${label} `;
    const c = document.createElement('b'); c.className = 'count'; c.textContent = items.length;
    sm.querySelector('h2').appendChild(c);
    det.appendChild(sm);
    for (const t of items) det.appendChild(triItem(t));
    box.appendChild(det);
  }
}

function triItem(t) {
  const el = document.createElement('div');
  el.className = 'titem' + (t.unread ? ' unread' : '');
  el.dataset.key = t.key;
  el.innerHTML = `
    <div class="tmeta"><span class="dot"></span><span class="acct"></span><span class="from"></span><span class="when"></span></div>
    <div class="tsubj"></div>
    <div class="tsum"></div>
    <div class="tact"></div>
    <div class="twhy"></div>
    <div class="tbtns">
      <button class="t-open">Open</button>
      <button class="t-done"></button>
      <select class="t-move"><option value="">Move to…</option></select>
      <button class="t-asktoggle">✦ Ask Claude</button>
    </div>
    <div class="task" hidden>
      <div class="tchips"></div>
      <div class="tqrow"><input class="tq" type="search" placeholder="Ask anything about this email, e.g. did Andy get an answer?" /><button class="t-ask primary">Ask</button></div>
    </div>
    <div class="tanswer" hidden></div>`;
  const acct = state.accounts.find((a) => a.id === t.account);
  el.querySelector('.dot').style.background = acct?.color || '#888';
  el.querySelector('.acct').textContent = t.accountLabel;
  el.querySelector('.from').textContent = t.fromYou ? 'You' : t.fromName || t.from;
  el.querySelector('.from').title = t.from;
  el.querySelector('.when').textContent = shortWhen(t.when);
  const meta = el.querySelector('.tmeta');
  const badge = (cls, text) => { const b = document.createElement('span'); b.className = `tbadge ${cls}`; b.textContent = text; meta.appendChild(b); };
  if (t.keyPerson) badge('key', 'key person');
  if (t.result && URGENCY[t.result.urgency] && t.bucket === 'needs_you') badge(t.result.urgency, URGENCY[t.result.urgency]);
  if (t.movedByYou) badge('you', 'moved by you');
  if (!t.fromYou && !t.done) {
    if (t.unread) badge('unread', 'unread');
    else if (t.replied) badge('replied', 'you replied');
    else badge('noreply', 'read · no reply yet');
  }
  el.querySelector('.tsubj').textContent = t.subject || '(no subject)';
  const r = t.result;
  el.querySelector('.tsum').textContent = r ? r.summary : t.snippet;
  el.querySelector('.tact').textContent = r?.action ? `→ ${r.action}` : '';
  el.querySelector('.tact').hidden = !r?.action;
  const why = el.querySelector('.twhy');
  if (t.bucket === 'skipped') why.textContent = `Skipped: ${t.ruleWhy}`;
  else if (t.filtered && !r) why.textContent = `Your filters skipped this (${t.ruleWhy}); you moved it here. It will be summarized next time.`;
  else if (r) {
    why.textContent = r.why;
    if (r.evidence) {
      const q = document.createElement('q');
      q.textContent = r.evidence;
      why.append(' · ', q);
      if (!r.evidenceOk) {
        const w = document.createElement('span');
        w.className = 'warn';
        w.textContent = ' ⚠ not found word for word in the email; check it';
        why.appendChild(w);
      }
    }
    if (t.bucket === 'unread_later') why.append(" · Gmail couldn't open the email, so this is a guess from the preview line; it will be read again next run");
    else if (r.previewOnly) why.append(' · judged from the preview line only');
    if (r.confidence === 'low') why.append(' · low confidence');
  } else why.textContent = t.ruleWhy ? `Let through: ${t.ruleWhy}` : '';
  el.querySelector('.t-open').onclick = () => {
    window.mcc.agent.openThread(t.account, t.thread);
    select(t.account);
    setViewMode('mail');
  };
  const done = el.querySelector('.t-done');
  done.textContent = doingKey === t.key ? (t.done ? 'Putting back…' : 'Archiving…') : t.done ? 'Not done' : 'Done';
  done.title = agent.triage.archiveOnDone ? (t.done ? 'Show it again here and move it back to the Gmail inbox' : 'Mark read and archive in Gmail') : '';
  done.disabled = !!agentJob;
  if (agentJob && doingKey !== t.key) done.title = `Waiting for the current job: ${JOB_TEXT[agentJob.kind] || 'working…'}`;
  done.onclick = () => setDone(t, !t.done);
  const mv = el.querySelector('.t-move');
  for (const [b, label] of Object.entries(MOVE_TO)) {
    if (b === t.bucket) continue;
    const o = document.createElement('option'); o.value = b; o.textContent = label;
    mv.appendChild(o);
  }
  mv.onchange = async () => { if (!mv.value) return; agent = await window.mcc.agent.triageMove(t.key, mv.value); agentJob = agent.job || null; render(); };
  wireAsk(el, t);
  return el;
}

let doingKey = null;
async function setDone(t, done) {
  if (agentJob) return;
  doingKey = t.key;
  agentJob = { kind: 'done', text: '', done: 0, total: 1 };
  render();
  agent = await window.mcc.agent.triageDone(t.key, done); agentJob = agent.job || null;
  doingKey = null;
  if (agent.warning) alert(agent.warning);
  render();
}
$('#trouble-copy').onclick = async () => {
  const text = await window.mcc.agent.troubleshooting();
  try { await navigator.clipboard.writeText(text); $('#trouble-copy').textContent = 'Copied'; } catch { alert(text); }
  setTimeout(() => { $('#trouble-copy').textContent = 'Copy troubleshooting info'; }, 2000);
};
$('#trouble-clear').onclick = async () => { agent = await window.mcc.agent.clearTroubleshooting(); agentJob = agent.job || null; render(); };
$('#tri-archive').onchange = async () => { agent = await window.mcc.agent.archiveOnDone($('#tri-archive').checked); agentJob = agent.job || null; render(); };

// ---------- Ask Claude about one email ----------
const QUICK_ASKS = [
  ['Taken care of?', 'Has this been taken care of? Check for a later confirmation, my reply, or a reminder that it is still pending.'],
  ['What do they want?', 'What exactly is being asked of me, by whom, and by when?'],
  ['Draft a reply', 'Draft a short reply from me.'],
];
const ASK_STATUS = { done: ['done', 'Taken care of'], not_done: ['not-done', 'Not done yet'], unclear: ['unclear', 'Unclear'] };
let askingKey = null;
const askOpen = new Set();
const askDrafts = new Map(); // what you've typed, kept across re-renders

function wireAsk(el, t) {
  const box = el.querySelector('.task');
  const toggle = el.querySelector('.t-asktoggle');
  box.hidden = !askOpen.has(t.key) && askingKey !== t.key;
  toggle.onclick = () => { if (askOpen.has(t.key)) askOpen.delete(t.key); else askOpen.add(t.key); box.hidden = !askOpen.has(t.key); if (!box.hidden) box.querySelector('.tq').focus(); };
  const input = box.querySelector('.tq');
  const go = async (question) => {
    if (!question.trim() || agentJob) return;
    askingKey = t.key;
    askOpen.add(t.key);
    agentJob = { kind: 'ask', text: 'Starting…', done: 0, total: 1 };
    render();
    agent = await window.mcc.agent.ask(t.key, question); agentJob = agent.job || null;
    askingKey = null;
    if (agent.warning) alert(agent.warning);
    render();
  };
  const chips = box.querySelector('.tchips');
  for (const [label, q] of QUICK_ASKS) {
    const b = document.createElement('button');
    b.textContent = label;
    b.disabled = !!agentJob || !agent.settings.hasKey;
    b.onclick = () => go(q);
    chips.appendChild(b);
  }
  input.value = askDrafts.get(t.key) || '';
  input.oninput = () => askDrafts.set(t.key, input.value);
  input.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); askDrafts.delete(t.key); go(input.value); } };
  box.querySelector('.t-ask').disabled = !!agentJob || !agent.settings.hasKey;
  box.querySelector('.t-ask').onclick = () => { askDrafts.delete(t.key); go(input.value); };

  const out = el.querySelector('.tanswer');
  if (askingKey === t.key) {
    out.hidden = false;
    out.innerHTML = '<div class="asking"></div>';
    out.querySelector('.asking').textContent = `✦ ${agentJob?.text || 'Claude is looking…'}`;
    return;
  }
  const a = t.asks[t.asks.length - 1];
  if (!a) return;
  out.hidden = false;
  out.innerHTML = `
    <div class="ahead"><span class="aq"></span><span class="astatus"></span></div>
    <div class="atext"></div>
    <ul class="asrc"></ul>
    <div class="ameta"><span></span><button class="a-copy">Copy</button><button class="a-done" hidden>Mark done</button></div>`;
  out.querySelector('.aq').textContent = `✦ ${QUICK_ASKS.find(([, q]) => q === a.q)?.[0] || a.q}`;
  const st = ASK_STATUS[a.status];
  if (st) { const b = out.querySelector('.astatus'); b.className = `astatus tbadge ${st[0]}`; b.textContent = st[1]; }
  out.querySelector('.atext').textContent = a.answer;
  const ul = out.querySelector('.asrc');
  for (const src of a.sources || []) {
    const li = document.createElement('li');
    const q = document.createElement('q');
    q.textContent = src.quote;
    li.append(`${src.label}: `, q);
    ul.appendChild(li);
  }
  out.querySelector('.ameta span').textContent = `${a.readFull ? 'Read the whole thread' : 'Thread preview only'} · checked ${a.relatedCount} related email${a.relatedCount === 1 ? '' : 's'} · ${money(a.cost || 0)} · ${new Date(a.at).toLocaleString()}`;
  out.querySelector('.a-copy').onclick = () => navigator.clipboard.writeText(a.answer).catch(() => {});
  const md = out.querySelector('.a-done');
  md.hidden = a.status !== 'done' || t.done;
  md.onclick = () => setDone(t, true);
}

const CHANGE_TEXT = {
  triage: 'Always read', skip: 'Skip', skip_unless: 'Skip unless it mentions', key: 'Key person', normal: 'Normal', noise: 'Noise',
};
function renderProposals() {
  const list = agent.triage.proposals;
  $('#proposals-card').hidden = !list.length;
  const badge = $('#setup-badge');
  badge.hidden = !list.length;
  badge.textContent = list.length;
  badge.title = `${list.length} suggested change${list.length === 1 ? '' : 's'} waiting for you`;
  const box = $('#proposals-list');
  box.innerHTML = '';
  for (const p of list) {
    const el = document.createElement('div');
    el.className = 'proposal';
    el.dataset.id = p.id;
    el.innerHTML = `
      <div class="ptop"><span class="pkind"></span><b class="ptarget"></b></div>
      <div class="pchange"><span class="pnow"></span> → <b class="pnew"></b></div>
      <div class="pwhy"></div>
      <details><summary>Examples</summary><ul></ul></details>
      <div class="pbtns"><button class="primary p-accept">Accept</button><button class="p-dismiss">Dismiss</button></div>`;
    el.querySelector('.pkind').textContent = p.kind === 'subject' ? 'Emails from' : p.kind === 'sender' ? (p.target.startsWith('*@') ? 'Sender domain' : 'Sender') : 'Person';
    el.querySelector('.ptarget').textContent = (p.target.startsWith('*@') ? `any address at ${p.target.slice(2)}` : p.target)
      + (p.kind === 'subject' ? ` with a subject containing ${p.subjectHas.map((x) => `"${x}"`).join(' or ')}` : '');
    el.querySelector('.pnow').textContent = p.current;
    el.querySelector('.pnew').textContent = `${CHANGE_TEXT[p.change]}${p.change === 'skip_unless' ? `: ${p.phrases.join(', ')}` : ''}${p.role ? ` (${p.role})` : ''}`;
    el.querySelector('.pwhy').textContent = `${p.reason}${p.confidence === 'low' ? ' · low confidence' : ''}`;
    const ul = el.querySelector('ul');
    for (const x of p.examples || []) { const li = document.createElement('li'); li.textContent = x; ul.appendChild(li); }
    el.querySelector('.p-accept').onclick = async () => { agent = await window.mcc.agent.proposal(p.id, true); agentJob = agent.job || null; render(); };
    el.querySelector('.p-dismiss').onclick = async () => { agent = await window.mcc.agent.proposal(p.id, false); agentJob = agent.job || null; render(); };
    box.appendChild(el);
  }
}

for (const b of document.querySelectorAll('#agent-tabs .tab')) {
  b.onclick = () => { agentTab = b.dataset.tab; remember('mcc.agentTab', agentTab); render(); };
}
const triOptions = () => ({ days: Number($('#tri-days').value), unreadOnly: $('#tri-unread').value === '1', fullText: $('#tri-full').checked });
$('#tri-check').onclick = async () => {
  agentJob = { kind: 'check', text: 'Starting…', done: 0, total: 1 };
  render();
  agent = await window.mcc.agent.triageCheck(triOptions()); agentJob = agent.job || null;
  if (agent.warning) alert(agent.warning);
  render();
};
$('#tri-run').onclick = async () => {
  agentJob = { kind: 'summarize', text: 'Starting…', done: 0, total: 1 };
  render();
  agent = await window.mcc.agent.triageRun(Number($('#tri-cap').value)); agentJob = agent.job || null;
  if (agent.warning) alert(agent.warning);
  render();
};
$('#tri-cancel').onclick = () => window.mcc.agent.cancel();
$('#tri-cap').oninput = () => renderTriage();
const saveWatch = async () => {
  agent = await window.mcc.agent.watch({
    enabled: $('#watch-on').checked, minutes: Number($('#watch-min').value), dailyUSD: Number($('#watch-max').value),
  });
  agentJob = agent.job || null;
  render();
};
$('#watch-on').onchange = saveWatch;
$('#watch-min').onchange = saveWatch;
$('#watch-max').onchange = saveWatch;
window.mcc.on('agent:show-triage', () => { agentTab = 'triage'; setViewMode('agent'); });

// ---------- Drafts ----------
// Changing a pill, role or phrases only edits a draft: the row stays where it
// is, marked "changed", until you tick its checkbox. Then the change is saved
// and the row moves to wherever it now belongs.
const ruleDrafts = new Map();
const personDrafts = new Map();
const phraseList = (v) => String(v || '').split(',').map((t) => t.trim().toLowerCase()).filter(Boolean).join(', ');

function showDraftState(row, dirty, undo) {
  row.classList.toggle('dirty', dirty);
  const note = row.querySelector('.draft-note');
  note.hidden = !dirty;
  note.querySelector('button').onclick = undo;
  const ok = row.querySelector('.approve');
  if (dirty) { ok.checked = false; ok.disabled = false; ok.title = 'Save this change'; }
}
function blockEnter(input) {
  input.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); input.blur(); } };
}
const DRAFT_NOTE = '<div class="draft-note" hidden>Changed — tick the box to save <button type="button" class="link">Undo</button></div>';

// ---------- Your people ----------
let peopleTab = 'key';
let peopleQuery = '';
let peopleLimit = 150;
const TIER_LABELS = { key: 'Key', normal: 'Normal', noise: 'Noise' };

function renderPeople() {
  const all = agent.people;
  const groups = {
    key: { label: 'Key', items: all.filter((p) => p.tier === 'key') },
    normal: { label: 'Normal', items: all.filter((p) => p.tier === 'normal') },
    noise: { label: 'Noise', items: all.filter((p) => p.tier === 'noise') },
    review: { label: 'Not confirmed', items: all.filter((p) => !p.confirmed) },
    all: { label: 'All', items: all },
  };
  const tabs = $('#people-tabs');
  tabs.innerHTML = '';
  for (const [k, g] of Object.entries(groups)) {
    const b = document.createElement('button');
    b.className = 'tab' + (peopleTab === k ? ' on' : '');
    b.textContent = g.label;
    const n = document.createElement('b'); n.textContent = g.items.length;
    b.appendChild(n);
    b.onclick = () => { peopleTab = k; peopleLimit = 150; renderPeople(); };
    tabs.appendChild(b);
  }
  const confident = all.filter((p) => !p.confirmed && p.tier && p.confidence === 'high').length;
  $('#people-confirm').disabled = !confident;
  $('#people-confirm').textContent = `Confirm all high-confidence (${confident})`;
  const q = peopleQuery.toLowerCase();
  const items = groups[peopleTab].items.filter((p) => !q
    || [p.email, p.role, ...p.names].some((t) => String(t || '').toLowerCase().includes(q)));
  const list = $('#people-list');
  list.innerHTML = '';
  if (!items.length) {
    const p = document.createElement('p');
    p.className = 'muted';
    p.style.padding = '12px 4px';
    p.textContent = all.some((x) => x.tier) || q ? 'Nobody here.' : 'Run "Review with Claude" for suggestions, or set tiers yourself in the All tab.';
    list.appendChild(p);
  }
  items.slice(0, peopleLimit).forEach((p) => list.appendChild(personRow(p)));
  if (items.length > peopleLimit) {
    const more = document.createElement('div');
    more.className = 'rules-more';
    const b = document.createElement('button');
    b.textContent = `Show ${Math.min(150, items.length - peopleLimit)} more of ${items.length - peopleLimit}`;
    b.onclick = () => { peopleLimit += 150; renderPeople(); };
    more.appendChild(b);
    list.appendChild(more);
  }
}

function personRow(p) {
  const row = document.createElement('div');
  row.className = 'rule';
  row.dataset.email = p.email;
  row.innerHTML = `
    <div class="who">
      <div class="name"></div><div class="addr"></div>
      <div class="stats"></div>
    </div>
    <div class="decide">
      <div class="choices"></div>
      <input class="role" placeholder="Role, e.g. machine shop lead" />
      <div class="why"></div>
      ${DRAFT_NOTE}
    </div>
    <input type="checkbox" class="approve" title="Confirmed" />
    <details><summary>Recent subjects</summary><ul></ul></details>`;
  row.querySelector('.name').textContent = p.names[0] || p.email;
  if (p.team) {
    const t = document.createElement('span'); t.className = 'team-tag'; t.textContent = 'team';
    row.querySelector('.name').appendChild(t);
  }
  row.querySelector('.addr').textContent = p.email;
  row.querySelector('.stats').textContent = [
    p.sentTo ? `you wrote ${p.sentTo}` : 'you never wrote', `they wrote ${p.received}`, p.accounts.join(', '),
  ].filter(Boolean).join(' · ');
  const d = personDrafts.get(p.email) || {};
  const tier = d.tier ?? p.tier;
  const update = (change) => {
    const next = { ...(personDrafts.get(p.email) || {}), ...change };
    if (next.tier === p.tier) delete next.tier;
    if (next.role !== undefined && next.role.trim() === (p.role || '')) delete next.role;
    if (Object.keys(next).length) personDrafts.set(p.email, next); else personDrafts.delete(p.email);
  };
  const undo = () => { personDrafts.delete(p.email); row.replaceWith(personRow(p)); };
  const choices = row.querySelector('.choices');
  for (const [t, label] of Object.entries(TIER_LABELS)) {
    const b = document.createElement('button');
    b.className = 'pill' + (tier === t ? ' on' : '');
    b.dataset.t = t;
    b.textContent = label;
    b.onclick = () => { update({ tier: t }); row.replaceWith(personRow(p)); };
    choices.appendChild(b);
  }
  const role = row.querySelector('.role');
  role.value = d.role ?? (p.role || '');
  blockEnter(role);
  role.oninput = () => { update({ role: role.value }); showDraftState(row, personDrafts.has(p.email), undo); };
  const why = row.querySelector('.why');
  why.textContent = p.decidedBy === 'you' ? 'Set by you' : p.reason ? `Claude: ${p.reason}` : '';
  if (p.decidedBy !== 'you' && p.confidence) {
    const c = document.createElement('span');
    c.className = `conf ${p.confidence}`;
    c.textContent = `${p.confidence} confidence`;
    why.appendChild(c);
  }
  const ok = row.querySelector('.approve');
  ok.checked = !!p.confirmed;
  ok.disabled = !p.tier;
  ok.onchange = async () => {
    const draft = personDrafts.get(p.email);
    if (draft && !ok.checked) return;
    personDrafts.delete(p.email);
    agent = await window.mcc.agent.person({ email: p.email, ...(draft || {}), confirmed: draft ? true : ok.checked }); agentJob = agent.job || null;
    render();
  };
  showDraftState(row, personDrafts.has(p.email), undo);
  const ul = row.querySelector('ul');
  for (const m of p.samples || []) {
    const li = document.createElement('li');
    li.textContent = m.subject || '(no subject)';
    ul.appendChild(li);
  }
  if (!(p.samples || []).length) row.querySelector('details').hidden = true;
  return row;
}

$('#people-search').oninput = (e) => { peopleQuery = e.target.value; peopleLimit = 150; renderPeople(); };
$('#people-confirm').onclick = async () => { agent = await window.mcc.agent.confirmPeople(); agentJob = agent.job || null; render(); };
$('#person-add').onclick = async () => {
  const email = $('#person-add-email').value.trim();
  if (!email) return;
  agent = await window.mcc.agent.person({ email, add: true, tier: $('#person-add-tier').value, role: $('#person-add-role').value }); agentJob = agent.job || null;
  if (agent.warning) { alert(agent.warning); return; }
  $('#person-add-email').value = '';
  $('#person-add-role').value = '';
  peopleTab = 'all';
  render();
};

function renderRules() {
  const all = agent.senders.filter((x) => x.verdict);
  const groups = {
    review: { label: 'Needs your OK', items: all.filter((x) => !x.approved) },
    skip: { label: 'Skip', items: all.filter((x) => x.verdict === 'skip') },
    skip_unless: { label: 'Skip unless', items: all.filter((x) => x.verdict === 'skip_unless') },
    triage: { label: 'Always triage', items: all.filter((x) => x.verdict === 'triage') },
    all: { label: 'All', items: all },
  };
  const tabs = $('#rules-tabs');
  tabs.innerHTML = '';
  for (const [k, g] of Object.entries(groups)) {
    const b = document.createElement('button');
    b.className = 'tab' + (rulesTab === k ? ' on' : '');
    b.textContent = g.label;
    const n = document.createElement('b'); n.textContent = g.items.length;
    b.appendChild(n);
    b.onclick = () => { rulesTab = k; rulesLimit = 150; renderRules(); };
    tabs.appendChild(b);
  }
  const confident = all.filter((x) => !x.approved && x.confidence === 'high').length;
  $('#rules-approve').disabled = !confident;
  $('#rules-approve').textContent = `Approve all high-confidence (${confident})`;

  const q = rulesQuery.toLowerCase();
  const items = groups[rulesTab].items.filter((x) => !q
    || [x.key, ...x.names, x.whatItIs].some((t) => String(t || '').toLowerCase().includes(q)));
  const list = $('#rules-list');
  list.innerHTML = '';
  if (!items.length) {
    const p = document.createElement('p');
    p.className = 'muted';
    p.style.padding = '12px 4px';
    p.textContent = rulesTab === 'review' && !q ? 'Nothing waiting for your OK.' : 'No senders here.';
    list.appendChild(p);
  }
  items.slice(0, rulesLimit).forEach((x) => list.appendChild(ruleRow(x)));
  if (items.length > rulesLimit) {
    const more = document.createElement('div');
    more.className = 'rules-more';
    const b = document.createElement('button');
    b.textContent = `Show ${Math.min(150, items.length - rulesLimit)} more of ${items.length - rulesLimit}`;
    b.onclick = () => { rulesLimit += 150; renderRules(); };
    more.appendChild(b);
    list.appendChild(more);
  }
}

function ruleRow(x) {
  const row = document.createElement('div');
  row.className = 'rule';
  row.dataset.key = x.key;
  row.innerHTML = `
    <div class="who">
      <div class="name"></div><div class="addr"></div>
      <div class="stats"></div>
      <div class="what"></div>
    </div>
    <div class="decide">
      <div class="choices"></div>
      <input class="phrases" placeholder="Read anyway when the email mentions… (comma-separated)" />
      <div class="why"></div>
      ${DRAFT_NOTE}
    </div>
    <input type="checkbox" class="approve" title="Approved: this rule is used" />
    <details><summary>Recent subjects</summary><ul></ul></details>`;
  row.querySelector('.name').textContent = x.names[0] || x.key;
  row.querySelector('.addr').textContent = x.kind === 'subject' ? `from ${x.sender}; everything else from them is still read`
    : x.key.startsWith('*@') ? `any address at ${x.key.slice(2)}` : x.key;
  const opened = x.count - x.unread;
  row.querySelector('.stats').textContent = [
    `${x.count} email${x.count === 1 ? '' : 's'}`, `opened ${opened}`,
    x.youEmailed ? "you've emailed them" : '', x.accounts.join(', '), x.sources.join(', '),
  ].filter(Boolean).join(' · ');
  row.querySelector('.what').textContent = x.whatItIs || '';
  const d = ruleDrafts.get(x.key) || {};
  const verdict = d.verdict ?? x.verdict;
  const update = (change) => {
    const next = { ...(ruleDrafts.get(x.key) || {}), ...change };
    if (next.verdict === x.verdict) delete next.verdict;
    if (next.importantWhen !== undefined && phraseList(next.importantWhen) === phraseList((x.importantWhen || []).join(','))) delete next.importantWhen;
    if (Object.keys(next).length) ruleDrafts.set(x.key, next); else ruleDrafts.delete(x.key);
  };
  const undo = () => { ruleDrafts.delete(x.key); row.replaceWith(ruleRow(x)); };
  const choices = row.querySelector('.choices');
  for (const [v, label] of Object.entries(VERDICTS)) {
    const b = document.createElement('button');
    b.className = 'pill' + (verdict === v ? ' on' : '');
    b.dataset.v = v;
    b.textContent = label;
    b.onclick = () => { update({ verdict: v }); row.replaceWith(ruleRow(x)); };
    choices.appendChild(b);
  }
  const phrases = row.querySelector('.phrases');
  phrases.hidden = verdict !== 'skip_unless';
  phrases.value = d.importantWhen ?? (x.importantWhen || []).join(', ');
  blockEnter(phrases);
  phrases.oninput = () => { update({ importantWhen: phrases.value }); showDraftState(row, ruleDrafts.has(x.key), undo); };
  const why = row.querySelector('.why');
  why.textContent = x.decidedBy === 'you' ? 'Set by you' : x.reason ? `Claude: ${x.reason}` : '';
  if (x.decidedBy !== 'you' && x.confidence) {
    const c = document.createElement('span');
    c.className = `conf ${x.confidence}`;
    c.textContent = `${x.confidence} confidence`;
    why.appendChild(c);
  }
  const ok = row.querySelector('.approve');
  ok.checked = !!x.approved;
  ok.onchange = async () => {
    const draft = ruleDrafts.get(x.key);
    if (draft && !ok.checked) return;
    ruleDrafts.delete(x.key);
    const change = { key: x.key, approved: draft ? true : ok.checked };
    if (draft?.verdict) change.verdict = draft.verdict;
    if (draft?.importantWhen !== undefined) change.importantWhen = draft.importantWhen.split(',');
    agent = await window.mcc.agent.rule(change); agentJob = agent.job || null;
    render();
  };
  showDraftState(row, ruleDrafts.has(x.key), undo);
  const ul = row.querySelector('ul');
  for (const m of x.samples || []) {
    const li = document.createElement('li');
    li.textContent = `${m.subject || '(no subject)'}${m.snippet ? ` — ${m.snippet}` : ''}`;
    ul.appendChild(li);
  }
  return row;
}

$('#ai-save').onclick = async () => {
  const apiKey = $('#ai-key').value.trim();
  $('#ai-key').value = '';
  agent = await window.mcc.agent.settings({
    apiKey, forgetKey: $('#ai-forget').checked, model: $('#ai-model').value, profile: $('#ai-profile').value,
  });
  if (agent.warning) alert(agent.warning);
  fillAgentSettings();
  render();
};
$('#audit-scan').onclick = async () => {
  agentJob = { kind: 'scan', text: 'Starting…', done: 0, total: 1 };
  render();
  agent = await window.mcc.agent.scan(Number($('#audit-days').value)); agentJob = agent.job || null;
  if (agent.warning) alert(agent.warning);
  render();
};
$('#audit-review').onclick = async () => {
  agentJob = { kind: 'review', text: 'Starting…', done: 0, total: 1 };
  render();
  agent = await window.mcc.agent.review(); agentJob = agent.job || null;
  if (agent.warning) alert(agent.warning);
  rulesTab = 'review';
  render();
};
$('#audit-cancel').onclick = () => window.mcc.agent.cancel();
$('#rules-approve').onclick = async () => { agent = await window.mcc.agent.approveConfident(); agentJob = agent.job || null; render(); };
$('#rules-search').oninput = (e) => { rulesQuery = e.target.value; rulesLimit = 150; renderRules(); };
window.mcc.on('agent:progress', (p) => { agentJob = p; if (viewMode === 'agent') render(); });
window.mcc.on('agent:update', (a) => { agent = a; agentJob = a.job || null; if (viewMode === 'agent') render(); });

// ---------- Boot ----------
(async () => {
  state = await window.mcc.getState();
  Object.assign(live, state.live || {});
  agent = await window.mcc.agent.get(); agentJob = agent.job || null;
  fillAgentSettings();
  calData = await window.mcc.getCalendars();
  render();
})();
