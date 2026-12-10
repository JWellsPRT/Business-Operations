// The email agent: sender audit and key people (this file) and triage
// (triage.js), plus "keep watching" (check, summarize and notify every N minutes).
//
// Step 1  Scan: read the last N days of each account's Gmail (free, nothing
//         leaves the computer): bulk and automated mail for the sender audit,
//         and your Sent and everyday mail for the people you work with.
// Step 2  Review: Claude suggests a tier and role for each person (key /
//         normal / noise), then skip / skip unless / always triage for each
//         bulk sender (paid, only what it hasn't reviewed before).
// Step 3  You confirm or change people and rules. Only approved rules and
//         confirmed "noise" people ever filter anything (see rules.js).

const { ipcMain, Notification } = require('electron');
const store = require('./store');
const triage = require('./triage');
const reader = require('./reader');
const ai = require('./ai');
const { senderKey, decide } = require('./rules');

const AUTOMATED = '(noreply OR no-reply OR donotreply OR do-not-reply OR notifications OR notification OR alerts OR newsletter OR news OR marketing OR mailer)';
const CANDIDATE_SEARCHES = [
  { q: 'category:promotions', tag: 'Promotions' },
  { q: 'category:social', tag: 'Social' },
  { q: 'category:updates', tag: 'Updates' },
  { q: 'category:forums', tag: 'Forums' },
  { q: `from:${AUTOMATED}`, tag: 'automated address' },
  { q: 'unsubscribe', tag: 'has unsubscribe link' },
];
// Everyday mail from people: everything that isn't in the bulk searches.
const PEOPLE_SEARCH = `-category:promotions -category:social -category:updates -category:forums -from:${AUTOMATED} -unsubscribe`;
const MAX_PAGES = 6; // per search: up to 300 conversations
const REVIEW_PARALLEL = 3;
const PEOPLE_BATCH = 30;
const PUBLIC_DOMAINS = new Set(['gmail.com', 'googlemail.com', 'icloud.com', 'me.com', 'outlook.com', 'hotmail.com', 'yahoo.com', 'aol.com']);

let ctx = null; // { getAccounts, partitionFor, send }
let job = null; // { kind: 'scan'|'review', cancelled, text, done, total }

const progress = (patch) => {
  if (job) Object.assign(job, patch);
  ctx.send('agent:progress', job ? { kind: job.kind, text: job.text, done: job.done, total: job.total } : null);
};

const domainOf = (email) => String(email || '').toLowerCase().split('@').pop();
const ownDomains = (data) => new Set(Object.values(data.accounts || {})
  .map((a) => domainOf(a.me)).filter((d) => d && !PUBLIC_DOMAINS.has(d)));

// ---------- what the UI sees (never the API key) ----------
function uiState() {
  const s = store.getSettings();
  const data = store.getSenders();
  const key = store.apiKey();
  const senders = Object.values(data.senders).sort((a, b) => b.count - a.count);
  const people = Object.values(data.people || {}).sort((a, b) => (b.sentTo * 3 + b.received) - (a.sentTo * 3 + a.received));
  const unreviewed = senders.filter((x) => !x.aiVerdict && !x.decidedBy).length;
  const peopleUnreviewed = people.filter((p) => !p.aiTier && !p.decidedBy).length;
  return {
    settings: {
      model: s.model, profile: s.profile, excluded: s.excluded,
      hasKey: !!key, keyHint: key ? `…${key.slice(-4)}` : '', spentUSD: s.spentUSD || 0,
    },
    models: Object.fromEntries(Object.entries(ai.MODELS).map(([id, m]) => [id, m.label])),
    scan: { scannedAt: data.scannedAt, days: data.days, accounts: data.accounts },
    senders,
    people,
    unreviewed,
    peopleUnreviewed,
    estimateUSD: ai.estimate(s.model, unreviewed + peopleUnreviewed),
    triage: triage.uiTriage(s.model),
    problems: store.problems().length,
    watch: { ...WATCH, ...(s.watch || {}) },
    job: job ? { kind: job.kind, text: job.text, done: job.done, total: job.total } : null,
  };
}

