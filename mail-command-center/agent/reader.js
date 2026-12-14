// Reads Gmail for the email agent, without touching the account the person
// is looking at.
//
// Each account gets a hidden window in the same session partition as its Gmail
// view, so it's already signed in. We open Gmail searches in it, read the rows
// of the list, and close it again. Reading search results changes nothing.
//
// Triage can also open a thread to read the full messages (readThread). Gmail
// marks a thread read when it's opened, so if it was unread we press Gmail's
// own "Mark as unread" straight after; if that button can't be found, the
// caller stops opening unread threads and uses the preview line instead.
//
// Gmail has no documented page layout, so everything that depends on it is in
// LIST_PROBE below. If Google changes the page, that's the one place to fix,
// and the scan reports "couldn't read the list" instead of silently finding
// nothing.

const { BrowserWindow } = require('electron');

const GMAIL = 'https://mail.google.com/mail/u/0/';
const PAGE_SIZE = 50; // Gmail's default rows per page
const LOAD_TIMEOUT = 30_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Runs inside Gmail. Returns { state, me, rows } where state is
//   'signed-out' – Google sent us to its sign-in page
//   'loading'    – the list isn't on the page yet
//   'empty'      – Gmail says nothing matched
//   'ready'      – rows found
const LIST_PROBE = `(() => {
  if (location.hostname !== 'mail.google.com') return { state: 'signed-out' };
  const me = ((document.title.match(/([^\\s]+@[^\\s]+)/) || [])[1] || '').toLowerCase();
  const shown = (el) => el && el.getClientRects().length > 0;
  const main = [...document.querySelectorAll('div[role="main"]')].find(shown);
  if (!main) return { state: 'loading', me };
  const rows = [...main.querySelectorAll('tr.zA')].filter(shown);
  if (!rows.length) {
    const empty = [...main.querySelectorAll('td.TC')].some(shown) || /no messages matched|no conversations/i.test(main.textContent);
    return { state: empty ? 'empty' : 'loading', me };
  }
  return { state: 'ready', me, rows: rows.map((tr) => {
    let people = [...tr.querySelectorAll('.yW span[email], .yX span[email]')];
    if (!people.length) people = [...tr.querySelectorAll('span[email]')];
    const txt = (sel) => ((tr.querySelector(sel) || {}).textContent || '').replace(/\\s+/g, ' ').trim();
    const idEl = tr.querySelector('[data-legacy-thread-id]');
    const whenEl = tr.querySelector('td.xW span[title], .xW span[title]');
    return {
      people: people.map((s) => ({ email: (s.getAttribute('email') || '').toLowerCase(), name: s.getAttribute('name') || s.textContent.trim() })),
      subject: txt('.bog'),
      snippet: txt('.y2').replace(/^[-–\\s]+/, ''),
      thread: idEl ? idEl.getAttribute('data-legacy-thread-id') : '',
      when: whenEl ? whenEl.getAttribute('title') : '',
      unread: tr.classList.contains('zE'),
    };
  }) };
})()`;

class ReadError extends Error {}

// loadURL can wait forever on a page that never finishes loading; we poll the
// page ourselves anyway, so never wait on it for more than 15 seconds.
const load = (w, url) => Promise.race([w.loadURL(url).catch(() => {}), sleep(15_000)]);

// One hidden window per account, reused for every search on that account.
function openReader(partition) {
  const w = new BrowserWindow({
    show: false, width: 1280, height: 900,
    webPreferences: { partition, contextIsolation: true, sandbox: true, backgroundThrottling: false },
  });
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  w.webContents.setAudioMuted(true);
  return w;
}

async function readPage(w, query, page) {
  const hash = `#search/${encodeURIComponent(query)}${page > 1 ? `/p${page}` : ''}`;
  // Gmail changes searches without reloading the page, so for a moment the
  // old results are still on screen. Starting from a blank page each time
  // guarantees the rows we read belong to this search.
  await load(w, 'about:blank');
  await load(w, GMAIL + hash); // Gmail keeps loading after the main document; polled below
  const until = Date.now() + LOAD_TIMEOUT;
  let last = { state: 'loading' };
  while (Date.now() < until) {
    if (w.isDestroyed()) throw new ReadError('cancelled');
    last = await w.webContents.executeJavaScript(LIST_PROBE, true).catch(() => ({ state: 'loading' }));
    if (last.state === 'signed-out') throw new ReadError('not signed in — open this account in Mail and sign in first');
    if (last.state === 'ready' || last.state === 'empty') return last;
    await sleep(500);
  }
  throw new ReadError("couldn't read Gmail's message list (the page may have changed)");
}

