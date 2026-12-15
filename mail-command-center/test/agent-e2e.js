// End-to-end test of the email agent (audit, people, triage): runs the real app against a fake Gmail
// (search pages built from the hash, like the real one) and a fake Claude API
// on 127.0.0.1. No network, no real accounts, no real API key.
//
//   xvfb-run -a npm run test:agent
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'mcc-agent-test-'));
fs.writeFileSync(path.join(DATA, 'accounts.json'), JSON.stringify({ accounts: [
  { id: 'a', label: 'Jake @ PRT', color: '#12a594' },
  { id: 'b', label: 'Jake @ SSB', color: '#e93d82' },
  { id: 'c', label: 'Signed out', color: '#f5a524' },
] }));
app.setPath('userData', DATA);
const ss = require('electron').safeStorage;
ss.isEncryptionAvailable = () => true;
ss.encryptString = (t) => Buffer.from('ENC:' + Buffer.from(t).reverse().toString('hex'));
ss.decryptString = (b) => Buffer.from(b.toString().slice(4), 'hex').reverse().toString();

// ---------- fake Gmail ----------
const row = (email, name, subject, snippet, i, unread = true) => ({ email, name, subject, snippet, id: `${email}-${i}`, unread });
const many = (n, f) => Array.from({ length: n }, (_, i) => f(i));
const MAIL = {
  a: {
    // Everyday mail (the people search starts with -category:promotions)
    '-category:promotions': [
      ...many(3, (i) => row('aburke@example.com', 'Andy Burke', ['Haas probe', '4th axis CAM', 'Keyway to machine'][i], 'Can you look at this', 200 + i, false)),
      ...many(2, (i) => row('alisonwattie@gmail.com', 'Alison Wattie', `SSB business cards v${i}`, 'Proofs attached', 300 + i)),
      ...many(2, (i) => row('technology@example.com', 'Technology', 'Monthly Water Usage Update', 'Usage report', 400 + i)),
      row('oneoff@random.com', 'Random', 'Quick question', 'Hello', 500),
    ],
    'category:promotions': many(60, (i) => row('news@brand.com', 'Brand Co', `Sale ${i}: 40% off`, 'Shop the collection now', i, i % 10 !== 0)),
    'category:updates': [
      ...many(4, (i) => row('no-reply@shopify.com', 'Shopify', `Order #10${i} confirmed`, 'Your customer placed an order', i, false)),
      row('no-reply@shopify.com', 'Shopify', 'Payout failed for Pacific Rim', 'We could not deposit your payout', 9),
      row('supplier@wood.com', 'Wood Supply', 'Spring catalog', 'New maple sets in stock', 1, false),
      ...many(3, (i) => row(`bounce-${'a1b2c3d4e5f6a7b8'.slice(i)}${i}9f8e7d6c5b@mail.shop.com`, 'Shop Mail', `Deals ${i}`, 'Weekly deals', i)),
    ],
    'from:(noreply': [row('alerts@bank.com', 'Bank', 'Security alert', 'New sign-in on your account', 1, false)],
    'in:sent': [row('supplier@wood.com', 'Wood Supply', 'RE: order', 'Thanks', 1, false), row('aburke@example.com', 'Andy Burke', 'RE: Haas probe', 'Ordered', 2, false)],
  },
  b: { 'category:promotions': many(5, (i) => row('news@brand.com', 'Brand Co', `Sale ${i}`, 'Shop now', 100 + i)) },
};
// Triage: the inbox (thread ids are hex, like Gmail's) and the threads behind it.
const tRow = (id, email, name, subject, snippet, unread) => ({ email, name, subject, snippet, id, unread });
MAIL.a['in:inbox'] = [
  tRow('aaaa01', 'customer@buyer.com', 'Pat Buyer', 'Order arrived damaged', 'The guitar top arrived cracked', true),
  tRow('aaaa02', 'aburke@example.com', 'Andy Burke', 'Haas probe broken', 'Need a decision on the probe', true),
  tRow('aaaa03', 'no-reply@shopify.com', 'Shopify', 'Payout failed for Pacific Rim', 'We could not deposit your payout', false),
  tRow('aaaa04', 'news@brand.com', 'Brand Co', 'Sale 99: 40% off', 'Shop the collection now', true),
  tRow('aaaa05', 'technology@example.com', 'Technology', 'Monthly Water Usage Update', 'Usage report', false),
  // Automated reports sent from your own address, plus a real email from it
  tRow('aaaa06', 'a@example.com', 'me', 'SSB: no site changes in the last 24 hours', 'The site monitor reported no changes', false),
  tRow('aaaa07', 'a@example.com', 'me', 'SSB check: no site changes (catalog)', 'No shopper-facing problems', false),
  tRow('aaaa08', 'a@example.com', 'me', 'SSB: no site changes in 24 hours', 'No theme changes', false),
  tRow('aaaa0a', 'a@example.com', 'me', 'Quote for the Haas probe', 'Forwarding the Renishaw quote', false),
];
MAIL.a['in:sent to:(customer@buyer.com)'] = [tRow('aaaa09', 'customer@buyer.com', 'Pat Buyer', 'RE: Order arrived damaged', 'Replacement top shipped today, tracking 1Z999', false)];
const ownThread = (subject, body) => ({ subject, messages: [{ id: `m-${subject.length}-${body.length}`, email: 'a@example.com', name: 'me', body }] });
const THREADS = {
  aaaa04: { subject: 'Sale 99: 40% off', messages: [{ id: 'm40', email: 'news@brand.com', name: 'Brand Co', body: 'Shop the collection now.' }] },
  aaaa0b: { subject: 'Second order missing', messages: [{ id: 'm41', email: 'customer@buyer.com', name: 'Pat Buyer', body: 'My second order #4420 never arrived. Can you check?' }] },
  aaaa06: ownThread('SSB: no site changes in the last 24 hours', 'The site monitor reported no changes.'),
  aaaa07: ownThread('SSB check: no site changes (catalog)', 'No shopper-facing problems.'),
  aaaa08: ownThread('SSB: no site changes in 24 hours', 'No theme changes.'),
  aaaa0a: ownThread('Quote for the Haas probe', 'Forwarding the Renishaw quote for the probe.'),
  aaaa01: { subject: 'Order arrived damaged', messages: [
    { id: 'm1', email: 'customer@buyer.com', name: 'Pat Buyer', body: 'Hi, my order #4411 arrived with a cracked top. Can you send a replacement?\n\nOn Mon, Dec 1, 2026 at 9:00 AM Shop <shop@x.com> wrote:\n> OLD QUOTED TEXT about shipping' },
  ] },
  aaaa02: { subject: 'Haas probe broken', messages: [
    { id: 'm2', email: 'aburke@example.com', name: 'Andy Burke', body: 'The probe on the Haas is broken. Should I order the Renishaw replacement for $1,900?\n--\nAndy Burke | Machine shop' },
    { id: 'm3', email: 'jake@example.com', name: 'Jake', body: 'Let me check the budget.' },
  ] },
  aaaa03: { subject: 'Payout failed for Pacific Rim', messages: [
    { id: 'm4', email: 'no-reply@shopify.com', name: 'Shopify', body: 'We could not deposit your payout of $2,340.12. Update your bank details.\nUnsubscribe from these emails' },
  ] },
};
const GMAIL_PAGE = (id) => `<!doctype html><title>Search results - ${id}@example.com - Gmail</title>
<body style="margin:0;background:#fff7e6"><div id=app></div><script>
const DATA = ${JSON.stringify(MAIL[id] || {})};
const THREADS = ${JSON.stringify(id === 'a' ? THREADS : {})};
const ARCHIVED = ${JSON.stringify(archivedNow())};
const UNREAD = ${JSON.stringify(markedUnread)};
const NO_LIST_BUTTONS = ${noListButtons};
const words = (x) => x.toLowerCase().replace(/[^a-z0-9\\s']/g, ' ').split(/\\s+/).filter(Boolean);
const esc = (s) => s.replace(/[&<>"]/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
function draw() {
  const t = location.hash.match(/^#all\\/(\\w+)$/);
  if (t) {
    const th = THREADS[t[1]];
    if (!th) return;
    document.getElementById('app').innerHTML = '<div style="display:none"><div role="button" act="2" aria-label="Mark as unread" id="unread">Mark as unread</div>' + (ARCHIVED.includes(t[1]) ? '<div role="button" act="8" aria-label="Move to Inbox" id="inbox">Move to Inbox</div>' : '<div role="button" act="7" data-tooltip="Archive (e)" id="archive">Archive</div>') + '</div><div role="button" aria-label="More email options">⋮</div><div role="main"><h2 class="hP" data-legacy-thread-id="' + t[1] + '">' + esc(th.subject) + '</h2>' +
      th.messages.map((m) => '<div class="adn" data-legacy-message-id="' + m.id + '"><span class="gD" email="' + esc(m.email) + '" name="' + esc(m.name) + '">' + esc(m.name) + '</span><span class="g3" title="Tue, Dec 9, 2026, 3:14 PM">3:14 PM</span><div class="a3s" style="white-space:pre-wrap">' + esc(m.body) + '</div></div>').join('') + '</div>';
    document.getElementById('unread').addEventListener('mousedown', () => fetch('https://mail.google.com/__unread/' + t[1]));
    document.getElementById('archive')?.addEventListener('mousedown', () => fetch('https://mail.google.com/__act/archive/' + t[1]));
    document.getElementById('inbox')?.addEventListener('mousedown', () => fetch('https://mail.google.com/__act/inbox/' + t[1]));
    return;
  }
  const m = decodeURIComponent(location.hash).match(/^#search\\/(.*?)(?:\\/p(\\d+))?$/);
  if (!m) { document.getElementById('app').innerHTML = '<div role="listitem"><a href="#inbox" aria-label="Inbox">Inbox</a></div>'; return; }
  const key = Object.keys(DATA).filter((k) => m[1].startsWith(k)).sort((x, y) => y.length - x.length)[0];
  let all = key ? DATA[key] : [];
  if (m[1].startsWith('in:inbox')) all = all.filter((r) => !ARCHIVED.includes(r.id)); // archived mail leaves the inbox
  const sq = m[1].match(/subject:\\(([^)]*)\\)/);
  if (sq) {
    const want = words(sq[1]);
    const where = m[1].startsWith('-in:inbox') ? 'out' : m[1].startsWith('in:inbox') ? 'in' : 'any';
    // Like the reported Gmail, a subject search can miss a thread (aaaa01); the inbox fallback must find it.
    all = Object.entries(THREADS).filter(([id, th]) => !(where === 'any' && id === 'aaaa01') && want.every((x) => words(th.subject).includes(x))
      && (where === 'any' || (where === 'out') === ARCHIVED.includes(id)))
      .map(([id, th]) => ({ id, email: th.messages[0].email, name: th.messages[0].name, subject: th.subject, snippet: th.messages[0].body.slice(0, 40), unread: UNREAD.includes(id) }));
  }
  const page = Number(m[2] || 1);
  const rows = all.slice((page - 1) * 50, page * 50);
  document.getElementById('app').innerHTML = (NO_LIST_BUTTONS ? '<div id="ltb" style="display:none"></div>' : '<div id="ltb" style="display:none"><div role="button" act="7" aria-label="Archive">A</div><div role="button" act="1" aria-label="Mark as read">R</div><div role="button" act="2" aria-label="Mark as unread">U</div><div role="button" act="8" aria-label="Move to Inbox">I</div></div>')
    + '<div role="main"><table>' + (rows.length ? rows.map((r) =>
    '<tr class="zA ' + (r.unread ? 'zE' : 'yO') + '" data-id="' + esc(r.id) + '"><td><div role="checkbox" aria-checked="false"></div></td><td class="yX xY"><div class="yW"><span email="' + esc(r.email) + '" name="' + esc(r.name) + '">' + esc(r.name) + '</span></div></td>' +
    '<td><span class="bog"><span data-legacy-thread-id="' + esc(r.id) + '">' + esc(r.subject) + '</span></span><span class="y2"> - ' + esc(r.snippet) + '</span></td>' +
    '<td class="xW"><span title="Tue, Dec 9, 2026, 3:14 PM">3:14 PM</span></td></tr>').join('') : '<tr><td class="TC">No messages matched your search.</td></tr>') + '</table></div>';
}
document.addEventListener('click', (e) => {
  const box = e.target.closest('[role="checkbox"]');
  if (!box) return;
  box.setAttribute('aria-checked', box.getAttribute('aria-checked') === 'true' ? 'false' : 'true');
  document.getElementById('ltb').style.display = document.querySelector('[role="checkbox"][aria-checked="true"]') ? '' : 'none';
});
document.addEventListener('mousedown', (e) => {
  const b = e.target.closest('#ltb [act]');
  if (!b) return;
  const path = { 7: '__act/archive/', 8: '__act/inbox/', 2: '__unread/', 1: '__read/' }[b.getAttribute('act')];
  for (const box of document.querySelectorAll('[role="checkbox"][aria-checked="true"]')) {
    const tr = box.closest('tr');
    fetch('https://mail.google.com/' + path + tr.dataset.id);
    if (path === '__unread/') tr.classList.add('zE');
    if (path === '__act/archive/' || path === '__act/inbox/') tr.remove();
  }
});
setTimeout(draw, 250);
window.addEventListener('hashchange', () => { document.getElementById('app').innerHTML = ''; setTimeout(draw, 150); });
</script>`;
const markedUnread = [];
const gmailActions = [];
const markedRead = [];
let noListButtons = false; // true: Gmail shows no buttons anywhere
function archivedNow() {
  const out = new Set();
  for (const a of gmailActions) { const [act, id] = a.split('/'); if (act === 'archive') out.add(id); else out.delete(id); }
  return [...out];
}
app.on('session-created', (ses) => ses.protocol.handle('https', (req) => {
  const id = (ses.storagePath?.match(/acct-(\w)/) || [])[1];
  const u = new URL(req.url);
  if (u.hostname === 'mail.google.com' && u.pathname.startsWith('/__unread/')) { markedUnread.push(u.pathname.slice(10)); return new Response('ok'); }
  if (u.hostname === 'mail.google.com' && u.pathname.startsWith('/__read/')) { markedRead.push(u.pathname.slice(8)); return new Response('ok'); }
  if (u.hostname === 'mail.google.com' && u.pathname.startsWith('/__act/')) { gmailActions.push(u.pathname.slice(7)); return new Response('ok'); }
  if (u.hostname === 'mail.google.com') {
    if (id === 'c') return Response.redirect('https://accounts.google.com/v3/signin/identifier', 302);
    return new Response(GMAIL_PAGE(id), { headers: { 'content-type': 'text/html' } });
  }
  return new Response('<title>Sign in</title><body>sign in</body>', { headers: { 'content-type': 'text/html' } });
}));