// What Claude is told about you: your own words, your accounts, and your
// people, so every judgment (and later the triage) uses them.
function profileText() {
  const s = store.getSettings();
  const data = store.getSenders();
  const lines = [s.profile.trim() || '(No description given.)'];
  const accts = Object.values(data.accounts || {}).filter((a) => a.me);
  if (accts.length) lines.push('', 'Their Gmail accounts:', ...accts.map((a) => `- ${a.me} ("${a.label}")`));
  const people = Object.values(data.people || {}).filter((p) => p.tier);
  const list = (tier, max) => people.filter((p) => p.tier === tier)
    .sort((a, b) => (b.decidedBy === 'you') - (a.decidedBy === 'you') || b.sentTo - a.sentTo)
    .slice(0, max)
    .map((p) => `- ${p.email}${p.role ? ` — ${p.role}` : ''}${p.decidedBy === 'you' ? '' : ' (suggested)'}`);
  const key = list('key', 60);
  const noise = list('noise', 40);
  if (key.length) lines.push('', 'Key people (never miss their email):', ...key);
  if (noise.length) lines.push('', 'People they consider noise:', ...noise);
  return lines.join('\n').slice(0, 8000);
}

// ---------- Step 1: scan ----------
async function scan(days) {
  const accounts = ctx.getAccounts().filter((a) => !store.getSettings().excluded.includes(a.id));
  const prev = store.getSenders();
  const found = {}; // sender key → stats (bulk/automated mail)
  const people = {}; // exact address → stats (everyday mail and Sent)
  const youEmailed = new Set();
  const accountStatus = {};
  job = { kind: 'scan', cancelled: false, text: 'Starting…', done: 0, total: accounts.length };
  progress({});

  const personFor = (p, acct) => {
    const x = (people[p.email] ||= { email: p.email, names: [], accounts: [], received: 0, sentTo: 0, samples: [], threads: new Set() });
    if (p.name && !x.names.includes(p.name) && x.names.length < 4) x.names.push(p.name);
    if (!x.accounts.includes(acct.label)) x.accounts.push(acct.label);
    return x;
  };
  const sample = (x, row) => {
    if (x.samples.length < 6 && row.subject && !x.samples.some((m) => m.subject === row.subject)) {
      x.samples.push({ subject: row.subject, snippet: row.snippet, when: row.when });
    }
  };

  for (const [i, acct] of accounts.entries()) {
    if (job.cancelled) break;
    const w = reader.openReader(ctx.partitionFor(acct.id));
    const seen = new Set();
    let me = '';
    const read = (q, tag) => reader.search(w, q, {
      maxPages: MAX_PAGES, isCancelled: () => job.cancelled,
      onPage: (p) => progress({ text: `${acct.label}: reading ${tag}, page ${p}` }),
    });
    try {
      for (const s of CANDIDATE_SEARCHES) {
        if (job.cancelled) break;
        const res = await read(`${s.q} newer_than:${days}d -in:sent -in:drafts -in:chats`, s.tag);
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
              sample(x, row);
            }
          }
        }
      }
      if (!job.cancelled) {
        const res = await read(`${PEOPLE_SEARCH} newer_than:${days}d -in:sent -in:drafts -in:chats`, 'everyday mail');
        me = res.me || me;
        for (const row of res.rows) {
          const rowId = `${acct.id}:${row.thread || `${row.subject}|${row.when}`}`;
          seen.add(rowId);
          for (const p of row.people) {
            if (!p.email || p.email === me) continue;
            const x = personFor(p, acct);
            if (!x.threads.has(`in:${rowId}`)) { x.threads.add(`in:${rowId}`); x.received++; sample(x, row); }
          }
        }
      }
      if (!job.cancelled) {
        // Who you write to, in twice the window.
        const sent = await read(`in:sent newer_than:${days * 2}d`, 'Sent');
        me = sent.me || me;
        for (const row of sent.rows) {
          const rowId = `${acct.id}:${row.thread || `${row.subject}|${row.when}`}`;
          for (const p of row.people) {
            if (!p.email || p.email === me) continue;
            youEmailed.add(senderKey(p.email));
            const x = personFor(p, acct);
            if (!x.threads.has(`out:${rowId}`)) { x.threads.add(`out:${rowId}`); x.sentTo++; sample(x, row); }
          }
        }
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

  const domains = ownDomains({ accounts: accountStatus });
  const mergedPeople = {};
  for (const [email, x] of Object.entries(people)) {
    delete x.threads;
    if (!x.sentTo && x.received < 2) continue; // one-off emails you never answered
    const old = (prev.people || {})[email] || {};
    mergedPeople[email] = {
      ...x, team: domains.has(domainOf(email)),
      tier: old.tier || null, role: old.role || '', aiTier: old.aiTier || null, reason: old.reason || '',
      confidence: old.confidence || null, decidedBy: old.decidedBy || null, confirmed: !!old.confirmed,
    };
  }
  for (const [email, old] of Object.entries(prev.people || {})) if (!mergedPeople[email] && old.decidedBy) mergedPeople[email] = old; // people you added or set stay

  const cancelled = job.cancelled;
  job = null;
  if (!cancelled) store.setSenders({ scannedAt: new Date().toISOString(), days, accounts: accountStatus, senders: merged, people: mergedPeople });
  progress({});
  ctx.send('agent:update', uiState());
}

