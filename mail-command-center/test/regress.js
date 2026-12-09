// Regression test for Mail Command Center: runs the real app against mock
// Google pages (no network, no real accounts) and checks every feature.
//
//   npm test                       (needs a display; on Linux CI use xvfb-run)
//
// Exits 0 if every check passes, 1 otherwise. Uses a throwaway data folder,
// so it never touches your real accounts. TEST ONLY: never shipped in the app
// (package.json's build.files doesn't include test/).
const { app, BrowserWindow, shell, webContents } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execSync } = require('child_process');

// A fresh data folder with three accounts: two signed in, one signed out.
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'mcc-test-'));
fs.writeFileSync(path.join(DATA, 'accounts.json'), JSON.stringify({ accounts: [
  { id: 'a', label: 'Jake @ PRT', color: '#12a594' },
  { id: 'b', label: 'Jake @ SSB', color: '#e93d82' },
  { id: 'c', label: 'Wholesale @ SSB', color: '#f5a524' },
] }));
app.setPath('userData', DATA);

// Stand-ins: CI machines have no OS keyring, and links are recorded instead of
// opening a browser.
const ss = require('electron').safeStorage;
ss.isEncryptionAvailable = () => true;
ss.encryptString = (t) => Buffer.from('ENC:' + Buffer.from(t).reverse().toString('hex'));
ss.decryptString = (b) => Buffer.from(b.toString().slice(4), 'hex').reverse().toString();
const opened = [];
shell.openExternal = async (u) => { opened.push(u); };

// ---------- mock Google ----------
const pad = (n) => String(n).padStart(2, '0');
const at = (days, h, m = 0) => { const d = new Date(); d.setDate(d.getDate() + days); d.setHours(h, m, 0, 0); return d; };
const utc = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
const d8 = (d) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
const ev = (uid, s, e, title, extra = '') => `BEGIN:VEVENT\r\nUID:${uid}\r\nDTSTART:${utc(s)}\r\nDTEND:${utc(e)}\r\nSUMMARY:${title}\r\n${extra}END:VEVENT\r\n`;
const cal = (body) => `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//t//EN\r\n${body}END:VCALENDAR\r\n`;
const FEEDS = {
  '/calendar/ical/a/private-aaa/basic.ics': cal(ev('mill@a', at(0, 23, 0), at(0, 23, 45), 'Mill walkthrough') + ev('weekly@a', at(1, 9), at(1, 10), 'Weekly planning', 'RRULE:FREQ=WEEKLY;COUNT=2\r\n')),
  '/calendar/ical/b/private-bbb/basic.ics': cal(ev('call@b', at(0, 23, 15), at(0, 23, 50), 'Supplier call')),
  '/published/2/PERSONAL': cal(`BEGIN:VEVENT\r\nUID:bday\r\nDTSTART;VALUE=DATE:${d8(at(2, 0))}\r\nDTEND;VALUE=DATE:${d8(at(3, 0))}\r\nSUMMARY:Mom's birthday\r\nEND:VEVENT\r\n`),
};
const UNREAD = { a: 339, b: 0 };
const signedIn = { a: true, b: true, c: false };
const submits = {};
const page = (body, title, bg = '#fff7e6') => new Response(`<title>${title}</title><body style="margin:0;height:100vh;background:${bg}">${body}</body>`, { headers: { 'content-type': 'text/html' } });
app.on('session-created', (ses) => ses.protocol.handle('https', (req) => {
  const id = (ses.storagePath?.match(/acct-(\w)/) || [])[1];
  const u = new URL(req.url);
  if (FEEDS[u.pathname]) return new Response(FEEDS[u.pathname], { headers: { 'content-type': 'text/calendar' } });
  if (u.hostname === 'mail.google.com') {
    if (!signedIn[id]) return Response.redirect('https://accounts.google.com/v3/signin/identifier', 302);
    const n = UNREAD[id];
    // Gmail's logo also links to #inbox (the 1.2.1 bug); the menu row carries the count.
    return page(`<a href="https://mail.google.com/mail/u/0/#inbox" aria-label="Gmail">logo</a>
      <div role="listitem"><a href="https://mail.google.com/mail/u/0/#inbox" aria-label="Inbox${n ? ` ${n} unread` : ''}">Inbox</a></div>`,
      `Inbox${n ? ` (${n})` : ''} - ${id}@example.com - Gmail`);
  }
  if (u.hostname === 'calendar.google.com') return page('calendar', 'Google Calendar', '#e8f0fe');
  if (u.pathname === '/v3/signin/identifier') return page(`<form action="/v3/signin/next"><input type="email" id="identifierId" name="identifier"><input type="password" name="hiddenPassword" aria-hidden="true" style="position:absolute;left:-9999px"><button>Next</button></form>`, 'Sign in');
  if (u.pathname === '/v3/signin/next') return Response.redirect('https://accounts.google.com/v3/signin/challenge/pwd', 302);
  if (u.pathname === '/v3/signin/challenge/pwd') return page(`<form action="/v3/signin/check"><input type="password" name="Passwd"><button>Next</button></form>`, 'Sign in');
  if (u.pathname === '/v3/signin/check') {
    submits[id] = (submits[id] || 0) + 1;
    if (u.searchParams.get('Passwd') === 'right-pass') { signedIn[id] = true; return Response.redirect('https://mail.google.com/mail/u/0/', 302); }
    return Response.redirect('https://accounts.google.com/v3/signin/challenge/pwd?err=1', 302);
  }
  return page('?', '?');
}));

