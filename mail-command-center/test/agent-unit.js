// Unit checks for the agent's pure logic (no Electron, no network):
//   node test/agent-unit.js
const assert = require('assert');
const { senderKey, decide } = require('../agent/rules');
const { cleanEmailText } = require('../agent/clean');

let n = 0;
const t = (name, fn) => { fn(); n++; console.log(`PASS  ${name}`); };

t('sender keys: plain, +tags, per-email bounce addresses', () => {
  assert.equal(senderKey('No-Reply@Shopify.com'), 'no-reply@shopify.com');
  assert.equal(senderKey('jake+orders@gmail.com'), 'jake@gmail.com');
  assert.equal(senderKey('bounce-8f3a9c21d4e7b1@mail.shop.com'), '*@mail.shop.com');
  assert.equal(senderKey('1234567890@notify.bank.com'), '*@notify.bank.com');
  assert.equal(senderKey('msprvs1=abc=bounces@x.com'), '*@x.com');
});

const rules = {
  'news@brand.com': { verdict: 'skip', approved: true },
  'no-reply@shopify.com': { verdict: 'skip_unless', approved: true, importantWhen: ['payout', 'chargeback'] },
  'promo@unapproved.com': { verdict: 'skip', approved: false },
  'billing@vendor.com': { verdict: 'triage', approved: true },
  '*@mail.shop.com': { verdict: 'skip', approved: true },
};
t('approved skip rule filters', () => assert.equal(decide({ from: 'news@brand.com', subject: '50% off' }, rules).action, 'skip'));
t('unknown sender is triaged', () => assert.equal(decide({ from: 'someone@else.com', subject: 'hi' }, rules).action, 'triage'));
t('unapproved rule does nothing', () => assert.equal(decide({ from: 'promo@unapproved.com', subject: 'sale' }, rules).action, 'triage'));
t('skip unless: routine skipped', () => assert.equal(decide({ from: 'no-reply@shopify.com', subject: 'Order #1001 confirmed' }, rules).action, 'skip'));
t('skip unless: important phrase triaged', () => {
  const d = decide({ from: 'no-reply@shopify.com', subject: 'Your payout is delayed' }, rules);
  assert.equal(d.action, 'triage'); assert.match(d.why, /payout/);
});
t('critical words beat a skip rule', () => assert.equal(decide({ from: 'news@brand.com', subject: 'Security alert: new sign-in' }, rules).action, 'triage'));
t('domain rule for bounce addresses', () => assert.equal(decide({ from: 'bounce-77aa88bb99cc00dd@mail.shop.com', subject: 'Deals' }, rules).action, 'skip'));
t('always-triage sender', () => assert.equal(decide({ from: 'billing@vendor.com', subject: 'Newsletter' }, rules).action, 'triage'));

t('clean: Gmail quote removed', () => {
  const out = cleanEmailText('Sounds good, ship Friday.\n\nOn Tue, Dec 9, 2026 at 3:14 PM Jake <j@x.com> wrote:\n> Can we ship Friday?\n> Thanks');
  assert.equal(out, 'Sounds good, ship Friday.');
});
t('clean: wrapped Gmail quote header', () => {
  const out = cleanEmailText('Yes.\n\nOn Tue, Dec 9, 2026 at 3:14 PM Jake Wells <jake@example.com>\nwrote:\n> old');
  assert.equal(out, 'Yes.');
});
t('clean: Outlook reply header', () => {
  const out = cleanEmailText('Invoice attached.\n\nFrom: Bob <b@y.com>\nSent: Monday, December 8, 2026 9:00 AM\nTo: Jake\nSubject: RE: invoice\n\nold text');
  assert.equal(out, 'Invoice attached.');
});
t('clean: signature, footer, disclaimer', () => {
  const out = cleanEmailText('Payment received, thanks.\n\nBest,\nAmy\n\nThis email is confidential and intended only for the named recipient.\n\nUnsubscribe | Manage preferences');
  assert.ok(out.startsWith('Payment received, thanks.'), out);
  assert.ok(!/confidential|Unsubscribe/i.test(out), out);
});
t('clean: "--" signature delimiter', () => assert.equal(cleanEmailText('See you then\n-- \nAmy Lee\nCEO'), 'See you then'));
t('clean: long text is trimmed with a visible marker', () => {
  const out = cleanEmailText('x'.repeat(7000), { maxChars: 100 });
  assert.ok(out.endsWith('[… rest of this email trimmed]'));
});
t('subject filter: skips only matching subjects from that sender', () => {
  const rules = { 'subj:jake@x.com:no site changes': { kind: 'subject', sender: 'jake@x.com', subjectHas: ['no site changes'], verdict: 'skip', approved: true } };
  assert.equal(decide({ from: 'jake@x.com', subject: 'SSB: no site changes in 24 hours' }, rules).action, 'skip');
  assert.equal(decide({ from: 'jake@x.com', subject: 'Quote for Andy' }, rules).action, 'triage');
  assert.equal(decide({ from: 'jake@x.com', subject: 'Hello' }, rules).why, 'no rule for this sender');
  assert.equal(decide({ from: 'jake@x.com', subject: 'No site changes; payment failed' }, rules).action, 'triage');
});
console.log(`\n${n} passed`);
