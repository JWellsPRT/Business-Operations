// The email agent: sender audit (this file), later triage and summaries.
//
// Step 1  Scan: read the last N days of each account's Gmail searches for
//         bulk and automated mail (free, nothing leaves the computer).
// Step 2  Review: Claude looks at each sender and suggests skip / skip unless /
//         always triage (paid, only senders not reviewed before).
// Step 3  Approve: you confirm or change each rule. Only approved rules ever
//         filter anything (see rules.js).

const { ipcMain } = require('electron');
const store = require('./store');
const reader = require('./reader');
const ai = require('./ai');
const { senderKey, decide } = require('./rules');

const CANDIDATE_SEARCHES = [
  { q: 'category:promotions', tag: 'Promotions' },
  { q: 'category:social', tag: 'Social' },
  { q: 'category:updates', tag: 'Updates' },
  { q: 'category:forums', tag: 'Forums' },
  { q: 'from:(noreply OR no-reply OR donotreply OR do-not-reply OR notifications OR notification OR alerts OR newsletter OR news OR marketing OR mailer)', tag: 'automated address' },
  { q: 'unsubscribe', tag: 'has unsubscribe link' },
];
const MAX_PAGES = 6; // per search: up to 300 conversations
const REVIEW_PARALLEL = 3;

let ctx = null; // { getAccounts, partitionFor, send }
let job = null; // { kind: 'scan'|'review', cancelled, text, done, total }

const progress = (patch) => {
  if (job) Object.assign(job, patch);
  ctx.send('agent:progress', job ? { kind: job.kind, text: job.text, done: job.done, total: job.total } : null);
};

// ---------- what the UI sees (never the API key) ----------
function uiState() {
  const s = store.getSettings();
  const data = store.getSenders();
  const key = store.apiKey();
  const senders = Object.values(data.senders).sort((a, b) => b.count - a.count);
  const unreviewed = senders.filter((x) => !x.aiVerdict && !x.decidedBy).length;
  return {
    settings: {
      model: s.model, profile: s.profile, excluded: s.excluded,
      hasKey: !!key, keyHint: key ? `…${key.slice(-4)}` : '', spentUSD: s.spentUSD || 0,
    },
    models: Object.fromEntries(Object.entries(ai.MODELS).map(([id, m]) => [id, m.label])),
    scan: { scannedAt: data.scannedAt, days: data.days, accounts: data.accounts },
    senders,
    unreviewed,
    estimateUSD: ai.estimate(s.model, unreviewed),
    job: job ? { kind: job.kind, text: job.text, done: job.done, total: job.total } : null,
  };
}

// ---------- Step 1: scan ----------
async function scan(days) {
  const accounts = ctx.getAccounts().filter((a) => !store.getSettings().excluded.includes(a.id));
  const prev = store.getSenders();
  const found = {}; // key → stats
  const youEmailed = new Set();
  const accountStatus = {};
  job = { kind: 'scan', cancelled: false, text: 'Starting…', done: 0, total: accounts.length };
  progress({});

  for (const [i, acct] of accounts.entries()) {
    if (job.cancelled) break;
    const w = reader.openReader(ctx.partitionFor(acct.id));
    const seen = new Set();
    let me = '';
    try {
      for (const s of CANDIDATE_SEARCHES) {
        if (job.cancelled) break;
        const res = await reader.search(w, `${s.q} newer_than:${days}d -in:sent -in:drafts -in:chats`, {
          maxPages: MAX_PAGES, isCancelled: () => job.cancelled,
          onPage: (p) => progress({ text: `${acct.label}: reading ${s.tag}, page ${p}` }),
        });
        me = res.me || me;
        for (const row of res.rows) {
          const rowId = row.thread || `${row.subject}|${row.when}`;
          const firstTime = !seen.has(rowId);
          seen.add(rowId);
          for (const p of row.people) {
            if (!p.email || p.email === me) continue;
            const key = senderKey(p.email);
            const x = (found[key] ||= { key, names: [], addresses: [], accounts: [], sources: [], count: 0, unread: 0, samples: [], threads: new Set() });
            if (p.name && !x.names.includes(p.name) && x.names.length < 5) x.names.push(p.name);
            if (!x.addresses.includes(p.email) && x.addresses.length < 5) x.addresses.push(p.email);
            if (!x.accounts.includes(acct.label)) x.accounts.push(acct.label);
            if (!x.sources.includes(s.tag)) x.sources.push(s.tag);
            if (firstTime && !x.threads.has(`${acct.id}:${rowId}`)) {
              x.threads.add(`${acct.id}:${rowId}`);
              x.count++;
              if (row.unread) x.unread++;
              if (x.samples.length < 6 && !x.samples.some((m) => m.subject === row.subject)) {
                x.samples.push({ subject: row.subject, snippet: row.snippet, when: row.when });
              }
            }
          }
        }
      }
      if (!job.cancelled) {
        // Who you write to: anyone you've emailed in twice the window.
        const sent = await reader.search(w, `in:sent newer_than:${days * 2}d`, {
          maxPages: MAX_PAGES, isCancelled: () => job.cancelled,
          onPage: (p) => progress({ text: `${acct.label}: reading Sent, page ${p}` }),
        });
        for (const row of sent.rows) for (const p of row.people) if (p.email) youEmailed.add(senderKey(p.email));
      }
      accountStatus[acct.id] = { label: acct.label, me, status: job.cancelled ? 'cancelled' : 'ok', conversations: seen.size };
    } catch (err) {
      accountStatus[acct.id] = { label: acct.label, me, status: 'error', error: err instanceof reader.ReadError ? err.message : String(err.message || err) };
    } finally {
      if (!w.isDestroyed()) w.destroy();
    }
    progress({ done: i + 1 });
  }

  // Keep earlier verdicts and your decisions; refresh the numbers.
  const merged = {};
  for (const [key, x] of Object.entries(found)) {
    delete x.threads;
    x.youEmailed = youEmailed.has(key);
    const old = prev.senders[key] || {};
    merged[key] = {
      ...x,
      aiVerdict: old.aiVerdict || null, verdict: old.verdict || null, importantWhen: old.importantWhen || [],
      whatItIs: old.whatItIs || '', reason: old.reason || '', confidence: old.confidence || null,
      decidedBy: old.decidedBy || null, approved: !!old.approved,
    };
  }
  for (const [key, old] of Object.entries(prev.senders)) if (!merged[key] && old.decidedBy) merged[key] = old; // your rules stay
  const cancelled = job.cancelled;
  job = null;
  if (!cancelled) store.setSenders({ scannedAt: new Date().toISOString(), days, accounts: accountStatus, senders: merged });
  progress({});
  ctx.send('agent:update', uiState());
}