// ---------- Step 2: AI review ----------
async function runBatches(batches, fn) {
  let failure = null;
  const worker = async () => {
    while (batches.length && !job.cancelled && !failure) {
      const batch = batches.shift();
      try { await fn(batch); } catch (err) {
        failure = err instanceof ai.AIError ? err.message : `Review stopped: ${err.message || err}`;
      }
    }
  };
  await Promise.all(Array.from({ length: REVIEW_PARALLEL }, worker));
  return failure;
}
const chunk = (list, n) => { const out = []; for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n)); return out; };

async function review() {
  const settings = store.getSettings();
  const apiKey = store.apiKey();
  if (!apiKey) throw new Error('Add your Anthropic API key first.');
  const data = store.getSenders();
  data.people ||= {};
  const peopleTodo = Object.values(data.people).filter((p) => !p.aiTier && !p.decidedBy).sort((a, b) => b.sentTo - a.sentTo);
  const sendersTodo = Object.values(data.senders).filter((x) => !x.aiVerdict && !x.decidedBy).sort((a, b) => b.count - a.count);
  const total = peopleTodo.length + sendersTodo.length;
  job = { kind: 'review', cancelled: false, text: `Claude is reviewing ${total}…`, done: 0, total };
  progress({});
  let unanswered = 0;
  const step = (n, cost, what) => {
    settings.spentUSD = (settings.spentUSD || 0) + cost;
    store.saveSenders();
    store.saveSettings();
    progress({ done: job.done + n, text: `Claude reviewed ${job.done + n} of ${total} (${what}) · $${settings.spentUSD.toFixed(2)} spent so far` });
  };

  // People first, so the sender audit already knows who matters.
  let failure = await runBatches(chunk(peopleTodo, PEOPLE_BATCH), async (batch) => {
    const { results, cost, skipped } = await ai.reviewPeople({ apiKey, model: settings.model, profile: profileText() }, batch);
    unanswered += skipped;
    for (const [email, r] of results) {
      const p = data.people[email];
      if (!p || p.decidedBy) continue;
      Object.assign(p, { aiTier: r.tier, tier: r.tier, role: p.role || r.role, reason: r.reason, confidence: r.confidence });
    }
    step(batch.length, cost, 'people');
  });
  if (!failure) {
    const profile = profileText();
    failure = await runBatches(chunk(sendersTodo, ai.BATCH), async (batch) => {
      const { results, cost, skipped } = await ai.reviewBatch({ apiKey, model: settings.model, profile }, batch);
      unanswered += skipped;
      for (const [key, r] of results) {
        const x = data.senders[key];
        if (!x || x.decidedBy) continue;
        Object.assign(x, {
          aiVerdict: r.verdict, verdict: r.verdict, whatItIs: r.what_it_is, reason: r.reason,
          confidence: r.confidence, importantWhen: r.verdict === 'skip_unless' ? r.important_when.slice(0, 8) : [],
        });
      }
      step(batch.length, cost, 'senders');
    });
  }
  job = null;
  progress({});
  ctx.send('agent:update', uiState());
  if (failure) return { error: failure };
  if (unanswered) return { warning: `Claude didn't answer for ${unanswered}. Run the review again to retry them.` };
  return {};
}