// Every row matching `query`, newest first, up to maxPages pages.
async function search(w, query, { maxPages = 6, onPage, isCancelled } = {}) {
  const rows = [];
  let me = '';
  let prevFirst = null;
  for (let p = 1; p <= maxPages; p++) {
    if (isCancelled?.()) break;
    const res = await readPage(w, query, p);
    me = res.me || me;
    const got = res.rows || [];
    const first = got[0] ? got[0].thread + got[0].subject : null;
    if (!got.length || first === prevFirst) break; // past the last page
    prevFirst = first;
    rows.push(...got);
    onPage?.(p, rows.length);
    if (got.length < PAGE_SIZE) break;
  }
  return { me, rows };
}

// ---------- Opening a thread (triage) ----------
//
// Gmail's buttons (Archive, Mark as unread, Move to Inbox) aren't always on
// screen in the open thread: in some layouts they only exist hidden. So every
// action is tried twice:
//   1. the button in the open thread, if Gmail shows it;
//   2. otherwise from Gmail's list: search for the thread, tick its row, and
//      press the button Gmail shows for the selection. That one is checked by
//      searching again, so we never report a change Gmail didn't make.

// Gmail's buttons react to mouse events, not a bare click().
const PRESS = `const press = (el) => { for (const t of ['mousedown', 'mouseup', 'click']) el.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window })); };
const shown = (el) => el && el.getClientRects().length > 0;
const labelOf = (el) => (el.getAttribute('aria-label') || el.getAttribute('data-tooltip') || '').replace(/\\s+/g, ' ').trim();
const matchesLabel = (el, labels) => {
  const want = labels.map((l) => l.toLowerCase());
  const names = [el.getAttribute('aria-label'), el.getAttribute('data-tooltip')].filter(Boolean).map((x) => x.replace(/\\s+/g, ' ').trim().toLowerCase());
  return names.some((n) => want.some((w) => n === w || n.startsWith(w + ' ') || n.startsWith(w + '(')));
};
// Only things that act like buttons, so a label called "Archive" in the
// sidebar is never pressed by mistake.
const BUTTONS = '[role="button"], [role="menuitem"], [act], button, li[data-tooltip]';
const findButton = (labels) => {
  const all = [...document.querySelectorAll(BUTTONS)].filter((el) => matchesLabel(el, labels) && shown(el));
  return all.find((el) => el.hasAttribute('act')) || all[0] || null;
};
const visibleMain = () => [...document.querySelectorAll('div[role="main"]')].find(shown);`;

// What Gmail showed when something couldn't be found: the names of the
// buttons on screen and the shape of the page. No email content.
const DIAGNOSE_FOR = (id = '') => `(() => {
  ${PRESS}
  const main = visibleMain();
  const h = main && main.querySelector('h2.hP');
  const buttons = [...new Set([...document.querySelectorAll('[role="button"][aria-label], [role="button"][data-tooltip], div[act][data-tooltip]')]
    .filter(shown).map(labelOf).filter((l) => l && l.length <= 40))].slice(0, 45);
  const rows = main ? [...main.querySelectorAll('tr.zA')].filter(shown) : [];
  return {
    host: location.hostname, view: location.hash.split('/')[0],
    visibility: document.visibilityState, width: window.innerWidth,
    main: !!main, subjectHeading: !!h, threadIdOnHeading: !!(h && h.getAttribute('data-legacy-thread-id')),
    headingIsThisThread: ${JSON.stringify(id)} ? !!(h && h.getAttribute('data-legacy-thread-id') === ${JSON.stringify(id)}) : null,
    messages: main ? main.querySelectorAll('div.adn').length : 0, bodies: main ? main.querySelectorAll('.a3s').length : 0,
    bodiesWithText: main ? [...main.querySelectorAll('.a3s')].filter((b) => (b.innerText || b.textContent || '').trim()).length : 0,
    collapsed: main ? main.querySelectorAll('.kv, .kQ').length : 0,
    listRows: rows.length, rowCheckboxes: rows.filter((r) => r.querySelector('[role="checkbox"]')).length,
    rowIsHere: ${JSON.stringify(id)} ? rows.some((r) => { const e = r.querySelector('[data-legacy-thread-id]'); return e && e.getAttribute('data-legacy-thread-id') === ${JSON.stringify(id)}; }) : null,
    buttons,
    known: Object.fromEntries(['Archive', 'Mark as unread', 'Mark as read', 'Move to Inbox'].map((l) => {
      const all = [...document.querySelectorAll('[aria-label], [data-tooltip]')].filter((el) => labelOf(el).toLowerCase().startsWith(l.toLowerCase()));
      return [l, { onScreen: all.filter(shown).length, hidden: all.filter((el) => !shown(el)).length, tags: [...new Set(all.map((el) => el.tagName.toLowerCase() + (el.getAttribute('role') ? '[role=' + el.getAttribute('role') + ']' : '') + (el.getAttribute('act') ? '[act=' + el.getAttribute('act') + ']' : '')))].slice(0, 6) }];
    })),
  };
})()`;
const DIAGNOSE = DIAGNOSE_FOR();

