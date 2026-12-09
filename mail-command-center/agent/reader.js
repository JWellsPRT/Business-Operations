// Reads Gmail search results for the sender audit, without touching the
// account the person is looking at.
//
// Each account gets a hidden window in the same session partition as its Gmail
// view, so it's already signed in. We open Gmail searches in it, read the rows
// of the list, and close it again. Nothing is clicked, opened, marked as read
// or changed.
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
  await w.loadURL('about:blank').catch(() => {});
  await w.loadURL(GMAIL + hash).catch(() => { /* Gmail keeps loading after the main document; polled below */ });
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

module.exports = { openReader, search, ReadError, LIST_PROBE };
