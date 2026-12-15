// Triage: what in your inboxes needs you, summarized, with the evidence.
//
// 1  Check (free): read the inbox list of every account, run each thread
//    through your people and approved rules (rules.js). Skipped threads never
//    go to Claude.
// 2  Summarize (paid): open each thread that's new or has changed since it
//    was last summarized, strip quoted replies and signatures (clean.js), and
//    send it to Claude in batches. A thread summarized before is sent as that
//    summary plus only its new messages. Claude must quote the email word for
//    word as evidence; quotes that aren't in the email are flagged.
// 3  Suggest (small): Claude looks at what was skipped and what came in and
//    proposes changes to your rules and people. You accept or dismiss them.
//
// Your corrections (moving a thread to another group) are sent with every
// later request, so the triage learns what you care about.

const store = require('./store');
const reader = require('./reader');
const ai = require('./ai');
const { cleanEmailText } = require('./clean');
const { senderKey, decide } = require('./rules');

const KEEP_DAYS = 30;
const MAX_PAGES = 4; // up to 200 threads per account
const MAX_PAGES_ALL = 10; // "all time": up to 500
const BATCH = 12;
const BATCH_CHARS = 45_000;
const THREAD_CHARS = 9_000;
const PARALLEL = 3;
const BUCKETS = ['needs_you', 'fyi', 'low', 'skipped'];
const BUCKET_LABEL = { needs_you: 'Needs you', fyi: 'FYI', low: 'Low priority', unread_later: "Couldn't read yet", skipped: 'Skipped by your filters' };
const DAYS = [0, 1, 3, 7, 14]; // 0 = all time
const PUBLIC = new Set(['gmail.com', 'googlemail.com', 'icloud.com', 'me.com', 'outlook.com', 'hotmail.com', 'yahoo.com', 'aol.com']);