// Runs inside Gmail with the thread open. Returns { state, subject, messages,
// collapsed }. Messages Gmail shows collapsed are expanded once with "Expand all".
const THREAD_PROBE = (id, subject) => `(() => {
  ${PRESS}
  if (location.hostname !== 'mail.google.com') return { state: 'signed-out' };
  const main = visibleMain();
  const h = main && main.querySelector('h2.hP');
  if (!h) return { state: 'loading' };
  const tid = h.getAttribute('data-legacy-thread-id');
  const title = h.textContent.replace(/\\s+/g, ' ').trim();
  if (tid ? tid !== ${JSON.stringify(id)} : title !== ${JSON.stringify(subject)}) return { state: 'loading' };
  const collapsed = [...main.querySelectorAll('.kv, .kQ')].filter(shown).length;
  if (collapsed && window.__mccExpanded !== ${JSON.stringify(id)}) {
    const all = findButton(['Expand all']);
    window.__mccExpanded = ${JSON.stringify(id)};
    if (all) { press(all); return { state: 'loading' }; }
  }
  const messages = [...main.querySelectorAll('div.adn')].map((m) => {
    const from = m.querySelector('.gD');
    const when = m.querySelector('.g3');
    const body = m.querySelector('.a3s');
    const idEl = m.hasAttribute('data-legacy-message-id') ? m : m.querySelector('[data-legacy-message-id]') || m.closest('[data-legacy-message-id]');
    return {
      id: idEl ? idEl.getAttribute('data-legacy-message-id') : '',
      from: from ? (from.getAttribute('email') || '').toLowerCase() : '',
      name: from ? (from.getAttribute('name') || from.textContent.trim()) : '',
      when: when ? (when.getAttribute('title') || when.textContent.trim()) : '',
      text: body ? (body.innerText || body.textContent || '') : '',
    };
  }).filter((m) => m.text.trim());
  if (!messages.length) return { state: 'loading' };
  return { state: 'ready', subject: title, messages, collapsed };
})()`;

// Presses one of Gmail's buttons in the open thread by its label, e.g. "Archive".
const PRESS_BUTTON = (labels) => `(() => {
  ${PRESS}
  const b = findButton(${JSON.stringify(labels)});
  if (!b) return false;
  press(b);
  return true;
})()`;

const HAS_BUTTON = (labels) => `(() => {
  ${PRESS}
  return !!findButton(${JSON.stringify(labels)});
})()`;

// Runs in Gmail's list with the thread's row on the page: ticks the row, then
// presses the button Gmail shows for the selection (or the row's own hover
// button). Returns 'pressed', 'no-row', or 'waiting' (call again).
const ROW_PRESS = (id, labels) => `(() => {
  ${PRESS}
  const main = visibleMain();
  if (!main) return 'waiting';
  const tr = [...main.querySelectorAll('tr.zA')].filter(shown).find((r) => { const e = r.querySelector('[data-legacy-thread-id]'); return e && e.getAttribute('data-legacy-thread-id') === ${JSON.stringify(id)}; });
  if (!tr) return 'no-row';
  const box = tr.querySelector('[role="checkbox"]');
  if (box && box.getAttribute('aria-checked') !== 'true') { press(box); return 'waiting'; }
  const b = findButton(${JSON.stringify(labels)});
  if (b && !tr.contains(b)) { press(b); return 'pressed'; }
  const own = [...tr.querySelectorAll('[aria-label], [data-tooltip]')].find((el) => matchesLabel(el, ${JSON.stringify(labels)}));
  if (own) { press(own); return 'pressed'; }
  return 'waiting';
})()`;

// Attaches what Gmail showed to an error, for "Copy troubleshooting info".
async function diagnose(w, err, id = '') {
  err.diagnostics = await w.webContents.executeJavaScript(DIAGNOSE_FOR(id), true).catch(() => null);
  return err;
}

async function pressButton(w, labels, tries = 6) {
  for (let i = 0; i < tries; i++) {
    if (await w.webContents.executeJavaScript(PRESS_BUTTON(labels), true).catch(() => false)) {
      await sleep(800); // let Gmail send the change before the window closes
      return true;
    }
    await sleep(300);
  }
  return false;
}