// ---------- fake Claude ----------
const requests = [];
const verdictFor = (addr) => (
  addr.includes('brand.com') ? { verdict: 'skip', what_it_is: 'Retail promotions', important_when: [], reason: 'Marketing, rarely opened', confidence: 'high' }
    : addr.includes('shopify') ? { verdict: 'skip_unless', what_it_is: 'Shopify store notifications', important_when: ['payout failed', 'chargeback'], reason: 'Orders routine, payouts matter', confidence: 'high' }
      : addr.includes('mail.shop.com') ? { verdict: 'skip', what_it_is: 'Deal emails', important_when: [], reason: 'Bulk deals', confidence: 'medium' }
        : { verdict: 'triage', what_it_is: 'Business contact', important_when: [], reason: 'Real correspondence', confidence: 'high' });
const tierFor = (addr) => (
  addr.startsWith('aburke') ? { tier: 'key', role: 'machine shop lead', reason: 'You write often about machines', confidence: 'high' }
    : addr.startsWith('alison') ? { tier: 'key', role: 'SSB graphic designer', reason: 'Print work for SSB', confidence: 'medium' }
      : addr.startsWith('technology') ? { tier: 'noise', role: 'automated reports', reason: 'Automated usage report', confidence: 'high' }
        : { tier: 'normal', role: 'supplier', reason: 'Occasional orders', confidence: 'high' });
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const json = JSON.parse(body || '{}');
    requests.push({ url: req.url, headers: req.headers, body: json });
    const prompt = json.messages[0].content;
    const senders = [...prompt.matchAll(/<sender id="(s\d+)">\naddress: (\S+)/g)].map(([, id, addr]) => ({ id, ...verdictFor(addr) }));
    const people = [...prompt.matchAll(/<person id="(p\d+)">\naddress: (\S+)/g)].map(([, id, addr]) => ({ id, ...tierFor(addr) }));
    const threads = [...prompt.matchAll(/<thread id="(t\d+)">[\s\S]*?subject: (.*)/g)].map(([, id, subject]) => ({
      id, summary: `Summary of ${subject}`, action: subject.includes('damaged') ? 'Send Pat a replacement top' : '', why: 'test',
      bucket: /no site changes/.test(subject) ? 'low' : /damaged|Haas|Payout|missing/.test(subject) ? 'needs_you' : 'fyi',
      evidence: subject.includes('damaged') ? 'arrived with a cracked top' : subject.includes('Haas') ? 'this sentence is not in the email' : '',
      urgency: subject.includes('damaged') ? 'today' : 'none', confidence: 'high',
    }));
    const proposals = [...prompt.matchAll(/<candidate id="(c\d+)">\n[^:]+: (\S+)/g)].map(([, id, target]) => (
      target === 'customer@buyer.com' ? { id, change: 'key', phrases: [], subject_has: [], role: 'wholesale customer', reason: 'Customer with an order problem', confidence: 'high' }
        : target === 'a@example.com' && prompt.includes('PROTECTED') ? { id, change: 'skip', phrases: [], subject_has: ['No site changes'], role: '', reason: 'Routine site monitor reports', confidence: 'high' }
          : { id, change: 'keep', phrases: [], subject_has: [], role: '', reason: '', confidence: 'high' }));
    const asked = prompt.startsWith('Question:') ? {
      answer: 'Yes. You replied on Dec 9 that the replacement top shipped.', status: 'done',
      sources: [{ ref: 'r1', quote: 'Replacement top shipped today' }],
    } : null;
    const answer = asked || threads.length ? asked || { threads } : prompt.includes('<candidate') ? { proposals } : people.length ? { people } : { senders };
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      id: 'msg_test', type: 'message', role: 'assistant', model: json.model, stop_reason: 'end_turn', stop_sequence: null,
      content: [{ type: 'text', text: JSON.stringify(answer) }],
      usage: { input_tokens: 2000, output_tokens: 1500, cache_creation_input_tokens: 1200, cache_read_input_tokens: 0 },
    }));
  });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { ok ? pass++ : fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`); };
const KEY = 'sk-ant-test-1234567890-WXYZ';

server.listen(0, '127.0.0.1', () => {
  process.env.MCC_TEST_ANTHROPIC_URL = `http://127.0.0.1:${server.address().port}`;
  require(path.join(__dirname, '..', 'main.js'));
});