require(path.join(__dirname, '..', 'main.js'));

// ---------- checks ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { ok ? pass++ : fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`); };
// Which page fills the account area, read from one screen pixel (ImageMagick's
// import): mock Gmail is cream, mock Google Calendar is blue, the app is dark.
const pixel = () => { try { return execSync('import -window root -crop 1x1+900+600 txt:- | tail -1').toString(); } catch { return 'no-screenshot-tool'; } };
const color = () => { const p = pixel(); return p.includes('srgb(255,247,230)') ? 'gmail' : p.includes('srgb(232,240,254)') ? 'gcal' : 'app'; };

app.whenReady().then(async () => {
  await sleep(4000);
  const mainWin = BrowserWindow.getAllWindows()[0];
  const ui = (js) => mainWin.webContents.executeJavaScript(js);
  await ui(`window.__alerts = []; window.alert = (m) => window.__alerts.push(m); window.confirm = () => true; 1`);
  const sidebar = () => ui(`[...document.querySelectorAll('#account-list li')].map(li => (li.querySelector('.name')?.textContent || li.textContent) + '|' + (li.querySelector('.email')?.textContent || '') + '|' + (li.querySelector('.badge')?.textContent || '')).join(' ;; ')`);

  // 1. Gmail: unread counts and emails
  await sleep(6000);
  const sb = await sidebar();
  check('unread count read from Gmail menu (not the logo)', sb.includes('Jake @ PRT|a@example.com|339'), sb);
  check('inbox-zero account shows no badge', /Jake @ SSB\|b@example\.com\|( ;;|$)/.test(sb));
  check('window title shows the unread total', mainWin.getTitle() === 'Mail Command Center (339)', mainWin.getTitle());
  check('account page is drawn in the main area', color() === 'gmail', pixel().trim());

  // 2. switch account
  await ui(`[...document.querySelectorAll('#account-list .nav-item')][1].click()`); await sleep(800);
  check('clicking an account switches to it', (await ui(`document.querySelector('.nav-item.active .name').textContent`)) === 'Jake @ SSB');

  // 3. links
  const gm = webContents.getAllWebContents().find((w) => (w.session.storagePath || '').includes('acct-a') && w.getURL().startsWith('https://mail.google.com'));
  const tryLink = async (url) => {
    const before = { ext: opened.length, wins: BrowserWindow.getAllWindows().length };
    await gm.executeJavaScript(`window.open(${JSON.stringify(url)}, '_blank'); 1`, true); await sleep(700);
    const kids = BrowserWindow.getAllWindows().filter((w) => w !== mainWin);
    const r = opened.length > before.ext ? 'browser:' + opened[opened.length - 1] : kids.length ? 'app' : 'blocked';
    kids.forEach((w) => w.destroy());
    return r;
  };
  check('email link (Google redirect) opens in browser, unwrapped', (await tryLink('https://www.google.com/url?q=https://example.com/x&sa=D')) === 'browser:https://example.com/x');
  check('compose pop-out stays in the app', (await tryLink('about:blank')) === 'app');
  check('file:// link is blocked', (await tryLink('file:///C:/Windows/System32/calc.exe')) === 'blocked');

  // 4. save password via ⋯ and auto sign-in (account c starts signed out)
  const tiles = await ui(`document.querySelectorAll('.tile-head [data-act=edit]').length`);
  await ui(`document.querySelectorAll('.tile-head [data-act=edit]')[2].click()`); await sleep(400);
  await ui(`document.querySelector('#f-email').value = 'c@example.com'; document.querySelector('#f-password').value = 'right-pass'; document.querySelector('#f-cal').value = ''; document.querySelector('#f-save').click()`);
  await sleep(7000);
  const sb2 = await sidebar();
  check('password saves (🔒 in sidebar)', /Wholesale @ SSB\|c@example\.com\s+🔒/.test(sb2), sb2.split(' ;; ')[2]);
  check('signed-out account signs itself in (not on screen)', signedIn.c === true && submits.c === 1, `signedIn=${signedIn.c} submits=${submits.c} tiles=${tiles}`);
  check('nothing stored in plain text', !/right-pass/.test(fs.readFileSync(app.getPath('userData') + '/secrets.json', 'utf8')));

  // 5. calendars
  const setFeed = async (i, feed) => {
    await ui(`document.querySelectorAll('.tile-head [data-act=edit]')[${i}].click()`); await sleep(300);
    await ui(`document.querySelector('#f-cal').value = ${JSON.stringify(feed)}; document.querySelector('#f-save').click()`); await sleep(400);
  };
  await setFeed(0, 'https://calendar.google.com/calendar/ical/a/private-aaa/basic.ics');
  await setFeed(1, 'webcal://calendar.google.com/calendar/ical/b/private-bbb/basic.ics');
  await ui(`document.querySelector('#view-toggle [data-view=calendar]').click()`); await sleep(300);
  await ui(`document.querySelector('#btn-add').click()`); await sleep(300);
  await ui(`document.querySelector('#c-label').value = 'Personal'; document.querySelector('#c-feed').value = 'webcal://p1-caldav.icloud.com/published/2/PERSONAL'; document.querySelector('#c-save').click()`);
  await sleep(3000);
  const titles = await ui(`[...document.querySelectorAll('.agenda-event .title')].map(t => t.textContent).join(', ')`);
  check('combined agenda merges accounts + iCloud', ['Mill walkthrough', 'Supplier call', "Mom's birthday", 'Weekly planning'].every((t) => titles.includes(t)), titles);
  check('agenda replaces the account page', !(await ui(`document.querySelector('#agenda').hidden`)) && color() === 'app');
  await ui(`[...document.querySelectorAll('#account-list .cal-row')].find(b => b.querySelector('.name').textContent === 'Jake @ SSB').click()`); await sleep(500);
  const titles2 = await ui(`[...document.querySelectorAll('.agenda-event .title')].map(t => t.textContent).join(', ')`);
  check('hiding a calendar removes its events', !titles2.includes('Supplier call') && titles2.includes('Mill walkthrough'), titles2);
  await ui(`[...document.querySelectorAll('.agenda-event')].find(e => e.textContent.includes('Mill walkthrough')).click()`); await sleep(1500);
  const kids = BrowserWindow.getAllWindows().filter((w) => w !== mainWin);
  check('event opens that day in the account\'s Google Calendar', kids.length === 1 && /calendar\.google\.com\/calendar\/u\/0\/r\/day\/\d{4}\/\d+\/\d+/.test(kids[0].webContents.getURL()), kids[0]?.webContents.getURL());
  kids.forEach((w) => w.destroy());
  const ui_state = JSON.stringify(await ui(`window.mcc.getState()`));
  check('secret calendar addresses never reach the UI', !/private-|PERSONAL/.test(ui_state));
  await ui(`document.querySelector('#view-toggle [data-view=mail]').click()`); await sleep(800);
  check('back to Mail shows the account page', color() === 'gmail');
  check('no error popups', (await ui(`window.__alerts.length`)) === 0, JSON.stringify(await ui(`window.__alerts`)));

  console.log(`\n${pass} passed, ${fail} failed`);
  fs.rmSync(DATA, { recursive: true, force: true });
  app.exit(fail ? 1 : 0);
});

// Never hang a CI job: give up after 2 minutes.
setTimeout(() => { console.log('FAIL  test timed out'); app.exit(1); }, 120_000).unref();