const norm = (s) => String(s || '').toLowerCase().replace(/[“”"‘’'`]/g, '').replace(/\s+/g, ' ').trim();
const chunkBy = (items, max, size) => {
  const out = [];
  let cur = []; let n = 0;
  for (const it of items) {
    const s = size(it);
    if (cur.length && (cur.length >= max || n + s > BATCH_CHARS)) { out.push(cur); cur = []; n = 0; }
    cur.push(it); n += s;
  }
  if (cur.length) out.push(cur);
  return out;
};

// The bucket a thread is shown in: yours if you moved it, else the filter's or Claude's.
function bucketOf(t) {
  if (t.userBucket && t.userBucketSig === t.sig) return t.userBucket;
  if (t.rule?.action === 'skip') return 'skipped';
  if (t.result?.sig !== t.sig) return null; // not summarized yet
  // Couldn't open it: a guess from the preview line isn't enough for Needs you.
  if (t.result.readLater && t.result.bucket === 'needs_you' && t.result.confidence !== 'high') return 'unread_later';
  return t.result.bucket;
}

// Opening the full email failed and it was judged from its preview line; it's
// read again on the next run (up to READ_TRIES times).
const READ_TRIES = 3;
const rereadable = (t) => t.result?.sig === t.sig && t.result.readLater && (t.result.readTries || 0) < READ_TRIES;

// The person the thread is "from": the latest participant who isn't you.
function pickSender(row, me) {
  const others = (row.people || []).filter((p) => p.email && p.email !== me);
  return others[others.length - 1] || row.people?.[0] || { email: '', name: '' };
}

function current() {
  const data = store.getTriage();
  return Object.values(data.threads).filter((t) => t.seenAt === data.runId);
}

// Threads to summarize: new or changed ones the filters let through, and
// skipped ones you moved into a group yourself.
function pending() {
  const fullText = store.getTriage().fullText;
  return current().filter((t) => (t.result?.sig !== t.sig || (fullText && rereadable(t)))
    && (t.rule?.action === 'triage' || (t.userBucket && t.userBucketSig === t.sig)));
}

function redecide() {
  const sd = store.getSenders();
  for (const t of current()) t.rule = decide({ from: t.from, subject: t.subject, snippet: t.snippet }, sd.senders, sd.people || {});
}

// ---------- 1. Check ----------
async function check(h, { days, unreadOnly, fullText }) {
  const data = store.getTriage();
  const sd = store.getSenders();
  data.days = DAYS.includes(days) ? days : 7;
  data.unreadOnly = unreadOnly !== false;
  data.fullText = fullText !== false;
  const runId = Date.now();
  const accounts = h.accounts();
  const query = `in:inbox${data.days ? ` newer_than:${data.days}d` : ''}${data.unreadOnly ? ' is:unread' : ''}`;
  const status = {};
  for (const [i, acct] of accounts.entries()) {
    if (h.cancelled()) break;
    h.progress({ text: `Reading ${acct.label}'s inbox…`, done: i, total: accounts.length });
    const w = reader.openReader(h.partitionFor(acct.id));
    try {
      const { me, rows } = await reader.search(w, query, { maxPages: data.days ? MAX_PAGES : MAX_PAGES_ALL, isCancelled: h.cancelled });
      let n = 0;
      for (const row of rows) {
        if (!row.thread) continue;
        n++;
        const key = `${acct.id}:${row.thread}`;
        const from = pickSender(row, me);
        const t = (data.threads[key] ||= { key, account: acct.id, thread: row.thread });
        Object.assign(t, {
          accountLabel: acct.label, me, subject: row.subject, from: from.email, fromName: from.name,
          participants: (row.people || []).map((p) => p.email), when: row.when, snippet: row.snippet,
          unread: row.unread, sig: `${row.when}|${row.snippet}`, seenAt: runId, ruleKey: senderKey(from.email),
          // Gmail lists a thread's people oldest to newest; "me" last means you sent the latest message.
          lastFromMe: !!me && (row.people || []).at(-1)?.email === me,
          rule: decide({ from: from.email, subject: row.subject, snippet: row.snippet }, sd.senders, sd.people || {}),
        });
      }
      status[acct.id] = { label: acct.label, me, status: 'ok', count: n };
    } catch (err) {
      status[acct.id] = { label: acct.label, status: 'error', error: err.message || String(err) };
    } finally {
      if (!w.isDestroyed()) w.destroy();
    }
  }
  data.accounts = status;
  data.runId = runId;
  data.checkedAt = new Date().toISOString();
  const cutoff = Date.now() - KEEP_DAYS * 86400_000;
  for (const [k, t] of Object.entries(data.threads)) if (t.seenAt < cutoff) delete data.threads[k];
  store.saveTriage();
}

// ---------- 2. Summarize ----------
function profileWithCorrections(profile) {
  const c = store.getTriage().corrections.slice(-25);
  if (!c.length) return profile;
  return `${profile}\n\nCorrections they made to earlier triage (follow these patterns):\n${c.map((x) => `- "${x.subject}" from ${x.from}: they put it in ${BUCKET_LABEL[x.you]}, not ${BUCKET_LABEL[x.was] || 'unsorted'}`).join('\n')}`.slice(0, 12000);
}

// What Claude gets for one thread. Returns null if nothing new needs reading.
function buildItem(t, messages, people) {
  const prev = t.result;
  const all = messages || [];
  let toSend = all;
  let earlier = '';
  if (all.length && prev?.msgIds?.length && all.every((m) => m.id)) {
    const fresh = all.filter((m) => !prev.msgIds.includes(m.id));
    if (!fresh.length) return null; // only the list line changed
    if (fresh.length < all.length) { toSend = fresh; earlier = prev.summary; }
  } else if (!all.length && prev?.summary) {
    earlier = prev.summary;
  }
  const cleaned = toSend.map((m) => ({
    who: m.name && m.name !== m.from ? `${m.name} <${m.from}>` : m.from,
    when: m.when, text: cleanEmailText(m.text, { maxChars: 4000 }),
  })).filter((m) => m.text);
  const kept = [];
  let total = 0;
  for (let i = cleaned.length - 1; i >= 0; i--) { // newest first, until the budget runs out
    total += cleaned[i].text.length;
    if (kept.length && total > THREAD_CHARS) break;
    kept.unshift(cleaned[i]);
  }
  const p = people[t.from];
  const fromLine = `${t.fromName && t.fromName !== t.from ? `${t.fromName} <${t.from}>` : t.from}`
    + (p?.tier ? ` — ${p.tier === 'key' ? 'KEY PERSON' : `${p.tier} person`}${p.role ? `: ${p.role}` : ''}` : '')
    + (t.participants?.includes(t.me) ? ' (the person has written in this thread)' : '');
  return {
    key: t.key,
    account: `${t.accountLabel}${t.me ? ` (${t.me})` : ''}`,
    subject: t.subject,
    fromLine,
    flags: [t.unread ? 'unread' : 'opened (read) already', replyStatus(t), all.length ? `${all.length} message${all.length === 1 ? '' : 's'}` : ''].filter(Boolean).join(', '),
    ruleWhy: t.rule?.why || '',
    earlier,
    messages: kept,
    omitted: cleaned.length - kept.length,
    previewOnly: !kept.length,
    preview: t.snippet,
    text: [t.subject, t.snippet, ...kept.map((m) => m.text)].join('\n'),
    msgIds: all.map((m) => m.id).filter(Boolean),
  };
}

// Whether the person has answered, for Claude and for the label on each email.
function replyStatus(t) {
  if (t.me && t.from === t.me) return 'sent by the person';
  if (t.lastFromMe) return 'the person replied last';
  return t.participants?.includes(t.me) ? 'no reply from the person to the latest message' : 'the person has not replied';
}

// Highest value first: key people, then unread, then newest.
const priority = (t) => (t.rule?.key ? 2 : 0) + (t.unread ? 1 : 0);

async function summarize(h, { apiKey, model, profile, maxUSD = Infinity }) {
  const data = store.getTriage();
  const sd = store.getSenders();
  let todo = pending().sort((a, b) => priority(b) - priority(a) || (b.seenAt - a.seenAt));
  let capped = 0;
  if (Number.isFinite(maxUSD)) {
    const fits = todo.findIndex((_, i) => ai.estimateTriage(model, i + 1) > maxUSD);
    if (fits >= 0) { capped = todo.length - fits; todo = todo.slice(0, fits); }
  }
  const out = { summarized: 0, keys: [], unanswered: 0, readFailures: 0, unreadProblem: false, capped, cost: 0 };
  if (!todo.length) return out;

  // Read the threads, one hidden window per account.
  const items = [];
  const byAccount = new Map();
  for (const t of todo) byAccount.set(t.account, [...(byAccount.get(t.account) || []), t]);
  let done = 0;
  for (const [acctId, list] of byAccount) {
    if (h.cancelled()) break;
    const w = data.fullText ? reader.openReader(h.partitionFor(acctId)) : null;
    try {
      for (const t of list) {
        if (h.cancelled()) break;
        h.progress({ text: `Reading ${t.accountLabel}: ${t.subject || '(no subject)'}`, done: done++, total: todo.length * 2 });
        let messages = null;
        // If Gmail's "Mark as unread" ever fails, stop opening unread threads.
        if (w && !(t.unread && out.unreadProblem)) {
          try {
            const r = await reader.readThread(w, t.thread, { subject: t.subject, wasUnread: t.unread });
            if (t.unread && !r.restored) { out.unreadProblem = true; store.logProblem('mark unread after reading', "couldn't find Gmail's Mark as unread button", r.diagnostics); }
            messages = r.messages;
            if (messages?.length && t.me) t.lastFromMe = messages.at(-1).from === t.me;
          } catch (err) {
            if (/not signed in/.test(err.message)) break;
            out.readFailures++;
            store.logProblem('read thread', err.message, err.diagnostics);
          }
        }
        // Read again later: Gmail couldn't open it, or it was unread and we
        // couldn't have put it back to unread.
        t.readLater = !!w && !messages;
        // Still can't open it: keep the earlier guess instead of paying for the same one again.
        if (t.readLater && t.result?.sig === t.sig && t.result.readLater) { t.result.readTries = (t.result.readTries || 0) + 1; continue; }
        const item = buildItem(t, messages, sd.people || {});
        if (item) items.push(item);
        else t.result = { ...t.result, sig: t.sig };
      }
    } finally {
      if (w && !w.isDestroyed()) w.destroy();
    }
  }
  store.saveTriage();

  // Ask Claude, a few batches at a time.
  const opts = { apiKey, model, profile: profileWithCorrections(profile) };
  const batches = chunkBy(items, BATCH, (it) => it.text.length + 400);
  let failure = null;
  let answered = 0;
  const worker = async () => {
    // Stop starting new batches once this run's spending cap is reached.
    while (batches.length && !h.cancelled() && !failure && out.cost < maxUSD) {
      const batch = batches.shift();
      try {
        const { results, cost, skipped } = await ai.triageBatch(opts, batch);
        out.cost += cost;
        out.unanswered += skipped;
        h.spend(cost);
        for (const it of batch) {
          const r = results.get(it.key);
          const t = data.threads[it.key];
          if (!r || !t) continue;
          t.result = {
            sig: t.sig, bucket: r.bucket, summary: r.summary, action: r.action, why: r.why,
            evidence: r.evidence, evidenceOk: !r.evidence || norm(it.text).includes(norm(r.evidence)),
            urgency: r.urgency, confidence: r.confidence, previewOnly: it.previewOnly,
            readLater: !!t.readLater, readTries: t.readLater ? (t.result?.sig === t.sig ? (t.result.readTries || 0) : 0) + 1 : 0,
            msgIds: it.msgIds.length ? it.msgIds : (t.result?.msgIds || []), at: new Date().toISOString(),
          };
          out.summarized++;
          out.keys.push(it.key);
        }
        answered += batch.length;
        store.saveTriage();
        h.progress({ text: `Claude summarized ${answered} of ${items.length} · $${out.cost.toFixed(2)} this run`, done: items.length + answered, total: items.length * 2 });
      } catch (err) {
        failure = err instanceof ai.AIError ? err.message : `Triage stopped: ${err.message || err}`;
      }
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  if (failure) out.error = failure;
  out.capped += batches.reduce((n, b) => n + b.length, 0);
  return out;
}

// ---------- 3. Suggested changes ----------
const examplesOf = (list) => list.slice(0, 6).map((t) => `${t.subject || '(no subject)'} — ${t.result?.sig === t.sig ? t.result.summary : t.snippet}`);

function candidates() {
  const data = store.getTriage();
  const sd = store.getSenders();
  const people = sd.people || {};
  const now = current();
  const recent = Object.values(data.threads);
  const blocked = (target) => Object.values(data.proposals || {}).some((p) => p.target === target
    && (p.status === 'open' || (p.status === 'dismissed' && Date.now() - new Date(p.closedAt) < 14 * 86400_000)));
  const fixes = (list) => data.corrections.filter((c) => list.some((t) => t.key === c.key))
    .map((c) => `you moved "${c.subject}" to ${BUCKET_LABEL[c.you]}`);
  const out = [];
  const add = (c) => { if (!blocked(c.target) && out.length < 40) out.push({ ...c, id: `c${out.length + 1}` }); };
  const group = (list, keyFn) => {
    const m = new Map();
    for (const t of list) { const k = keyFn(t); if (k) m.set(k, [...(m.get(k) || []), t]); }
    return m;
  };
  // Addresses whose real email must never be skipped wholesale: only a
  // subject filter can quiet their automated mail.
  const own = new Set([...Object.values(data.accounts || {}), ...Object.values(sd.accounts || {})].map((a) => a.me).filter(Boolean));
  const ownDomains = new Set([...own].map((e) => e.split('@').pop()).filter((d) => !PUBLIC.has(d)));
  const protectedNote = (email) => {
    if (own.has(email)) return "PROTECTED: this is the person's own address. Only a subject filter (subject_has) may be proposed.";
    if (people[email]?.tier === 'key' || people[email]?.tier === 'normal') return `PROTECTED: on their people list as ${people[email].tier}. Only a subject filter (subject_has) may be proposed.`;
    if (ownDomains.has(String(email).split('@').pop())) return 'PROTECTED: a teammate (same domain as the person). Only a subject filter (subject_has) may be proposed.';
    return null;
  };

  // Rules and noise people that skipped something today.
  for (const [target, list] of group(now.filter((t) => t.rule?.action === 'skip'), (t) => (people[t.from]?.tier === 'noise' ? `person:${t.from}` : `sender:${t.ruleKey}`))) {
    const isPerson = target.startsWith('person:');
    const id = target.slice(target.indexOf(':') + 1);
    const rule = sd.senders[id] || sd.senders[`*@${id.split('@').pop()}`];
    add({
      kind: isPerson ? 'person' : 'sender', label: isPerson ? 'person you marked as noise' : 'sender rule that skipped email today', target: id,
      current: isPerson ? 'noise (skipped)' : /^subject filter/.test(list[0].rule.why) ? list[0].rule.why
        : rule?.verdict === 'skip_unless' ? `skip unless: ${(rule.importantWhen || []).join(', ')}` : 'skip',
      notes: [`skipped today: ${list.length}`, ...fixes(list)], examples: examplesOf(list),
    });
  }
  // Senders whose mail keeps landing in Low priority (over the last 30 days).
  for (const [key, list] of group(recent.filter((t) => bucketOf(t) === 'low'), (t) => t.ruleKey)) {
    if (list.length < 3) continue;
    const rule = sd.senders[key];
    if (rule?.approved && rule.verdict === 'skip') continue;
    const prot = protectedNote(list[0].from);
    add({
      kind: 'sender', label: 'sender whose email was triaged as low priority', target: key, protected: !!prot,
      current: rule?.approved ? (rule.verdict === 'skip_unless' ? `skip unless: ${(rule.importantWhen || []).join(', ')}` : 'always read') : 'no rule (always read)',
      notes: [...(prot ? [prot] : []), `low priority ${list.length} times in ${KEEP_DAYS} days`, ...fixes(list)], examples: examplesOf(list),
    });
  }
  // People who wrote today and aren't on the list, when the email mattered.
  for (const [email, list] of group(now.filter((t) => t.from && !people[t.from] && ['needs_you', 'fyi'].includes(bucketOf(t))), (t) => t.from)) {
    const rule = sd.senders[senderKey(email)];
    if (rule && rule.verdict !== 'triage') continue; // automated sender, handled by rules
    add({
      kind: 'person', label: 'person not on the list yet', target: email,
      current: 'not on the list', notes: [`name: ${list[0].fromName || '?'}`, `account: ${list[0].accountLabel}`, ...fixes(list)],
      examples: examplesOf(list),
    });
  }
  // People whose tier doesn't match what their email was about.
  for (const [email, list] of group(recent.filter((t) => people[t.from]?.tier), (t) => t.from)) {
    const p = people[email];
    const b = list.map(bucketOf);
    const n = (x) => b.filter((y) => y === x).length;
    const odd = (p.tier === 'key' && n('low') >= 3 && !n('needs_you'))
      || (p.tier === 'normal' && n('needs_you') >= 3)
      || fixes(list).length;
    if (!odd) continue;
    add({
      kind: 'person', label: 'person whose tier may be wrong', target: email,
      current: `${p.tier}${p.role ? ` (${p.role})` : ''}`,
      notes: [`last ${KEEP_DAYS} days: ${n('needs_you')} needs you, ${n('fyi')} FYI, ${n('low')} low`, ...fixes(list)], examples: examplesOf(list),
    });
  }
  return out;
}

async function suggest(h, { apiKey, model, profile }) {
  const data = store.getTriage();
  data.proposals ||= {};
  const cands = candidates();
  if (!cands.length) return { proposed: 0, cost: 0 };
  h.progress({ text: `Claude is checking your filters and people (${cands.length} to look at)…` });
  const { results, cost } = await ai.auditBatch({ apiKey, model, profile: profileWithCorrections(profile) }, cands);
  h.spend(cost);
  let proposed = 0;
  for (const c of cands) {
    const r = results.get(c.id);
    if (!r || r.change === 'keep') continue;
    const ok = c.kind === 'sender' ? ['triage', 'skip', 'skip_unless'].includes(r.change) : ['key', 'normal', 'noise'].includes(r.change);
    if (!ok) continue;
    const subjectHas = c.kind === 'sender' ? (r.subject_has || []).map((x) => String(x).trim().toLowerCase()).filter((x) => x.length >= 3).slice(0, 8) : [];
    // Never quiet a protected address wholesale.
    if (c.protected && r.change !== 'triage' && !subjectHas.length) continue;
    if (subjectHas.length) {
      const id = `subject:${c.target}:${subjectHas.join('|')}`;
      if (data.proposals[id]) continue; // already suggested (or dismissed)
      data.proposals[id] = {
        id, kind: 'subject', target: c.target, subjectHas, current: c.current, change: r.change,
        phrases: r.change === 'skip_unless' ? r.phrases.map((x) => String(x).trim().toLowerCase()).filter(Boolean).slice(0, 8) : [],
        role: '', reason: r.reason, confidence: r.confidence, examples: c.examples.slice(0, 4), label: c.label,
        status: 'open', createdAt: new Date().toISOString(),
      };
      proposed++;
      continue;
    }
    const id = `${c.kind}:${c.target}`;
    data.proposals[id] = {
      id, kind: c.kind, target: c.target, current: c.current, change: r.change,
      phrases: r.change === 'skip_unless' ? r.phrases.map((x) => String(x).trim().toLowerCase()).filter(Boolean).slice(0, 8) : [],
      role: c.kind === 'person' ? String(r.role || '').slice(0, 80) : '',
      reason: r.reason, confidence: r.confidence, examples: c.examples.slice(0, 4), label: c.label,
      status: 'open', createdAt: new Date().toISOString(),
    };
    proposed++;
  }
  store.saveTriage();
  return { proposed, cost };
}

function acceptProposal(id) {
  const data = store.getTriage();
  const p = data.proposals?.[id];
  if (!p || p.status !== 'open') return;
  const sd = store.getSenders();
  if (p.kind === 'subject') {
    const key = `subj:${p.target}:${p.subjectHas.join('|')}`;
    sd.senders[key] = {
      key, kind: 'subject', sender: p.target, subjectHas: p.subjectHas,
      names: [`Subject filter: ${p.subjectHas.map((x) => `"${x}"`).join(' or ')}`], accounts: [], sources: ['triage'],
      count: 0, unread: 0, samples: [], youEmailed: false, aiVerdict: null,
      whatItIs: `Only emails from ${p.target} whose subject contains ${p.subjectHas.map((x) => `"${x}"`).join(' or ')}`,
      reason: p.reason, confidence: p.confidence,
      verdict: p.change, importantWhen: p.change === 'skip_unless' ? p.phrases : [], decidedBy: 'you', approved: true,
    };
  } else if (p.kind === 'sender') {
    const x = (sd.senders[p.target] ||= {
      key: p.target, names: [], accounts: [], sources: ['triage'], count: 0, unread: 0, samples: [],
      youEmailed: false, aiVerdict: null, whatItIs: '', reason: p.reason, confidence: p.confidence,
    });
    Object.assign(x, { verdict: p.change, importantWhen: p.change === 'skip_unless' ? p.phrases : [], decidedBy: 'you', approved: true });
  } else {
    sd.people ||= {};
    const x = (sd.people[p.target] ||= {
      email: p.target, names: [], accounts: [], received: 0, sentTo: 0, samples: [],
      aiTier: null, reason: p.reason, confidence: p.confidence,
    });
    Object.assign(x, { tier: p.change, decidedBy: 'you', confirmed: true });
    if (p.role) x.role = p.role;
  }
  store.saveSenders();
  p.status = 'accepted';
  p.closedAt = new Date().toISOString();
  redecide();
  store.saveTriage();
}

function dismissProposal(id) {
  const p = store.getTriage().proposals?.[id];
  if (!p) return;
  p.status = 'dismissed';
  p.closedAt = new Date().toISOString();
  store.saveTriage();
}

// ---------- Your actions on a thread ----------
function move(key, bucket) {
  const data = store.getTriage();
  const t = data.threads[key];
  if (!t || !BUCKETS.includes(bucket) || bucket === 'skipped') return;
  const was = t.rule?.action === 'skip' ? 'skipped' : t.result?.bucket;
  t.userBucket = bucket;
  t.userBucketSig = t.sig;
  if (was !== bucket) {
    data.corrections = data.corrections.filter((c) => c.key !== key);
    data.corrections.push({ key, subject: (t.subject || '').slice(0, 120), from: t.from, was, you: bucket, at: new Date().toISOString() });
    data.corrections = data.corrections.slice(-50);
  }
  store.saveTriage();
}

// Done hides a thread here until a new message arrives. With "archive on
// Done" (the default) it's also marked read and archived in Gmail, and
// "Not done" moves it back to the inbox (and unread, if it was).
async function markDone(h, key, done) {
  const data = store.getTriage();
  const t = data.threads[key];
  if (!t) return {};
  const archive = data.archiveOnDone !== false;
  let warning = null;
  if (archive && done && !t.archived) {
    h.progress({ text: `Archiving "${t.subject || '(no subject)'}" in Gmail…` });
    const w = reader.openReader(h.partitionFor(t.account));
    try {
      await reader.archiveThread(w, t.thread, { subject: t.subject });
      t.archived = { wasUnread: !!t.unread, at: new Date().toISOString() };
      t.unread = false;
    } catch (err) {
      store.logProblem('archive', err.message, err.diagnostics);
      warning = `Marked done here, but it couldn't be archived in Gmail (${err.message}). Use "Copy troubleshooting info" in the Triage tab to send the details.`;
    } finally {
      if (!w.isDestroyed()) w.destroy();
    }
  } else if (!done && t.archived) {
    h.progress({ text: `Moving "${t.subject || '(no subject)'}" back to the inbox…` });
    const w = reader.openReader(h.partitionFor(t.account));
    try {
      await reader.unarchiveThread(w, t.thread, { subject: t.subject, markUnread: t.archived.wasUnread });
      t.unread = t.archived.wasUnread;
      t.archived = null;
    } catch (err) {
      store.logProblem('move to inbox', err.message, err.diagnostics);
      warning = `Back on the list here, but it couldn't be moved back to the inbox in Gmail (${err.message}). Use "Copy troubleshooting info" in the Triage tab to send the details.`;
    } finally {
      if (!w.isDestroyed()) w.destroy();
    }
  }
  t.done = done ? t.sig : null; // a new message brings it back
  store.saveTriage();
  return { warning };
}

function setArchiveOnDone(on) {
  store.getTriage().archiveOnDone = !!on;
  store.saveTriage();
}

// ---------- Ask Claude about one thread ----------
// Reads the whole thread plus related mail in the same account (later email
// from the same sender or domain, what you sent them, and threads with a
// similar subject), so questions like "has this been taken care of?" can be
// answered from evidence. Only list lines are read for the related mail.
const coreSubject = (s) => String(s || '').replace(/^\s*((re|fw|fwd)\s*:\s*)+/i, '').replace(/["()]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);

async function ask(h, key, question, { apiKey, model, profile }) {
  const data = store.getTriage();
  const t = data.threads[key];
  if (!t) throw new Error('That thread is no longer in the list. Check the inbox again.');
  const q = String(question || '').trim().slice(0, 1000);
  if (!q) throw new Error('Type a question first.');
  h.progress({ text: `Reading "${t.subject || '(no subject)'}"…`, done: 0, total: 3 });
  const w = reader.openReader(h.partitionFor(t.account));
  let thread = null;
  let warning = null;
  const related = [];
  try {
    try {
      const r = await reader.readThread(w, t.thread, { subject: t.subject, wasUnread: t.unread });
      thread = r.messages;
      if (t.unread && !r.restored) {
        store.logProblem('mark unread after reading', "couldn't find Gmail's Mark as unread button", r.diagnostics);
        warning = 'Claude answered, but this email may now be marked as read in Gmail (couldn\'t find the "Mark as unread" button). Use "Copy troubleshooting info" in the Triage tab to send the details.';
      }
    } catch (err) {
      store.logProblem('read thread (ask)', err.message, err.diagnostics);
    }
    h.progress({ text: 'Looking for related mail…', done: 1, total: 3 });
    const domain = String(t.from).split('@').pop();
    const searches = [
      t.from && `from:(${t.from}) newer_than:60d`,
      domain && !PUBLIC.has(domain) && `from:(@${domain}) newer_than:60d`,
      t.from && `in:sent to:(${t.from}) newer_than:60d`,
      coreSubject(t.subject) && `subject:(${coreSubject(t.subject)}) newer_than:60d`,
    ].filter(Boolean);
    const seen = new Set([t.thread]);
    for (const query of searches) {
      if (h.cancelled()) break;
      try {
        const { rows } = await reader.search(w, query, { maxPages: 1, isCancelled: h.cancelled });
        for (const row of rows.slice(0, 12)) {
          if (!row.thread || seen.has(row.thread)) continue;
          seen.add(row.thread);
          related.push({ from: row.people.map((p) => p.name || p.email).join(', '), subject: row.subject, snippet: row.snippet, when: row.when, sent: query.startsWith('in:sent') });
        }
      } catch { /* a search that fails just adds nothing */ }
    }
  } finally {
    if (!w.isDestroyed()) w.destroy();
  }
  h.progress({ text: 'Claude is answering…', done: 2, total: 3 });
  const msgs = (thread || []).map((m) => ({ who: m.name && m.name !== m.from ? `${m.name} <${m.from}>` : m.from, when: m.when, text: cleanEmailText(m.text, { maxChars: 5000 }) })).filter((m) => m.text);
  const { parsed, cost } = await ai.askAboutThread({ apiKey, model, profile }, {
    question: q, account: `${t.accountLabel}${t.me ? ` (${t.me})` : ''}`, subject: t.subject, from: `${t.fromName || ''} <${t.from}>`,
    when: t.when, messages: msgs, preview: t.snippet, summary: t.result?.summary || '', related: related.slice(0, 40),
  });
  h.spend(cost);
  if (!parsed) throw new Error("Claude didn't answer that one. Try rephrasing it.");
  const entry = {
    q, answer: parsed.answer, status: parsed.status, at: new Date().toISOString(), cost,
    sources: (parsed.sources || []).map((s) => {
      const m = /^r(\d+)$/.exec(s.ref);
      const r = m ? related[Number(m[1]) - 1] : null;
      return { label: r ? `${r.sent ? 'You sent' : r.from}: ${r.subject || '(no subject)'}${r.when ? ` (${r.when})` : ''}` : 'This thread', quote: s.quote };
    }).slice(0, 4),
    readFull: !!msgs.length, relatedCount: related.length,
  };
  t.asks = [...(t.asks || []), entry].slice(-3);
  store.saveTriage();
  return { entry, warning };
}

// ---------- What the UI sees ----------
function uiTriage(model) {
  const data = store.getTriage();
  const list = current().map((t) => ({
    key: t.key, account: t.account, accountLabel: t.accountLabel, thread: t.thread, subject: t.subject,
    from: t.from, fromName: t.fromName, when: t.when, snippet: t.snippet, unread: t.unread,
    bucket: bucketOf(t), movedByYou: !!(t.userBucket && t.userBucketSig === t.sig),
    keyPerson: !!t.rule?.key, ruleWhy: t.rule?.why || '', ruleKey: t.ruleKey, filtered: t.rule?.action === 'skip',
    asks: t.asks || [], fromYou: !!t.me && t.from === t.me, replied: !!t.lastFromMe, archived: !!t.archived,
    done: t.done === t.sig, result: t.result?.sig === t.sig ? t.result : null,
  }));
  const todo = pending();
  return {
    checkedAt: data.checkedAt, days: data.days, unreadOnly: data.unreadOnly, fullText: data.fullText, capUSD: data.capUSD || 2, archiveOnDone: data.archiveOnDone !== false,
    accounts: data.accounts, threads: list, pending: todo.length,
    estimateUSD: ai.estimateTriage(model, data.fullText ? todo.length : 0, data.fullText ? 0 : todo.length),
    proposals: Object.values(data.proposals || {}).filter((p) => p.status === 'open'),
    corrections: data.corrections.length,
  };
}

module.exports = { check, summarize, suggest, ask, acceptProposal, dismissProposal, move, markDone, setArchiveOnDone, uiTriage, pending, DAYS, BUCKET_LABEL };
