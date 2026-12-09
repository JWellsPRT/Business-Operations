// End-to-end test of the sender audit: runs the real app against a fake Gmail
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
    'category:promotions': many(60, (i) => row('news@brand.com', 'Brand Co', `Sale ${i}: 40% off`, 'Shop the collection now', i, i % 10 !== 0)),
    'category:updates': [
      ...many(4, (i) => row('no-reply@shopify.com', 'Shopify', `Order #10${i} confirmed`, 'Your customer placed an order', i, false)),
      row('no-reply@shopify.com', 'Shopify', 'Payout failed for Pacific Rim', 'We could not deposit your payout', 9),
      row('supplier@wood.com', 'Wood Supply', 'Spring catalog', 'New maple sets in stock', 1, false),
      ...many(3, (i) => row(`bounce-${'a1b2c3d4e5f6a7b8'.slice(i)}${i}9f8e7d6c5b@mail.shop.com`, 'Shop Mail', `Deals ${i}`, 'Weekly deals', i)),
    ],
    'from:(noreply': [row('alerts@bank.com', 'Bank', 'Security alert', 'New sign-in on your account', 1, false)],
    'in:sent': [row('supplier@wood.com', 'Wood Supply', 'RE: order', 'Thanks', 1, false)],
  },
  b: { 'category:promotions': many(5, (i) => row('news@brand.com', 'Brand Co', `Sale ${i}`, 'Shop now', 100 + i)) },
};
const GMAIL_PAGE = (id) => `<!doctype html><title>Search results - ${id}@example.com - Gmail</title>
<body style="margin:0;background:#fff7e6"><div id=app></div><script>
const DATA = ${JSON.stringify(MAIL[id] || {})};
const esc = (s) => s.replace(/[&<>"]/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
setTimeout(() => {
  const m = decodeURIComponent(location.hash).match(/^#search\\/(.*?)(?:\\/p(\\d+))?$/);
  if (!m) { document.getElementById('app').innerHTML = '<div role="listitem"><a href="#inbox" aria-label="Inbox">Inbox</a></div>'; return; }
  const key = Object.keys(DATA).find((k) => m[1].includes(k));
  const all = key ? DATA[key] : [];
  const page = Number(m[2] || 1);
  const rows = all.slice((page - 1) * 50, page * 50);
  document.getElementById('app').innerHTML = '<div role="main"><table>' + (rows.length ? rows.map((r) =>
    '<tr class="zA ' + (r.unread ? 'zE' : 'yO') + '"><td class="yX xY"><div class="yW"><span email="' + esc(r.email) + '" name="' + esc(r.name) + '">' + esc(r.name) + '</span></div></td>' +
    '<td><span class="bog"><span data-legacy-thread-id="' + esc(r.id) + '">' + esc(r.subject) + '</span></span><span class="y2"> - ' + esc(r.snippet) + '</span></td>' +
    '<td class="xW"><span title="Tue, Dec 9, 2026, 3:14 PM">3:14 PM</span></td></tr>').join('') : '<tr><td class="TC">No messages matched your search.</td></tr>') + '</table></div>';
}, 250);
</script>`;
app.on('session-created', (ses) => ses.protocol.handle('https', (req) => {
  const id = (ses.storagePath?.match(/acct-(\w)/) || [])[1];
  const u = new URL(req.url);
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
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const json = JSON.parse(body || '{}');
    requests.push({ url: req.url, headers: req.headers, body: json });
    const prompt = json.messages[0].content;
    const senders = [...prompt.matchAll(/<sender id="(s\d+)">\naddress: (\S+)/g)].map(([, id, addr]) => ({ id, ...verdictFor(addr) }));
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      id: 'msg_test', type: 'message', role: 'assistant', model: json.model, stop_reason: 'end_turn', stop_sequence: null,
      content: [{ type: 'text', text: JSON.stringify({ senders }) }],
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
  check('signed-out account reported, not silently empty', /not signed in/.test(a1.scan.accounts.c?.error || ''), JSON.stringify(a1.scan.accounts.c));
  check('scan sent nothing to the AI', requests.length === 0);
  const btn = await ui(`document.querySelector('#audit-review').textContent`);
  check('review button shows sender count and estimate', /Review 5 senders with Claude \(about (\$|<\$)/.test(btn), btn);

  // 3. AI review
  await ui(`document.querySelector('#audit-review').click()`); await waitIdle();
  const r0 = requests[0] || { headers: {}, body: {} };
  check('one batched request for 5 senders', requests.length === 1, `requests=${requests.length}`);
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
  const a3 = await ui('window.mcc.agent.get()');
  const shop = a3.senders.find((x) => x.key === '*@mail.shop.com');
  check('your change counts as approval', shop.verdict === 'triage' && shop.decidedBy === 'you' && shop.approved);

  // 5. Rescan keeps decisions and doesn't re-bill
  await ui(`document.querySelector('#audit-scan').click()`); await sleep(500); await waitIdle();
  const a4 = await ui('window.mcc.agent.get()');
  check('rescan keeps verdicts and approvals', a4.senders.find((x) => x.key === '*@mail.shop.com').decidedBy === 'you'
    && a4.senders.find((x) => x.key === 'news@brand.com').approved && a4.unreviewed === 0);
  check('no error popups', (await ui('window.__alerts.length')) === 0, JSON.stringify(await ui('window.__alerts')));

  const shot = process.env.MCC_SHOT;
  if (shot) {
    await ui(`document.querySelector('#rules-tabs .tab:last-child').click()`); await sleep(300);
    fs.writeFileSync(shot, (await mainWin.webContents.capturePage()).toPNG());
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  server.close();
  fs.rmSync(DATA, { recursive: true, force: true });
  app.exit(fail ? 1 : 0);
});
setTimeout(() => { console.log('FAIL  test timed out'); app.exit(1); }, 240_000).unref();
