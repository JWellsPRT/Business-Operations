// Saved Gmail credentials.
//
// Passwords are encrypted with Electron's safeStorage. On Windows that is DPAPI,
// tied to your Windows login (the same protection Chrome uses for saved
// passwords). Only ciphertext is written to disk, and the decrypted password
// never goes to the app's UI. It is entered only into Google's own sign-in
// page (https://accounts.google.com), and only into this account's own page.

const { app, safeStorage } = require('electron');
const path = require('path');
const fs = require('fs');

const SIGNIN_ORIGIN = 'https://accounts.google.com';
const file = () => path.join(app.getPath('userData'), 'secrets.json');

let store = null; // id -> { email, password: base64 ciphertext | null }

function load() {
  if (store) return store;
  try { store = JSON.parse(fs.readFileSync(file(), 'utf8')); } catch { store = {}; }
  return store;
}
function persist() {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(file(), JSON.stringify(store, null, 2), { mode: 0o600 });
}

const available = () => safeStorage.isEncryptionAvailable();

// Safe for the UI: never includes the password.
function summary(id) {
  const c = load()[id];
  return c ? { email: c.email || '', hasPassword: !!c.password } : { email: '', hasPassword: false };
}

function set(id, { email, password, forgetPassword }) {
  const s = load();
  const cur = s[id] || { email: '', password: null };
  if (typeof email === 'string') cur.email = email.trim();
  if (forgetPassword) cur.password = null;
  if (password) {
    if (!available()) throw new Error('Secure storage is not available on this computer, so the password was not saved.');
    cur.password = safeStorage.encryptString(password).toString('base64');
  }
  if (!cur.email && !cur.password) delete s[id]; else s[id] = cur;
  persist();
}

function remove(id) {
  const s = load();
  if (s[id]) { delete s[id]; persist(); }
}

function reveal(id) {
  const c = load()[id];
  if (!c) return null;
  let password = null;
  if (c.password && available()) {
    try { password = safeStorage.decryptString(Buffer.from(c.password, 'base64')); } catch { password = null; }
  }
  return { email: c.email, password };
}

// These run in the sign-in page in an isolated world: they share the page's
// DOM but none of its JavaScript, so Google's scripts can't see this code.
// They work whether or not the account is on screen or has keyboard focus.
const FIELD_JS = `
  const vis = (el) => { const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden'
      && el.getAttribute('aria-hidden') !== 'true'; };
  const pick = (sel) => [...document.querySelectorAll(sel)]
    .find((el) => vis(el) && !el.disabled && !el.readOnly && !el.value);
  const field = (kind) => kind === 'password'
    ? pick('input[type=password]:not([name=hiddenPassword])')
    : pick('input[type=email], input#identifierId');`;

// Which empty field is showing: 'password', 'email' or null.
const PROBE = `(() => {${FIELD_JS}
  return field('password') ? 'password' : field('email') ? 'email' : null;
})()`;

// Put a value in that field the way password managers do: set it, then tell
// the page it changed. Returns true if the field now holds the value.
const fillJS = (kind, value) => `(() => {${FIELD_JS}
  const el = field(${JSON.stringify(kind)});
  if (!el) return false;
  el.focus();
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(value)});
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return el.value === ${JSON.stringify(value)};
})()`;

// Click Google's Next button (or submit the form). Returns what it used.
const SUBMIT_JS = `(() => {
  const shown = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const next = document.querySelector('#identifierNext button, #passwordNext button, #identifierNext, #passwordNext');
  if (next && shown(next)) { next.click(); return 'next'; }
  const byText = [...document.querySelectorAll('button, [role=button]')].find((b) => shown(b) && /^\\s*next\\s*$/i.test(b.textContent));
  if (byText) { byText.click(); return 'next'; }
  const form = document.activeElement && document.activeElement.form;
  if (form) { form.requestSubmit ? form.requestSubmit() : form.submit(); return 'form'; }
  return null;
})()`;

const ISOLATED_WORLD = 1001;
const inPage = (wc, code) => wc.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD, [{ code }], true);

const onSignInPage = (wc) => {
  try { return new URL(wc.getURL()).origin === SIGNIN_ORIGIN; } catch { return false; }
};

// Sign in to Google for this account with its saved email and password.
// Each step (email, then password) is filled once per page. When automatic
// sign-in is on, it then presses Enter, which is the same as clicking Next.
//
// Wrong passwords must never loop (repeated failures can lock an account), so
// each step is submitted at most once per RESUBMIT_AFTER_MS for this page's
// lifetime. After that the field is only filled and you press Next yourself.
// 2-step verification is always left to you.
const RESUBMIT_AFTER_MS = 10 * 60 * 1000;

function attachAutofill(wc, id, { autoSubmit = () => false } = {}) {
  let timer = null;
  let busy = false;
  const filled = new Set();      // steps filled since the last full page load
  const submittedAt = new Map(); // step -> time it was last submitted automatically

  const stop = () => { if (timer) clearInterval(timer); timer = null; };
  const tick = async () => {
    if (wc.isDestroyed() || !onSignInPage(wc)) return stop();
    if (busy) return;
    busy = true;
    try {
      const cred = reveal(id);
      if (!cred || (!cred.email && !cred.password)) return;
      const kind = await inPage(wc, PROBE).catch(() => null);
      if (!kind) return;
      const step = kind + new URL(wc.getURL()).pathname;
      const value = kind === 'email' ? cred.email : cred.password;
      if (!value || filled.has(step) || !onSignInPage(wc)) return;
      filled.add(step);
      const ok = await inPage(wc, fillJS(kind, value)).catch(() => false);
      if (!ok) { filled.delete(step); return; } // try again on the next tick
      const last = submittedAt.get(step);
      if (autoSubmit() && (!last || Date.now() - last > RESUBMIT_AFTER_MS)) {
        submittedAt.set(step, Date.now());
        await new Promise((r) => setTimeout(r, 400)); // let the page react to the new value
        if (onSignInPage(wc)) await inPage(wc, SUBMIT_JS).catch(() => null);
      }
    } finally {
      busy = false;
    }
  };
  const check = () => {
    if (onSignInPage(wc)) { if (!timer) timer = setInterval(tick, 700); tick(); } else stop();
  };

  wc.on('did-navigate', () => { filled.clear(); check(); });
  wc.on('did-navigate-in-page', check);
  wc.on('did-finish-load', check);
  wc.on('destroyed', stop);
}

module.exports = { available, summary, set, remove, attachAutofill };
