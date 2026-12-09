// Turns an email body into the text worth sending to the AI: the new part
// only, without quoted replies, signatures, legal footers or unsubscribe
// links. Earlier messages in a thread are already summarized, so repeating
// them would only add cost.

const QUOTE_HEADERS = [
  /^On .{0,200}?wrote:\s*$/m, // Gmail / Apple Mail (can wrap onto two lines)
  /^On .{0,200}\n.{0,200}wrote:\s*$/m,
  /^-{2,}\s*Original Message\s*-{2,}/im, // Outlook
  /^-{2,}\s*Forwarded message\s*-{2,}/im,
  /^From:\s.+\n(?:Sent|Date):\s.+/m, // Outlook reply header
  /^_{10,}\s*$/m, // Outlook separator line
];
const SIGNATURE = [/^--\s*$/m, /^Sent from my (?:iPhone|iPad|Android|mobile)/im, /^Get Outlook for /im];
const FOOTER_LINE = /unsubscribe|view (?:this email )?in (?:your )?browser|manage (?:your )?(?:email )?preferences|update your preferences|you(?:'| a)re receiving this/i;
const DISCLAIMER = /(confidential|privileged|intended (?:only )?for the (?:named )?(?:recipient|addressee)|if you have received this (?:email|message) in error)/i;

function cutAtFirst(text, patterns) {
  let cut = text.length;
  for (const re of patterns) {
    const m = re.exec(text);
    if (m && m.index < cut) cut = m.index;
  }
  return text.slice(0, cut);
}

function cleanEmailText(raw, { maxChars = 6000 } = {}) {
  let t = String(raw || '').replace(/\r\n?/g, '\n').replace(/ /g, ' ');
  t = cutAtFirst(t, QUOTE_HEADERS);
  t = t.split('\n').filter((l) => !/^\s*>/.test(l)).join('\n');
  t = cutAtFirst(t, SIGNATURE);
  const paras = t.split(/\n\s*\n/);
  const keepUntil = Math.ceil(paras.length * 0.5); // only footers near the end count as footers
  t = paras.filter((p, i) => i < keepUntil || !DISCLAIMER.test(p)).join('\n\n');
  t = t.split('\n').filter((l) => !FOOTER_LINE.test(l)).join('\n');
  t = t.replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (t.length > maxChars) t = `${t.slice(0, maxChars)}\n[… rest of this email trimmed]`;
  return t;
}

module.exports = { cleanEmailText };