// ---------- Triage ----------
const WATCH = { enabled: false, minutes: 15, dailyUSD: 2, day: null, spentToday: 0, lastRun: null, lastResult: null, lastSuggest: null };
const WATCH_MINUTES = [5, 10, 15, 30, 60];
const hooks = () => ({
  accounts: () => ctx.getAccounts().filter((a) => !store.getSettings().excluded.includes(a.id)),
  partitionFor: ctx.partitionFor,
  progress: (p) => progress(p),
  cancelled: () => !!job?.cancelled,
  spend: (cost) => { const s = store.getSettings(); s.spentUSD = (s.spentUSD || 0) + cost; store.saveSettings(); },
});

async function withJob(kind, fn) {
  if (job) return { warning: 'Already running.' };
  job = { kind, cancelled: false, text: 'Starting…', done: 0, total: 1 };
  progress({});
  try { return (await fn()) || {}; } catch (err) {
    return { error: err instanceof ai.AIError ? err.message : `Stopped: ${err.message || err}` };
  } finally {
    job = null;
    progress({});
    ctx.send('agent:update', uiState());
  }
}

// Summarize what's pending, then look for changes to suggest.
async function summarizeAndSuggest(maxUSD, { suggest = true } = {}) {
  const s = store.getSettings();
  const apiKey = store.apiKey();
  if (!apiKey) return { error: 'Add your Anthropic API key in Setup first.' };
  const opts = { apiKey, model: s.model, profile: profileText() };
  const h = hooks();
  const out = await triage.summarize(h, { ...opts, maxUSD });
  if (suggest && !out.error && !h.cancelled()) {
    try { Object.assign(out, { proposed: (await triage.suggest(h, opts)).proposed }); } catch (err) {
      out.error = err instanceof ai.AIError ? err.message : `Suggestions failed: ${err.message || err}`;
    }
  }
  const notes = [];
  if (out.unreadProblem) notes.push("Couldn't find Gmail's \"Mark as unread\" button, so the remaining unread threads were judged from their preview line only. One thread may have been left marked as read.");
  if (out.readFailures) notes.push(`${out.readFailures} thread${out.readFailures === 1 ? '' : 's'} couldn't be opened and were judged from the preview line.`);
  if (out.unanswered) notes.push(`Claude didn't answer for ${out.unanswered}; run again to retry.`);
  if (out.capped) notes.push(`Stopped at the $${maxUSD.toFixed(2)} limit: ${out.capped} thread${out.capped === 1 ? '' : 's'} not summarized yet (the most important went first). Run again to continue.`);
  return { ...out, warning: [out.error, ...notes].filter(Boolean).join(' ') || null };
}

