// The agent's files in the app's data folder (never in the repo):
//   agent.json        – settings: model, "about you" text, the API key
//                       (encrypted with safeStorage, like saved passwords)
//   agent-senders.json – the last mailbox scan, the filter rules and your key people
//   agent-triage.json  – triage results per thread (summaries are kept so a
//                        thread is only summarized again when it changes)

const { app, safeStorage } = require('electron');
const path = require('path');
const fs = require('fs');

const file = (name) => path.join(app.getPath('userData'), name);
const readJSON = (name, fallback) => {
  try { return JSON.parse(fs.readFileSync(file(name), 'utf8')); } catch { return fallback; }
};
const writeJSON = (name, data, mode) => {
  fs.mkdirSync(path.dirname(file(name)), { recursive: true });
  fs.writeFileSync(file(name), JSON.stringify(data, null, 1), mode ? { mode } : undefined);
};

const DEFAULT_SETTINGS = { model: 'claude-opus-5-5', profile: '', excluded: [], apiKey: null, spentUSD: 0 };
let settings = null;
const getSettings = () => (settings ||= { ...DEFAULT_SETTINGS, ...readJSON('agent.json', {}) });
const saveSettings = () => writeJSON('agent.json', settings, 0o600);

function setApiKey(key) {
  if (!safeStorage.isEncryptionAvailable()) throw new Error("Secure storage isn't available on this computer, so the API key can't be saved.");
  getSettings().apiKey = safeStorage.encryptString(key.trim()).toString('base64');
  saveSettings();
}
function apiKey() {
  const k = getSettings().apiKey;
  if (!k) return null;
  try { return safeStorage.decryptString(Buffer.from(k, 'base64')); } catch { return null; }
}

let senders = null; // { scannedAt, days, accounts: {id: {label, me, status}}, senders: {key: {...}} }
const getSenders = () => (senders ||= readJSON('agent-senders.json', { scannedAt: null, days: 0, accounts: {}, senders: {}, people: {} }));
const setSenders = (data) => { senders = data; writeJSON('agent-senders.json', senders, 0o600); };
const saveSenders = () => writeJSON('agent-senders.json', getSenders(), 0o600);

let triage = null; // { checkedAt, days, unreadOnly, accounts, threads: {key: {...}}, corrections: [] }
const getTriage = () => (triage ||= readJSON('agent-triage.json', { checkedAt: null, days: 7, unreadOnly: true, fullText: true, accounts: {}, threads: {}, corrections: [] }));
const saveTriage = () => writeJSON('agent-triage.json', getTriage(), 0o600);

// Troubleshooting log: what Gmail showed when a step failed (button names and
// page shape only, never email content). Last 40 entries.
function logProblem(step, message, diagnostics) {
  let log = readJSON('agent-debug.json', []);
  log.push({ at: new Date().toISOString(), step, message, diagnostics: diagnostics || null });
  log = log.slice(-40);
  writeJSON('agent-debug.json', log, 0o600);
}
const problems = () => readJSON('agent-debug.json', []);
const clearProblems = () => writeJSON('agent-debug.json', [], 0o600);

module.exports = { logProblem, problems, clearProblems, getSettings, saveSettings, setApiKey, apiKey, getSenders, setSenders, saveSenders, getTriage, saveTriage };