// ---------- Step 2: AI review ----------
async function review() {
  const settings = store.getSettings();
  const apiKey = store.apiKey();
  if (!apiKey) throw new Error('Add your Anthropic API key first.');
  const data = store.getSenders();
  const todo = Object.values(data.senders).filter((x) => !x.aiVerdict && !x.decidedBy).sort((a, b) => b.count - a.count);
  const batches = [];
  for (let i = 0; i < todo.length; i += ai.BATCH) batches.push(todo.slice(i, i + ai.BATCH));
  job = { kind: 'review', cancelled: false, text: `Claude is reviewing ${todo.length} senders…`, done: 0, total: todo.length };
  progress({});
  let failure = null;
  let unanswered = 0;
  const run = async () => {
    while (batches.length && !job.cancelled && !failure) {
      const batch = batches.shift();
      try {
        const { results, cost, skipped } = await ai.reviewBatch({ apiKey, model: settings.model, profile: settings.profile }, batch);
        settings.spentUSD = (settings.spentUSD || 0) + cost;
        unanswered += skipped;
        for (const [key, r] of results) {
          const x = data.senders[key];
          if (!x || x.decidedBy) continue;
          Object.assign(x, {
            aiVerdict: r.verdict, verdict: r.verdict, whatItIs: r.what_it_is, reason: r.reason,
            confidence: r.confidence, importantWhen: r.verdict === 'skip_unless' ? r.important_when.slice(0, 8) : [],
          });
        }
        store.saveSenders();
        store.saveSettings();
        progress({ done: job.done + batch.length, text: `Claude reviewed ${job.done + batch.length} of ${todo.length} senders · $${settings.spentUSD.toFixed(2)} spent so far` });
      } catch (err) {
        failure = err instanceof ai.AIError ? err.message : `Review stopped: ${err.message || err}`;
      }
    }
  };
  await Promise.all(Array.from({ length: REVIEW_PARALLEL }, run));
  job = null;
  progress({});
  ctx.send('agent:update', uiState());
  if (failure) return { error: failure };
  if (unanswered) return { warning: `Claude didn't answer for ${unanswered} sender${unanswered === 1 ? '' : 's'}. Run the review again to retry them.` };
  return {};
}

// ---------- IPC ----------
function init(c) {
  ctx = c;
  ipcMain.handle('agent:get', () => uiState());
  ipcMain.handle('agent:settings', (_e, { apiKey, forgetKey, model, profile, excluded }) => {
    const s = store.getSettings();
    if (model && ai.MODELS[model]) s.model = model;
    if (typeof profile === 'string') s.profile = profile.slice(0, 4000);
    if (Array.isArray(excluded)) s.excluded = excluded.map(String);
    if (forgetKey) s.apiKey = null;
    store.saveSettings();
    try { if (apiKey && apiKey.trim()) store.setApiKey(apiKey); } catch (err) { return { ...uiState(), warning: err.message }; }
    return uiState();
  });
  ipcMain.handle('agent:scan', async (_e, days) => {
    if (job) return { ...uiState(), warning: 'Already running.' };
    await scan([30, 90, 180].includes(days) ? days : 90);
    return uiState();
  });
  ipcMain.handle('agent:review', async () => {
    if (job) return { ...uiState(), warning: 'Already running.' };
    let out;
    try { out = await review(); } catch (err) { job = null; progress({}); out = { error: err.message }; }
    return { ...uiState(), warning: out.error || out.warning || null };
  });
  ipcMain.on('agent:cancel', () => { if (job) job.cancelled = true; });
  // You change a rule: that counts as approving it.
  ipcMain.handle('agent:rule', (_e, { key, verdict, importantWhen, approved }) => {
    const x = store.getSenders().senders[key];
    if (!x) return uiState();
    if (verdict && ['skip', 'skip_unless', 'triage'].includes(verdict)) {
      x.verdict = verdict;
      x.decidedBy = 'you';
      x.approved = true;
    }
    if (Array.isArray(importantWhen)) {
      x.importantWhen = importantWhen.map((p) => String(p).trim().toLowerCase()).filter(Boolean).slice(0, 12);
      x.decidedBy = 'you';
      x.approved = true;
    }
    if (typeof approved === 'boolean') x.approved = approved;
    store.saveSenders();
    return uiState();
  });
  ipcMain.handle('agent:approve-confident', () => {
    for (const x of Object.values(store.getSenders().senders)) if (x.verdict && x.confidence === 'high') x.approved = true;
    store.saveSenders();
    return uiState();
  });
}

// For the triage step: should this email be read by the AI?
const shouldTriage = (msg) => decide(msg, store.getSenders().senders);

module.exports = { init, shouldTriage };