app.whenReady().then(async () => {
  await sleep(3000);
  const mainWin = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().startsWith('file:'));
  const ui = (js) => mainWin.webContents.executeJavaScript(js);
  await ui(`window.__alerts = []; window.alert = (m) => window.__alerts.push(m); 1`);
  const waitIdle = async (max = 90) => { for (let i = 0; i < max * 2; i++) { await sleep(500); if (!(await ui('!!agentJob'))) return; } };

  // 1. Agent page and API key
  await ui(`document.querySelector('#view-toggle [data-view=agent]').click()`); await sleep(500);
  check('Agent page opens', !(await ui(`document.querySelector('#agent').hidden`)) && (await ui(`document.querySelector('#tiles').hidden`)));
  check('review needs a key first', await ui(`document.querySelector('#audit-review').hidden || document.querySelector('#audit-review').disabled`));
  await ui(`document.querySelector('#ai-key').value = ${JSON.stringify(KEY)}; document.querySelector('#ai-profile').value = 'I run a tonewood business and two Shopify stores.'; document.querySelector('#ai-save').click()`);
  await sleep(500);
  const st = JSON.stringify(await ui('window.mcc.agent.get()'));
  check('API key saved, never sent to the UI', st.includes('"hasKey":true') && st.includes('…WXYZ') && !st.includes(KEY));
  check('API key not stored in plain text', !fs.readFileSync(path.join(DATA, 'agent.json'), 'utf8').includes(KEY));

  // 2. Scan
  await ui(`document.querySelector('#audit-scan').click()`); await sleep(1500);
  check('scan shows progress', /reading|Starting/.test(await ui(`document.querySelector('#audit-progress .text').textContent`)));
  await waitIdle();
  const a1 = await ui('window.mcc.agent.get()');
  const by = Object.fromEntries(a1.senders.map((x) => [x.key, x]));
  check('senders grouped across accounts and pages', by['news@brand.com']?.count === 65 && by['news@brand.com'].accounts.length === 2, JSON.stringify(by['news@brand.com'] && { c: by['news@brand.com'].count, a: by['news@brand.com'].accounts }));
  check('opened count from read/unread rows', by['news@brand.com'] && by['news@brand.com'].count - by['news@brand.com'].unread === 6);
  check('per-email bounce addresses grouped by domain', by['*@mail.shop.com']?.count === 3);
  check('"you\'ve emailed them" from Sent', by['supplier@wood.com']?.youEmailed === true && by['news@brand.com'].youEmailed === false);
  check('own address never counted as a sender', !by['a@example.com']);
  const pe = Object.fromEntries(a1.people.map((p) => [p.email, p]));
  check('people found from everyday mail and Sent', pe['aburke@example.com']?.received === 3 && pe['aburke@example.com'].sentTo === 1 && pe['supplier@wood.com']?.sentTo === 1, JSON.stringify(pe['aburke@example.com'] && { r: pe['aburke@example.com'].received, s: pe['aburke@example.com'].sentTo }));
  check('own domain marked as team', pe['aburke@example.com']?.team === true && pe['alisonwattie@gmail.com']?.team === false);
  check('one-off emails you never answered are left out', !pe['oneoff@random.com'] && !pe['news@brand.com'], JSON.stringify(Object.keys(pe)) + ' / ' + JSON.stringify(a1.senders.map((x) => x.key)));
  check('signed-out account reported, not silently empty', /not signed in/.test(a1.scan.accounts.c?.error || ''), JSON.stringify(a1.scan.accounts.c));
  check('scan sent nothing to the AI', requests.length === 0);
  const btn = await ui(`document.querySelector('#audit-review').textContent`);
  check('review button shows sender count and estimate', /Review 4 people and 5 senders with Claude \(about (\$|<\$)/.test(btn), btn);

  // 3. AI review
  await ui(`document.querySelector('#audit-review').click()`); await waitIdle();
  const r0 = requests[0] || { headers: {}, body: {} };
  check('people first, then one batch of senders', requests.length === 2 && requests[0].body.messages[0].content.includes('<person') && requests[1].body.messages[0].content.includes('<sender'), `requests=${requests.length}`);
  check('sender audit knows your key people', requests[1]?.body.system[0].text.includes('aburke@example.com — machine shop lead (suggested)'));
  check('request uses the saved key, the model and refusal fallback', (r0.headers['x-api-key'] === KEY || r0.headers.authorization === `Bearer ${KEY}`) && r0.body.model === 'claude-opus-5-5'
    && String(r0.headers['anthropic-beta']).includes('server-side-fallback-2026-07-01') && r0.body.fallbacks === 'default', `${r0.body.model} ${r0.headers['anthropic-beta']} fb=${JSON.stringify(r0.body.fallbacks)} url=${r0.url}`);
  check('instructions cached, answer in a fixed JSON shape', r0.body.system?.[0]?.cache_control?.type === 'ephemeral' && r0.body.output_config?.format?.type === 'json_schema');
  check('"about you" goes to Claude', r0.body.system?.[0]?.text.includes('tonewood business'));
  check('key never inside the prompt', !JSON.stringify(r0.body).includes(KEY));
  const a2 = await ui('window.mcc.agent.get()');
  const by2 = Object.fromEntries(a2.senders.map((x) => [x.key, x]));
  check('verdicts stored', by2['news@brand.com'].verdict === 'skip' && by2['no-reply@shopify.com'].verdict === 'skip_unless' && by2['no-reply@shopify.com'].importantWhen.includes('payout failed'));
  check('nothing approved automatically', a2.senders.every((x) => !x.approved));
  check('spend tracked', a2.settings.spentUSD > 0, String(a2.settings.spentUSD));
  const agentMod = require(path.join(__dirname, '..', 'agent'));
  check('unapproved rules filter nothing', agentMod.shouldTriage({ from: 'news@brand.com', subject: 'Sale' }).action === 'triage');

  // 4. Approve
  check('rules list shows every reviewed sender', (await ui(`document.querySelectorAll('#rules-list .rule').length`)) === 5);
  await ui(`document.querySelector('#rules-approve').click()`); await sleep(500);
  check('approve high-confidence leaves the medium one for you', (await ui(`document.querySelectorAll('#rules-list .rule').length`)) === 1
    && (await ui(`document.querySelector('#rules-list .rule').dataset.key`)) === '*@mail.shop.com');
  check('approved skip rule now filters', agentMod.shouldTriage({ from: 'news@brand.com', subject: 'Sale 3' }).action === 'skip');
  check('skip-unless phrase still triaged', agentMod.shouldTriage({ from: 'no-reply@shopify.com', subject: 'Payout failed' }).action === 'triage'
    && agentMod.shouldTriage({ from: 'no-reply@shopify.com', subject: 'Order #1009 confirmed' }).action === 'skip');
  await ui(`document.querySelector('#rules-list .rule [data-v=triage]').click()`); await sleep(500);
  const a3a = await ui('window.mcc.agent.get()');
  check('changing a rule only drafts it: row stays put, nothing saved',
    (await ui(`document.querySelectorAll('#rules-list .rule').length`)) === 1
    && (await ui(`document.querySelector('#rules-list .rule').classList.contains('dirty')`))
    && (await ui(`document.querySelector('#rules-list .rule [data-v=triage]').classList.contains('on')`))
    && a3a.senders.find((x) => x.key === '*@mail.shop.com').verdict !== 'triage');
  await ui(`document.querySelector('#rules-list .rule .approve').click()`); await sleep(500);
  const a3 = await ui('window.mcc.agent.get()');
  const shop = a3.senders.find((x) => x.key === '*@mail.shop.com');
  check('ticking the box saves and moves it', shop.verdict === 'triage' && shop.decidedBy === 'you' && shop.approved
    && (await ui(`document.querySelectorAll('#rules-list .rule').length`)) === 0);

  // 4b. People
  check('people card lists everyone', !(await ui(`document.querySelector('#people-card').hidden`)) && (await ui(`document.querySelectorAll('#people-tabs .tab')[0].textContent`)) === 'Key2');
  check('suggested key person is read even before confirming', agentMod.shouldTriage({ from: 'alisonwattie@gmail.com', subject: 'Proofs' }).action === 'triage');
  check('unconfirmed noise person filters nothing', agentMod.shouldTriage({ from: 'technology@example.com', subject: 'Monthly Water Usage Update' }).action === 'triage');
  await ui(`document.querySelector('#people-confirm').click()`); await sleep(500);
  check('confirmed noise person is skipped', agentMod.shouldTriage({ from: 'technology@example.com', subject: 'Monthly Water Usage Update' }).action === 'skip');
  check('key person flagged', agentMod.shouldTriage({ from: 'aburke@example.com', subject: 'Haas probe' }).key === true);
  await ui(`document.querySelector('#person-add-email').value = 'Buyer@SSBShop.com'; document.querySelector('#person-add-role').value = 'top SSB wholesale buyer'; document.querySelector('#person-add').click()`); await sleep(500);
  const a5 = await ui('window.mcc.agent.get()');
  const buyer = a5.people.find((p) => p.email === 'buyer@ssbshop.com');
  check('you can add someone the scan missed', buyer?.tier === 'key' && buyer.confirmed && buyer.role === 'top SSB wholesale buyer');
  const alison = `[...document.querySelectorAll('#people-list .rule')].find((r) => r.dataset.email === 'alisonwattie@gmail.com')`;
  await ui(`${alison}.querySelector('[data-t=normal]').click()`); await sleep(500);
  await ui(`const r = ${alison}.querySelector('.role'); r.value = 'designer (SSB)'; r.dispatchEvent(new Event('input')); r.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' })); r.dispatchEvent(new Event('change'))`); await sleep(500);
  const a6a = await ui('window.mcc.agent.get()');
  check('tier and role edits wait for the checkbox (Enter does not save)', a6a.people.find((p) => p.email === 'alisonwattie@gmail.com').tier === 'key'
    && (await ui(`!!${alison} && ${alison}.classList.contains('dirty')`)));
  await ui(`${alison}.querySelector('.approve').click()`); await sleep(500);
  const a6 = await ui('window.mcc.agent.get()');
  check('ticking saves tier and role together', a6.people.find((p) => p.email === 'alisonwattie@gmail.com').role === 'designer (SSB)' && a6.people.find((p) => p.email === 'alisonwattie@gmail.com').confirmed && a6.people.find((p) => p.email === 'alisonwattie@gmail.com').tier === 'normal' && a6.people.find((p) => p.email === 'alisonwattie@gmail.com').decidedBy === 'you');
  check('new-account emails always read', agentMod.shouldTriage({ from: 'news@brand.com', subject: 'Welcome to your new store' }).action === 'triage');

  // 5. Rescan keeps decisions and doesn't re-bill
  await ui(`document.querySelector('#audit-scan').click()`); await sleep(500); await waitIdle();
  const a4 = await ui('window.mcc.agent.get()');
  check('rescan keeps verdicts and approvals', a4.senders.find((x) => x.key === '*@mail.shop.com').decidedBy === 'you'
    && a4.senders.find((x) => x.key === 'news@brand.com').approved && a4.unreviewed === 0 && a4.peopleUnreviewed === 0
    && a4.people.find((p) => p.email === 'buyer@ssbshop.com')?.tier === 'key');

  // 6. Triage
  await ui(`document.querySelector('#agent-tabs [data-tab=triage]').click()`); await sleep(300);
  check('Triage tab shows', !(await ui(`document.querySelector('#agent-triage').hidden`)) && (await ui(`document.querySelector('#agent-setup').hidden`)));
  await ui(`document.querySelector('#tri-check').click()`); await sleep(500); await waitIdle();
  const t1 = (await ui('window.mcc.agent.get()')).triage;
  const tb = Object.fromEntries(t1.threads.map((t) => [t.thread, t]));
  check('check reads the inbox and applies filters', t1.threads.length === 9 && tb.aaaa04.bucket === 'skipped' && tb.aaaa05.bucket === 'skipped' && t1.pending === 7,
    JSON.stringify(t1.threads.map((t) => [t.thread, t.bucket, t.ruleWhy])));
  check('critical phrase gets past a skip-unless rule', tb.aaaa03.bucket === null && /payout failed/.test(tb.aaaa03.ruleWhy));
  check('signed-out account reported', t1.accounts.c?.status === 'error');
  const before = requests.length;
  await ui(`document.querySelector('#tri-run').click()`); await sleep(500); await waitIdle();
  const t2 = (await ui('window.mcc.agent.get()')).triage;
  const tb2 = Object.fromEntries(t2.threads.map((t) => [t.thread, t]));
  const triReqs = requests.slice(before).filter((r) => r.body.messages[0].content.includes('<thread'));
  const triReq = triReqs[0];
  const triText = triReq?.body.messages[0].content || '';
  check('summaries come back', tb2.aaaa01.bucket === 'needs_you' && tb2.aaaa01.result.summary.includes('damaged') && tb2.aaaa01.result.action.includes('replacement'));
  check('full thread text sent, quotes/signatures/footers stripped', triText.includes('cracked top') && triText.includes('Renishaw')
    && !triText.includes('OLD QUOTED TEXT') && !triText.includes('Machine shop') && !/unsubscribe/i.test(triText));
  check('key person is marked for Claude', /aburke@example\.com. — KEY PERSON: machine shop lead/.test(triText));
  check('evidence checked against the email', tb2.aaaa01.result.evidenceOk === true && tb2.aaaa02.result.evidenceOk === false);
  check('unread threads put back to unread', markedUnread.sort().join() === 'aaaa01,aaaa02', JSON.stringify(markedUnread));
  check('skipped mail never sent to Claude', triReqs.length && !triReqs.some((r) => r.body.messages[0].content.includes('Sale 99')));
  check('each email says unread, read with no reply, or replied', (await ui(`document.querySelector('[data-key="a:aaaa01"] .tbadge.unread')?.textContent`)) === 'unread'
    && (await ui(`document.querySelector('[data-key="a:aaaa03"] .tbadge.noreply')?.textContent`)) === 'read · no reply yet'
    && /opened \(read\) already, the person has not replied/.test(triReqs.map((r) => r.body.messages[0].content).join(' ')));
  check('needs-you list shows the customer first', (await ui(`document.querySelector('.tri-needs_you .titem').dataset.key`)) === 'a:aaaa01'
    && (await ui(`document.querySelector('.tri-needs_you .titem .tbadge.today') !== null`)));
  check('unverified quote is flagged', (await ui(`document.querySelector('[data-key="a:aaaa02"] .warn') !== null`)));
  check('suggestions badge on the Setup tab', (await ui(`document.querySelector('#setup-badge').textContent`)) === '2' && !(await ui(`document.querySelector('#setup-badge').hidden`))
    && (await ui(`document.querySelector('#agent-setup').contains(document.querySelector('#proposals-card'))`)));
  const personProp = t2.proposals.find((p) => p.kind === 'person');
  const subjProp = t2.proposals.find((p) => p.kind === 'subject');
  check('suggestion for a new person', t2.proposals.length === 2 && personProp?.target === 'customer@buyer.com' && personProp.change === 'key', JSON.stringify(t2.proposals.map((p) => [p.kind, p.target])));
  check('your own address gets a subject filter, not a sender skip', subjProp?.target === 'a@example.com' && subjProp.subjectHas.join() === 'no site changes'
    && !t2.proposals.some((p) => p.kind === 'sender' && p.target === 'a@example.com'));
  await ui(`document.querySelector('#proposals-list [data-id="${personProp.id}"] .p-accept').click()`); await sleep(500);
  const a7 = await ui('window.mcc.agent.get()');
  check('accepting a suggestion updates your people', a7.people.find((p) => p.email === 'customer@buyer.com')?.tier === 'key' && a7.triage.proposals.length === 1);
  await ui(`document.querySelector('#proposals-list [data-id="${subjProp.id}"] .p-accept').click()`); await sleep(500);
  const a8 = (await ui('window.mcc.agent.get()')).triage;
  const own = (id) => a8.threads.find((t) => t.thread === id);
  check('subject filter skips only the reports', own('aaaa06').bucket === 'skipped' && own('aaaa07').bucket === 'skipped' && own('aaaa0a').bucket !== 'skipped' && own('aaaa0a').bucket !== null
    && /subject filter/.test(own('aaaa06').ruleWhy));
  await ui(`document.querySelector('[data-key="a:aaaa03"] .t-move').value = 'fyi'; document.querySelector('[data-key="a:aaaa03"] .t-move').dispatchEvent(new Event('change'))`); await sleep(500);
  await ui(`document.querySelector('[data-key="a:aaaa02"] .t-done').click()`); await sleep(500); await waitIdle();
  const t3 = (await ui('window.mcc.agent.get()')).triage;
  check('moving a thread records a correction', t3.corrections === 1 && t3.threads.find((t) => t.thread === 'aaaa03').bucket === 'fyi');
  check('done hides it from Needs you', t3.threads.find((t) => t.thread === 'aaaa02').done && (await ui(`document.querySelector('.tri-done [data-key="a:aaaa02"]') !== null`)));
  check('done archives it in Gmail', gmailActions.join() === 'archive/aaaa02' && t3.threads.find((t) => t.thread === 'aaaa02').archived, JSON.stringify(gmailActions));
  await ui(`document.querySelector('.tri-done').open = true; document.querySelector('[data-key="a:aaaa02"] .t-done').click()`); await sleep(500); await waitIdle();
  const t3b = (await ui('window.mcc.agent.get()')).triage.threads.find((t) => t.thread === 'aaaa02');
  check('not done moves it back to the inbox, unread', gmailActions.join() === 'archive/aaaa02,inbox/aaaa02' && !t3b.done && !t3b.archived
    && markedUnread.filter((x) => x === 'aaaa02').length === 2, JSON.stringify({ gmailActions, markedUnread }));
  gmailActions.push('archive/aaaa03'); // you archive it yourself in Gmail
  await ui(`document.querySelector('[data-key="a:aaaa03"] .t-done').click()`); await sleep(500); await waitIdle();
  check('done on something you already archived in Gmail just marks it done', (await ui('window.mcc.agent.get()')).triage.threads.find((t) => t.thread === 'aaaa03').done
    && gmailActions.length === 3 && (await ui('window.__alerts.length')) === 0 && (await ui('agentJob')) === null);
  await ui(`document.querySelector('#tri-archive').click()`); await sleep(300);
  await ui(`document.querySelector('[data-key="a:aaaa02"] .t-done').click()`); await sleep(500); await waitIdle();
  check('with archiving off, done changes nothing in Gmail', gmailActions.length === 3 && (await ui('window.mcc.agent.get()')).triage.threads.find((t) => t.thread === 'aaaa02').done);
  await ui(`document.querySelector('#tri-archive').click()`); await sleep(300);
  const before2 = requests.length;
  await ui(`document.querySelector('#tri-check').click()`); await sleep(500); await waitIdle();
  const t4 = (await ui('window.mcc.agent.get()')).triage;
  check('unchanged threads are not summarized again', t4.pending === 0 && requests.length === before2 && t4.threads.find((t) => t.thread === 'aaaa01').result);
  // Ask Claude about one email
  await ui(`document.querySelector('[data-key="a:aaaa01"] .t-asktoggle').click()`); await sleep(200);
  check('ask box opens with quick questions', (await ui(`document.querySelectorAll('[data-key="a:aaaa01"] .tchips button').length`)) === 3);
  const before3 = requests.length;
  await ui(`document.querySelector('[data-key="a:aaaa01"] .tchips button').click()`); await sleep(500); await waitIdle();
  const askReq = requests.slice(before3).find((r) => r.body.messages[0].content.startsWith('Question:'));
  const askText = askReq?.body.messages[0].content || '';
  check('ask sends the thread and related mail', askText.includes('taken care of') && askText.includes('cracked top') && askText.includes('SENT BY THE PERSON') && askText.includes('Replacement top shipped'));
  const t5 = (await ui('window.mcc.agent.get()')).triage.threads.find((t) => t.thread === 'aaaa01');
  check('answer saved with status and source', t5.asks[0]?.status === 'done' && /^You sent: RE: Order arrived damaged/.test(t5.asks[0].sources[0]?.label));
  check('answer shown on the email', /replacement top shipped/.test(await ui(`document.querySelector('[data-key="a:aaaa01"] .tanswer .atext').textContent`))
    && (await ui(`document.querySelector('[data-key="a:aaaa01"] .tanswer .astatus').textContent`)) === 'Taken care of'
    && !(await ui(`document.querySelector('[data-key="a:aaaa01"] .a-done').hidden`)));
  check('reading the thread to answer keeps it unread', markedUnread.filter((x) => x === 'aaaa01').length === 2);
  // A skipped thread you move gets summarized next time
  await ui(`document.querySelector('.tri-skipped').open = true; const m = document.querySelector('[data-key="a:aaaa04"] .t-move'); m.value = 'needs_you'; m.dispatchEvent(new Event('change'))`); await sleep(500);
  check('moved skipped thread is labelled and queued', /Your filters skipped this/.test(await ui(`document.querySelector('[data-key="a:aaaa04"] .twhy').textContent`))
    && (await ui('window.mcc.agent.get()')).triage.pending === 1);
  // Keep watching: new mail arrives, gets checked and summarized on its own
  MAIL.a['in:inbox'].unshift(tRow('aaaa0b', 'customer@buyer.com', 'Pat Buyer', 'Second order missing', 'My second order never arrived', true));
  const beforeW = requests.length;
  await ui(`document.querySelector('#watch-on').checked = true; document.querySelector('#watch-on').dispatchEvent(new Event('change'))`); await sleep(3500); await waitIdle(); await sleep(1500); await waitIdle();
  const aw = await ui('window.mcc.agent.get()');
  const newT = aw.triage.threads.find((t) => t.thread === 'aaaa0b');
  const wReqs = requests.slice(beforeW).filter((r) => r.body.messages[0].content.includes('<thread'));
  check('keep watching checks and summarizes new mail by itself', aw.watch.enabled && aw.watch.minutes === 15 && aw.watch.dailyUSD === 2
    && newT?.bucket === 'needs_you' && wReqs.length === 1 && !wReqs[0].body.messages[0].content.includes('cracked top'), JSON.stringify(aw.watch));
  check('watch tracks today\'s spend and reports', aw.watch.spentToday > 0 && /1 needs you/.test(aw.watch.lastResult) && /Today: \$/.test(await ui(`document.querySelector('#watch-note').textContent`)), JSON.stringify(aw.watch) + (await ui(`document.querySelector('#watch-note').textContent`)));
  await ui(`document.querySelector('#watch-on').checked = false; document.querySelector('#watch-on').dispatchEvent(new Event('change'))`); await sleep(300);
  check('no error popups', (await ui('window.__alerts.length')) === 0, JSON.stringify(await ui('window.__alerts')));

  // A Gmail step that fails leaves troubleshooting info (no email content)
  noListButtons = true;
  await ui(`document.querySelector('.tri-skipped').open = true; document.querySelector('[data-key="a:aaaa05"] .t-done').click()`); await sleep(500); await waitIdle(60);
  const info = JSON.parse(await ui('window.mcc.agent.troubleshooting()'));
  check('failed Gmail step is reported and logged', /couldn't be archived/.test((await ui('window.__alerts')).join(' ')) && (await ui('window.mcc.agent.get()')).problems === 1
    && info.problems[0].step === 'archive' && Array.isArray(info.problems[0].diagnostics?.list?.buttons) && info.problems[0].diagnostics.list.rowIsHere === true && info.problems[0].diagnostics.searches.some((x) => x.found) && !JSON.stringify(info).includes('Water Usage'), JSON.stringify(info).slice(0, 400));
  check('troubleshooting button shows', !(await ui(`document.querySelector('#trouble-row').hidden`)));

  const shot = process.env.MCC_SHOT;
  if (shot) {
    await ui(`document.querySelector('#tri-results').scrollIntoView()`); await sleep(300);
    fs.writeFileSync(shot, (await mainWin.webContents.capturePage()).toPNG());
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  server.close();
  fs.rmSync(DATA, { recursive: true, force: true });
  app.exit(fail ? 1 : 0);
});
setTimeout(() => { console.log('FAIL  test timed out'); app.exit(1); }, 420_000).unref();
