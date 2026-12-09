// Filter rules: which senders the triage can skip without reading.
//
// Rules come from the AI sender audit, and only take effect once you approve
// them. Anything without an approved rule goes to triage, so a mistake here
// costs a few cents, never a missed email.

// Addresses like bounce-8f3a9c21d4e7@mail.shop.com or
// 1234567890@notify.bank.com differ for every email. Group them by domain.
function senderKey(email) {
  const e = String(email || '').trim().toLowerCase();
  const at = e.lastIndexOf('@');
  if (at < 1) return e;
  let local = e.slice(0, at);
  const domain = e.slice(at + 1);
  local = local.replace(/\+.*$/, ''); // name+tag@ → name@
  if (/[0-9a-f]{12,}|\d{7,}|=/.test(local)) return `*@${domain}`;
  return `${local}@${domain}`;
}

const domainOf = (email) => String(email || '').toLowerCase().split('@').pop();

// Whatever a rule says, these still go to triage: the cost of skipping one is
// too high. Matched against the subject and preview text.
const ALWAYS_TRIAGE = [
  'security alert', 'unusual sign-in', 'new sign-in', 'suspicious', 'password',
  'verification code', 'account suspended', 'account has been suspended', 'account locked',
  'payment failed', 'payment declined', 'card declined', 'failed payment', 'payout failed',
  'past due', 'overdue', 'final notice', 'chargeback', 'dispute', 'legal notice',
  'action required', 'urgent',
  // Something new being set up: never hidden behind an old rule.
  'welcome to', 'new store', 'new account', 'verify your', 'confirm your email', 'activate your', 'set up your',
];

function findPhrase(text, phrases) {
  const t = text.toLowerCase();
  return phrases.find((p) => p && t.includes(String(p).toLowerCase())) || null;
}

// Subject filters narrow a rule to some of a sender's email, e.g. automated
// reports sent from your own address: { kind: 'subject', sender, subjectHas: [...] }.
function subjectRule(msg, rules) {
  const keys = [senderKey(msg.from), `*@${domainOf(msg.from)}`];
  const subject = String(msg.subject || '').toLowerCase();
  return Object.values(rules).find((r) => r.kind === 'subject' && r.approved && keys.includes(r.sender)
    && (r.subjectHas || []).some((p) => p && subject.includes(p))) || null;
}

// decide({ from, subject, snippet }, rules, people) → { action: 'skip'|'triage', why, key? }
// An approved subject filter comes first (it's the narrowest rule). Then people
// you've tiered: key and normal people are always read; a person you've
// confirmed as noise is skipped like a skip rule. Then whole-sender rules.
function decide(msg, rules, people = {}) {
  const text = `${msg.subject || ''} ${msg.snippet || ''}`;
  const sub = subjectRule(msg, rules);
  if (sub) {
    const critical = findPhrase(text, ALWAYS_TRIAGE);
    if (critical) return { action: 'triage', why: `mentions "${critical}"` };
    if (sub.verdict === 'triage') return { action: 'triage', why: 'subject filter: always read' };
    const hit = sub.verdict === 'skip_unless' && findPhrase(text, sub.importantWhen || []);
    if (hit) return { action: 'triage', why: `mentions "${hit}"` };
    return { action: 'skip', why: `subject filter (${sub.subjectHas.map((p) => `"${p}"`).join(' or ')})` };
  }
  const person = people[String(msg.from || '').trim().toLowerCase()];
  if (person?.tier === 'key') return { action: 'triage', why: 'key person', key: true };
  if (person?.tier === 'normal') return { action: 'triage', why: 'someone you work with' };
  if (person?.tier === 'noise' && person.confirmed) {
    const critical = findPhrase(text, ALWAYS_TRIAGE);
    return critical ? { action: 'triage', why: `mentions "${critical}"` } : { action: 'skip', why: 'you marked this person as noise' };
  }
  const key = senderKey(msg.from);
  const rule = [rules[key], rules[`*@${domainOf(msg.from)}`]].find((r) => r && r.kind !== 'subject');
  if (!rule) return { action: 'triage', why: 'no rule for this sender' };
  if (!rule.approved) return { action: 'triage', why: 'rule not approved yet' };
  if (rule.verdict === 'triage') return { action: 'triage', why: 'sender is always triaged' };
  const critical = findPhrase(text, ALWAYS_TRIAGE);
  if (critical) return { action: 'triage', why: `mentions "${critical}"` };
  if (rule.verdict === 'skip_unless') {
    const hit = findPhrase(text, rule.importantWhen || []);
    if (hit) return { action: 'triage', why: `mentions "${hit}"` };
  }
  return { action: 'skip', why: rule.verdict === 'skip' ? 'filtered sender' : 'routine email from this sender' };
}

module.exports = { senderKey, decide, ALWAYS_TRIAGE };