const hasButton = (w, labels) => w.webContents.executeJavaScript(HAS_BUTTON(labels), true).catch(() => false);

// A Gmail search that finds this thread by the words of its subject.
function subjectQuery(subject) {
  const words = String(subject || '')
    .replace(/^\s*((re|fwd?|aw|sv)\s*:\s*)+/i, '')
    .replace(/[^\p{L}\p{N}\s']/gu, ' ')
    .split(/\s+/).map((x) => x.replace(/^'+|'+$/g, '').toLowerCase())
    .filter((x) => x.length > 1 && !['or', 'and', 'around'].includes(x))
    .slice(0, 8);
  return words.length ? `subject:(${words.join(' ')})` : '';
}
// Searches to try, most precise first: the subject's words in `where`, then
// `where` on its own (or the inbox, then all mail), in case Gmail's subject
// search finds nothing.
function searchesFor(where, subject) {
  const s = subjectQuery(subject);
  const plain = where ? [where] : ['in:inbox', 'in:all'];
  return [...(s ? [[where, s].filter(Boolean).join(' ')] : []), ...plain];
}
// For troubleshooting info: which search, never the subject's words.
const describeSearch = (q) => q.replace(/subject:\([^)]*\)/, 'subject:(…)');

// Looks for the thread's row in one fresh search (up to 3 pages), leaving the
// page it's on open. Returns the row, or null.
async function findIn(w, q, id, log) {
  let rows = 0;
  for (let p = 1; p <= 3; p++) {
    if (w.isDestroyed()) throw new ReadError('cancelled');
    let res = await readPage(w, q, p);
    if (p === 1 && res.state === 'empty') { await sleep(2000); res = await readPage(w, q, p); } // a slow search can come back empty once
    const got = res.rows || [];
    rows += got.length;
    const row = got.find((r) => r.thread === id) || null;
    if (row || got.length < PAGE_SIZE) { log?.push({ search: describeSearch(q), rows, found: !!row }); return row; }
  }
  log?.push({ search: describeSearch(q), rows, found: false });
  return null;
}

// Tries each search in turn. Returns { row, q } for the first that finds the
// thread (that page is left open), or null.
async function findRow(w, searches, id, log) {
  for (const q of searches) {
    const row = await findIn(w, q, id, log);
    if (row) return { row, q };
  }
  return null;
}

// Presses `labels` for the thread from Gmail's list. The row must be on the
// page (findRow first). Returns true once pressed.
async function rowPress(w, id, labels, tries = 14) {
  for (let i = 0; i < tries; i++) {
    const r = await w.webContents.executeJavaScript(ROW_PRESS(id, labels), true).catch(() => 'waiting');
    if (r === 'pressed') { await sleep(900); return true; }
    if (r === 'no-row') return false;
    await sleep(300);
  }
  return false;
}

// Searches again until `ok(row)` holds (row is null when it's gone).
async function confirm(w, q, id, ok) {
  for (const wait of [1200, 2500]) {
    await sleep(wait);
    if (ok(await findIn(w, q, id))) return true;
  }
  return false;
}

// Mark as unread from Gmail's list. Returns true once Gmail shows it unread.
async function markUnreadFromList(w, id, subject, log) {
  const f = await findRow(w, searchesFor('', subject), id, log);
  if (!f) return false;
  if (!(await rowPress(w, id, ['Mark as unread']))) { log?.push({ step: 'press Mark as unread', ok: false }); return false; }
  const ok = await confirm(w, f.q, id, (row) => !!row && row.unread);
  if (!ok) log?.push({ step: 'Gmail shows it unread', ok: false });
  return ok;
}

async function openThread(w, id, subject, timeout, reload) {
  const onGmail = (() => { try { return new URL(w.webContents.getURL()).hostname === 'mail.google.com'; } catch { return false; } })();
  // Inside Gmail, changing the hash opens the thread without reloading the app.
  if (onGmail && !reload) await w.webContents.executeJavaScript(`location.hash = ${JSON.stringify(`#all/${id}`)}; 1`).catch(() => {});
  else { await load(w, 'about:blank'); await load(w, `${GMAIL}#all/${id}`); }
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (w.isDestroyed()) throw new ReadError('cancelled');
    const r = await w.webContents.executeJavaScript(THREAD_PROBE(id, subject), true).catch(() => ({ state: 'loading' }));
    if (r.state === 'signed-out') throw new ReadError('not signed in — open this account in Mail and sign in first');
    if (r.state === 'ready') return r;
    await sleep(400);
  }
  return null;
}

// Opens one thread in the reader window and returns its messages, oldest
// first. `subject` is only used to recognise the thread if Gmail doesn't tag
// it with its id. Throws ReadError if it can't be read; the caller falls back
// to the preview line. If it was unread, it's put back to unread; `restored`
// says whether that worked.
async function readThread(w, id, { subject = '', wasUnread = false, timeout = 20_000 } = {}) {
  if (!/^[0-9a-f]{6,24}$/i.test(id)) throw new ReadError('unexpected thread id');
  let res = await openThread(w, id, subject, timeout / 2, false);
  if (!res) res = await openThread(w, id, subject, timeout, true); // try once more from a fresh page
  if (!res) throw await diagnose(w, new ReadError("couldn't read the thread (the page may have changed)"), id);
  let restored = true;
  let diagnostics = null;
  if (wasUnread) {
    restored = await pressButton(w, ['Mark as unread'], 4);
    if (!restored) {
      diagnostics = (await diagnose(w, new Error(), id)).diagnostics; // what the thread showed
      const searches = [];
      restored = await markUnreadFromList(w, id, subject, searches).catch(() => false);
      if (!restored) diagnostics = { thread: diagnostics, searches, list: (await diagnose(w, new Error(), id)).diagnostics };
      else diagnostics = null;
    }
  }
  return { ...res, restored, diagnostics };
}

// Done: opening the thread marks it read, then Gmail's Archive.
async function archiveThread(w, id, { subject = '' } = {}) {
  let opened = true;
  try { await readThread(w, id, { subject }); } catch (err) { if (/not signed in|cancelled/.test(err.message)) throw err; opened = false; }
  if (opened) {
    if (await pressButton(w, ['Archive'], 4)) return;
    // Already archived (e.g. you did it in Gmail): Gmail offers Move to Inbox instead.
    if (await hasButton(w, ['Move to Inbox'])) return;
  }
  const threadInfo = opened ? (await diagnose(w, new Error(), id)).diagnostics : null;
  const searches = [];
  const f = await findRow(w, searchesFor('in:inbox', subject), id, searches);
  if (!f) {
    // Not in the inbox. If Gmail finds it outside, it's already archived.
    if (await findRow(w, searchesFor('-in:inbox', subject), id, searches)) return;
    const err = await diagnose(w, new ReadError("couldn't find the thread in Gmail's list to archive it"), id);
    throw Object.assign(err, { diagnostics: { thread: threadInfo, searches, list: err.diagnostics } });
  }
  if (!opened) await rowPress(w, id, ['Mark as read']); // best effort; archiving matters most
  if (await rowPress(w, id, ['Archive']) && await confirm(w, f.q, id, (row) => !row)) return;
  const err = await diagnose(w, new ReadError("couldn't find Gmail's Archive button"), id);
  throw Object.assign(err, { diagnostics: { thread: threadInfo, searches, list: err.diagnostics } });
}

// Not done: Gmail's "Move to Inbox", and unread again if it was unread.
async function unarchiveThread(w, id, { subject = '', markUnread = false } = {}) {
  let moved = false;
  let opened = true;
  try { await readThread(w, id, { subject }); } catch (err) { if (/not signed in|cancelled/.test(err.message)) throw err; opened = false; }
  if (opened) moved = (await pressButton(w, ['Move to Inbox'], 4)) || (await hasButton(w, ['Archive'])); // Archive showing: already in the inbox
  if (!moved) {
    const f = await findRow(w, searchesFor('-in:inbox', subject), id);
    if (f) {
      moved = await rowPress(w, id, ['Move to Inbox']) && await confirm(w, f.q, id, (row) => !row);
    } else {
      moved = !!(await findRow(w, searchesFor('in:inbox', subject), id)); // already back in the inbox
    }
  }
  if (!moved) throw await diagnose(w, new ReadError("couldn't find Gmail's Move to Inbox button"), id);
  if (!markUnread) return;
  if (opened && (await w.webContents.executeJavaScript(`location.hash.startsWith(${JSON.stringify(`#all/${id}`)})`).catch(() => false))
    && (await pressButton(w, ['Mark as unread'], 4))) return;
  if (!(await markUnreadFromList(w, id, subject).catch(() => false))) {
    throw await diagnose(w, new ReadError("moved back to the inbox, but couldn't mark it unread"), id);
  }
}

module.exports = { openReader, search, readThread, archiveThread, unarchiveThread, subjectQuery, ReadError, LIST_PROBE, DIAGNOSE };