// ---------- Keep watching ----------
// While the app is open: every N minutes check the inboxes (free), summarize
// what's new or changed within a daily spending limit, and notify when
// something lands in Needs you. Suggested changes are refreshed at most once
// a day. Nothing runs while another agent job is going.
async function watchTick() {
  const s = store.getSettings();
  const w = { ...WATCH, ...(s.watch || {}) };
  if (!w.enabled || job || !store.apiKey()) return;
  if (w.lastRun && Date.now() - new Date(w.lastRun).getTime() < w.minutes * 60_000 - 30_000) return;
  const today = new Date().toDateString();
  if (w.day !== today) Object.assign(w, { day: today, spentToday: 0, capNotified: false });
  w.lastRun = new Date().toISOString();
  s.watch = w;
  store.saveSettings();
  const t = store.getTriage();
  const checked = await withJob('check', () => triage.check(hooks(), { days: t.days ?? 7, unreadOnly: t.unreadOnly !== false, fullText: t.fullText !== false }));
  if (checked.error || checked.warning) return finishWatch(w, `Check didn't run: ${checked.error || checked.warning}`);
  const waiting = triage.pending().length;
  const left = w.dailyUSD - w.spentToday;
  if (!waiting) return finishWatch(w, 'nothing new');
  if (left < 0.01) {
    if (!w.capNotified) {
      w.capNotified = true;
      notify('Daily limit reached', `Keep watching spent its $${w.dailyUSD.toFixed(2)} for today. New mail is still checked; summarize it yourself or wait until tomorrow.`);
    }
    return finishWatch(w, `${waiting} new, not summarized: today's $${w.dailyUSD.toFixed(2)} limit is reached`);
  }
  const before = s.spentUSD || 0;
  const suggestNow = !w.lastSuggest || Date.now() - new Date(w.lastSuggest).getTime() > 20 * 3600_000;
  const res = await withJob('summarize', () => summarizeAndSuggest(left, { suggest: suggestNow }));
  w.spentToday += Math.max(0, (store.getSettings().spentUSD || 0) - before);
  if (suggestNow && !res.error) w.lastSuggest = new Date().toISOString();
  // Notify about threads this run put in Needs you.
  const ui = triage.uiTriage(s.model);
  const fresh = ui.threads.filter((x) => (res.keys || []).includes(x.key) && x.bucket === 'needs_you' && !x.done && !x.movedByYou);
  if (fresh.length === 1) {
    const x = fresh[0];
    notify(`Needs you: ${x.fromName || x.from}`, `${x.subject || '(no subject)'}${x.result?.action ? ` → ${x.result.action}` : ''}`);
  } else if (fresh.length > 1) {
    notify(`${fresh.length} new emails need you`, fresh.slice(0, 3).map((x) => `${x.fromName || x.from}: ${x.subject || '(no subject)'}`).join('\n'));
  }
  return finishWatch(w, res.error ? `stopped: ${res.error}`
    : `${res.summarized || 0} summarized, ${fresh.length} need${fresh.length === 1 ? 's' : ''} you${res.capped ? `, ${res.capped} waiting (daily limit)` : ''}`);
}

function finishWatch(w, result) {
  const s = store.getSettings();
  s.watch = { ...w, lastResult: result };
  store.saveSettings();
  ctx.send('agent:update', uiState());
}

function notify(title, body) {
  if (!Notification.isSupported()) return;
  const n = new Notification({ title, body });
  n.on('click', () => { ctx.showWindow?.(); ctx.send('agent:show-triage'); });
  n.show();
}

