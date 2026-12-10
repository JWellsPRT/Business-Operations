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

// Gmail's buttons react to mouse events, not a bare click().
const PRESS = `const press = (el) => { for (const t of ['mousedown', 'mouseup', 'click']) el.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window })); };
const shown = (el) => el && el.getClientRects().length > 0;
const labelOf = (el) => (el.getAttribute('aria-label') || el.getAttribute('data-tooltip') || '').replace(/\\s+/g, ' ').trim();
const findButton = (labels) => {
  const want = labels.map((l) => l.toLowerCase());
  const matches = (el) => {
    const names = [el.getAttribute('aria-label'), el.getAttribute('data-tooltip')].filter(Boolean).map((x) => x.replace(/\\s+/g, ' ').trim().toLowerCase());
    return names.some((n) => want.some((w) => n === w || n.startsWith(w + ' ') || n.startsWith(w + '(')));
  };
  const all = [...document.querySelectorAll('[aria-label], [data-tooltip]')].filter(matches);
  return all.find(shown) || null;
};`;

// What Gmail showed when something couldn't be found: the names of the
// buttons on screen and the shape of the page. No email content.
const DIAGNOSE = `(() => {
  ${PRESS}
  const main = [...document.querySelectorAll('div[role="main"]')].find(shown);
  const h = main && main.querySelector('h2.hP');
  const buttons = [...new Set([...document.querySelectorAll('[role="button"][aria-label], [role="button"][data-tooltip], div[act][data-tooltip]')]
    .filter(shown).map(labelOf).filter((l) => l && l.length <= 40))].slice(0, 45);
  return {
    host: location.hostname, view: location.hash.split('/')[0],
    main: !!main, subjectHeading: !!h, threadIdOnHeading: !!(h && h.getAttribute('data-legacy-thread-id')),
    messages: main ? main.querySelectorAll('div.adn').length : 0, bodies: main ? main.querySelectorAll('.a3s').length : 0,
    collapsed: main ? main.querySelectorAll('.kv, .kQ').length : 0, buttons,
    known: Object.fromEntries(['Archive', 'Mark as unread', 'Move to Inbox'].map((l) => {
      const all = [...document.querySelectorAll('[aria-label], [data-tooltip]')].filter((el) => labelOf(el).toLowerCase().startsWith(l.toLowerCase()));
      return [l, { onScreen: all.filter(shown).length, hidden: all.filter((el) => !shown(el)).length, tags: [...new Set(all.map((el) => el.tagName.toLowerCase() + (el.getAttribute('act') ? '[act=' + el.getAttribute('act') + ']' : '')))].slice(0, 4) }];
    })),
  };
})()`;

// Runs inside Gmail with the thread open. Returns { state, subject, messages,
// collapsed }. Messages Gmail shows collapsed are expanded once with "Expand all".
const THREAD_PROBE = (id, subject) => `(() => {
  ${PRESS}
  if (location.hostname !== 'mail.google.com') return { state: 'signed-out' };
  const main = [...document.querySelectorAll('div[role="main"]')].find(shown);
  const h = main && main.querySelector('h2.hP');
  if (!h) return { state: 'loading' };
  const tid = h.getAttribute('data-legacy-thread-id');
  const title = h.textContent.replace(/\s+/g, ' ').trim();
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

const MARK_UNREAD = `(() => {
  ${PRESS}
  const b = findButton(['Mark as unread']);
  if (!b) return false;
  press(b);
  return true;
})()`;

// Opens one thread in the reader window and returns its messages, oldest
// first. `subject` is only used to recognise the thread if Gmail doesn't tag
// it with its id. Throws ReadError if it can't be read; the caller falls back
// to the preview line.
// Presses one of Gmail's toolbar buttons by its label, e.g. "Archive".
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

// Attaches what Gmail showed to an error, for "Copy troubleshooting info".
async function diagnose(w, err) {
  err.diagnostics = await w.webContents.executeJavaScript(DIAGNOSE, true).catch(() => null);
  return err;
}

async function pressButton(w, labels, tries = 10) {
  for (let i = 0; i < tries; i++) {
    if (await w.webContents.executeJavaScript(PRESS_BUTTON(labels), true).catch(() => false)) {
      await sleep(800); // let Gmail send the change before the window closes
      return true;
    }
    await sleep(300);
  }
  return false;
}

async function readThread(w, id, { subject = '', wasUnread = false, timeout = 20_000 } = {}) {
  if (!/^[0-9a-f]{6,24}$/i.test(id)) throw new ReadError('unexpected thread id');
  const onGmail = (() => { try { return new URL(w.webContents.getURL()).hostname === 'mail.google.com'; } catch { return false; } })();
  // Inside Gmail, changing the hash opens the thread without reloading the app.
  if (onGmail) await w.webContents.executeJavaScript(`location.hash = ${JSON.stringify(`#all/${id}`)}; 1`).catch(() => {});
  else await load(w, `${GMAIL}#all/${id}`);
  const until = Date.now() + timeout;
  let res = null;
  while (Date.now() < until) {
    if (w.isDestroyed()) throw new ReadError('cancelled');
    const r = await w.webContents.executeJavaScript(THREAD_PROBE(id, subject), true).catch(() => ({ state: 'loading' }));
    if (r.state === 'signed-out') throw new ReadError('not signed in — open this account in Mail and sign in first');
    if (r.state === 'ready') { res = r; break; }
    await sleep(400);
  }
  if (!res) throw await diagnose(w, new ReadError("couldn't read the thread (the page may have changed)"));
  let restored = true;
  let diagnostics = null;
  if (wasUnread) {
    restored = false;
    for (let i = 0; i < 10 && !restored; i++) {
      restored = await w.webContents.executeJavaScript(MARK_UNREAD, true).catch(() => false);
      if (!restored) await sleep(300);
    }
    if (!restored) diagnostics = (await diagnose(w, new Error())).diagnostics;
    await sleep(600); // let Gmail send the change before we move on
  }
  return { ...res, restored, diagnostics };
}

// Done: opening the thread marks it read; then Gmail's own Archive button.
async function archiveThread(w, id, { subject = '' } = {}) {
  await readThread(w, id, { subject });
  if (await pressButton(w, ['Archive'])) return;
  // Already archived (e.g. you did it in Gmail): Gmail offers Move to Inbox instead.
  if (await w.webContents.executeJavaScript(HAS_BUTTON(['Move to Inbox']), true).catch(() => false)) return;
  throw await diagnose(w, new ReadError("couldn't find Gmail's Archive button"));
}

// Not done: Gmail's "Move to Inbox", and unread again if it was unread.
async function unarchiveThread(w, id, { subject = '', markUnread = false } = {}) {
  await readThread(w, id, { subject });
  const moved = await pressButton(w, ['Move to Inbox']);
  // Already back in the inbox: Gmail offers Archive instead.
  if (!moved && !(await w.webContents.executeJavaScript(HAS_BUTTON(['Archive']), true).catch(() => false))) {
    throw await diagnose(w, new ReadError("couldn't find Gmail's Move to Inbox button"));
  }
  if (markUnread && !(await pressButton(w, ['Mark as unread']))) throw await diagnose(w, new ReadError("moved back to the inbox, but couldn't mark it unread"));
}

module.exports = { openReader, search, readThread, archiveThread, unarchiveThread, ReadError, LIST_PROBE, DIAGNOSE };