// ---------- IPC ----------
const TIERS = ['key', 'normal', 'noise'];
const cleanEmail = (e) => String(e || '').trim().toLowerCase();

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
  ipcMain.handle('agent:triage-check', async (_e, { days, unreadOnly, fullText } = {}) => {
    const out = await withJob('check', () => triage.check(hooks(), { days: Number(days), unreadOnly: !!unreadOnly, fullText: !!fullText }));
    return { ...uiState(), warning: out.error || out.warning || null };
  });
  ipcMain.handle('agent:triage-run', async (_e, { maxUSD } = {}) => {
    const cap = Number(maxUSD);
    const t = store.getTriage();
    if (Number.isFinite(cap) && cap > 0 && cap <= 100) { t.capUSD = cap; store.saveTriage(); }
    const out = await withJob('summarize', () => summarizeAndSuggest(Number.isFinite(cap) && cap > 0 ? cap : Infinity));
    return { ...uiState(), warning: out.error || out.warning || null };
  });
  ipcMain.handle('agent:ask', async (_e, { key, question }) => {
    const s = store.getSettings();
    const apiKey = store.apiKey();
    if (!apiKey) return { ...uiState(), warning: 'Add your Anthropic API key in Setup first.' };
    const out = await withJob('ask', async () => {
      const { warning } = await triage.ask(hooks(), String(key), String(question || ''), { apiKey, model: s.model, profile: profileText() });
      return { warning };
    });
    return { ...uiState(), warning: out.error || out.warning || null };
  });
  ipcMain.handle('agent:triage-move', (_e, { key, bucket }) => { triage.move(String(key), String(bucket)); return uiState(); });
  ipcMain.handle('agent:triage-done', async (_e, { key, done }) => {
    const out = await withJob('done', () => triage.markDone(hooks(), String(key), !!done));
    return { ...uiState(), warning: out.error || out.warning || null };
  });
  // Troubleshooting info for the developer: versions, settings that matter, and
  // what Gmail showed when steps failed. No email content, no API key.
  ipcMain.handle('agent:troubleshooting', () => JSON.stringify({
    app: require('electron').app.getVersion(), electron: process.versions.electron, platform: process.platform,
    readFullEmails: store.getTriage().fullText !== false, archiveOnDone: store.getTriage().archiveOnDone !== false,
    problems: store.problems(),
  }, null, 1));
  ipcMain.handle('agent:clear-troubleshooting', () => { store.clearProblems(); return uiState(); });
  ipcMain.handle('agent:archive-on-done', (_e, on) => { triage.setArchiveOnDone(!!on); return uiState(); });
  ipcMain.handle('agent:proposal', (_e, { id, accept }) => {
    if (accept) triage.acceptProposal(String(id)); else triage.dismissProposal(String(id));
    return uiState();
  });
  ipcMain.on('agent:open-thread', (_e, { account, thread }) => ctx.openThread?.(String(account), String(thread)));
  ipcMain.handle('agent:watch', (_e, { enabled, minutes, dailyUSD }) => {
    const s = store.getSettings();
    const w = { ...WATCH, ...(s.watch || {}) };
    const turnedOn = enabled === true && !w.enabled;
    if (typeof enabled === 'boolean') w.enabled = enabled;
    if (WATCH_MINUTES.includes(minutes)) w.minutes = minutes;
    if (Number.isFinite(dailyUSD) && dailyUSD > 0 && dailyUSD <= 50) w.dailyUSD = dailyUSD;
    if (turnedOn) w.lastRun = null; // first check right away
    s.watch = w;
    store.saveSettings();
    if (turnedOn) setTimeout(watchTick, 2000);
    return uiState();
  });
  setTimeout(watchTick, 60_000);
  setInterval(watchTick, 60_000);
  // The UI holds your edits as a draft and sends them only when you tick the
  // row's checkbox, together with approved:true, so nothing moves while you edit.
  ipcMain.handle('agent:rule', (_e, { key, verdict, importantWhen, approved }) => {
    const x = store.getSenders().senders[key];
    if (!x) return uiState();
    if (verdict && ['skip', 'skip_unless', 'triage'].includes(verdict)) {
      x.verdict = verdict;
      x.decidedBy = 'you';
    }
    if (Array.isArray(importantWhen)) {
      x.importantWhen = importantWhen.map((p) => String(p).trim().toLowerCase()).filter(Boolean).slice(0, 12);
      x.decidedBy = 'you';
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
  // Tier and role edits arrive together with confirmed:true when you tick the box.
  ipcMain.handle('agent:person', (_e, { email, tier, role, confirmed, add }) => {
    const data = store.getSenders();
    data.people ||= {};
    const addr = cleanEmail(email);
    if (add) {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr)) return { ...uiState(), warning: 'That doesn\'t look like an email address.' };
      data.people[addr] ||= {
        email: addr, names: [], accounts: [], received: 0, sentTo: 0, samples: [],
        team: ownDomains(data).has(domainOf(addr)), aiTier: null, reason: '', confidence: null,
      };
    }
    const p = data.people[addr];
    if (!p) return uiState();
    if (TIERS.includes(tier)) { p.tier = tier; p.decidedBy = 'you'; }
    if (typeof role === 'string') { p.role = role.trim().slice(0, 80); p.decidedBy = 'you'; }
    if (add && TIERS.includes(tier)) p.confirmed = true; // adding someone is itself a deliberate choice
    if (typeof confirmed === 'boolean') p.confirmed = confirmed;
    store.saveSenders();
    return uiState();
  });
  ipcMain.handle('agent:confirm-people', () => {
    for (const p of Object.values(store.getSenders().people || {})) if (p.tier && p.confidence === 'high') p.confirmed = true;
    store.saveSenders();
    return uiState();
  });
}

// For the triage step: should this email be read by the AI, and is it from a key person?
const shouldTriage = (msg) => { const d = store.getSenders(); return decide(msg, d.senders, d.people || {}); };

module.exports = { init, shouldTriage, profileText };
