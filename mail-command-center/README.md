# Mail Command Center

One window for all your Gmail accounts. Pick an account in the sidebar to open it; the app remembers which one you had open.

Each account runs in its own isolated, persistent browser session, so every account stays signed in at the same time.

## Features

- **Calendars.** The **Mail | Calendar** switch at the top of the sidebar flips between your inboxes and one combined calendar. The app remembers which view you were in.
  - **Calendar view** shows the next 14 days from every connected calendar in one agenda, color-coded. The sidebar lists each calendar with a checkbox: click a calendar to hide or show its events. Hidden calendars are remembered.
  - Click an event to open that day in the account's Google Calendar, in its own window, already signed in.
  - **Connect a Gmail account's calendar:** click the account in Calendar view (unconnected ones say "Not connected"), or use **⋯**, and paste the calendar's **Secret address in iCal format**. In Google Calendar that's under ⚙ Settings → (your calendar) → Integrate calendar. Add one address per line for several calendars. The addresses are stored encrypted, because anyone with one can read that calendar. Some work accounts have secret addresses turned off by their administrator.
  - **Other calendars** don't need an email account: your personal iCloud calendar, or a colleague's calendar they've given you a link to. In Calendar view, click **+ Add calendar** and paste the calendar's public link. In iCloud, turn on **Public Calendar** for that calendar and copy its `webcal://` link; the dialog has steps for iPhone, Mac and iCloud.com. Any calendar with an iCal (.ics or webcal://) link works, Outlook.com included. For a colleague's Google calendar, they send you its **Secret address in iCal format** (or its **Public address** if the calendar is public). A calendar that's only shared with your Google account can't be added; the link has to come from its owner. Use **⋯** next to it to rename it, change its color or remove it.
  - The calendar refreshes every 15 minutes, or when you click ↻.
- **Unread counts** for each account, a total in the sidebar and window title, and a taskbar badge. Counts stay current while you're reading an email.
- **Links open in your default browser**, as a new tab in your open browser window if it's running. Gmail's redirect wrapper is removed, so the browser goes straight to the real page. Turn this off under **View → Open Links in Default Browser** to open links in a Mail Command Center window instead. Compose and message pop-outs and Google sign-in always stay in the app.
- **Automatic sign-in (optional).** Save an account's Gmail address and password with **⋯** on that account, and when Google asks you to sign in, the app fills them in and clicks Next for you, even for accounts you're not looking at. 2-step verification (a phone prompt or code) still needs you. If Google rejects a password, the app won't keep retrying: it submits each step at most once every 10 minutes, then just fills the field and waits for you. Turn it off under **View → Sign In Automatically with Saved Passwords** to only fill the fields. Passwords are encrypted with your Windows login (DPAPI) or your Mac's Keychain, stored only on that computer in the app's data folder (never in this repository), and only ever entered into Google's own sign-in page.
- **Encrypted cookies.** Sign-in sessions are encrypted on disk, the same way Chrome does it.
- **Hardened build.** The app refuses to run if its files have been modified, and the debugging back doors are off.
- **Updates.** The app checks for new versions at startup and every 4 hours.
  - **Windows:** updates download in the background and the app shows "Update ready, restart to update." If you ignore the banner, the update installs the next time you quit.
  - **macOS:** the app shows "Version X available" with a **Download** button that opens the release page. Install the new version the same way as the first one. (The Mac build isn't signed with an Apple certificate, and macOS only lets signed apps update themselves.)

Accounts and settings are stored in `%APPDATA%\Mail Command Center` on Windows and `~/Library/Application Support/Mail Command Center` on macOS, and are kept when the app updates.

## Email agent (experimental, `mcc-email-agent` branch)

The **Agent** tab is an AI triage for all accounts. Its **Setup** tab teaches it who matters to you and which senders can be skipped:

1. **Connect Claude**: paste an Anthropic API key (stored encrypted with safeStorage, like passwords) and a short "about you".
2. **Scan**: a hidden window per account reads Gmail's Promotions, Social, Updates, Forums, no-reply and unsubscribe searches plus Sent, for the last 30/90/180 days. Only sender, subject, preview line and read/unread are read; nothing is opened or changed, and nothing goes to the AI.
3. **Your people**: the scan also reads Sent and everyday mail to find who you correspond with (anyone you wrote to, or who wrote at least twice). Claude suggests Key / Normal / Noise and a role for each; you confirm or change them, or add people the scan missed. Key and normal people are always read; confirmed noise is skipped. The list, your accounts and your "About you" go to Claude with every judgment (`profileText()` in `agent/index.js`).
4. **Review with Claude**: people first, then bulk senders go 25 per request with cached instructions; Claude answers *skip*, *skip unless* (with the phrases that make an email important) or *always triage*, with a confidence.
5. **Approve**: only approved rules filter anything. Changing a person's tier or role, or a rule's verdict or phrases, only marks the row as changed; nothing is saved or moved until you tick that row's checkbox (or click Undo). Security, failed-payment, dispute, overdue, legal and new-account/verification emails are always triaged regardless of rules (`agent/rules.js`).

Its **Triage** tab uses that setup on your inboxes (`agent/triage.js`):

1. **Check inbox** (free): reads the list of unread (or all) inbox threads from the last 1–14 days in every ticked account and applies your people and approved rules. Skipped threads never go to Claude.
2. **Summarize**: opens each thread that is new or has changed (with *Read full emails* on; unread threads are marked unread again with Gmail's own button, from the open email or, if Gmail doesn't show it there, from Gmail's list; if neither works the rest are judged from their preview line). A thread that couldn't be opened is never put in **Needs you** on a guess from its preview line: it goes to **Couldn't read yet** and is read again on the next run (up to 3 tries, without paying again for the same guess). Quoted replies, signatures and footers are stripped, and a thread summarized before is sent as its old summary plus only the new messages. Claude sorts each into **Needs you**, **FYI** or **Low priority** with a 2-sentence summary, the next step, an urgency and an exact quote as evidence. A quote that isn't word for word in the email is flagged.
3. **Suggested changes** (top of the Setup tab; a red count on the Setup tab means some are waiting): after each run Claude looks at what was skipped, senders that keep landing in Low priority, people who aren't on your list yet and people whose tier doesn't fit their email, and proposes changes. Accept or dismiss each; nothing changes until you accept. Dismissed suggestions aren't repeated for 14 days. For your own address, teammates and people on your list it never suggests skipping the sender; it suggests a **subject filter** instead (e.g. skip mail from you whose subject contains "no site changes"), so the rest of their mail is still read.
4. **Your corrections**: moving a thread to another group is remembered and sent with every later request (the last 25), so the triage and the suggestions learn what you care about. **Done** hides a thread until a new message arrives and, unless you untick the option, marks it read and archives it in Gmail (with Gmail's own Archive button, or, when Gmail doesn't show it in the open email, by ticking the email in Gmail's list and archiving it there, then checking that it took); **Not done** moves it back to the inbox and, if it was unread, marks it unread again. **Open** shows it in that account's Gmail.
5. **Ask Claude** on any thread: quick questions ("Taken care of?", "What do they want?", "Draft a reply") or your own. Claude reads the whole thread plus related mail in that account (later email from the sender or company, what you sent them, similar subjects; list lines only) and answers with quoted evidence and a status.
6. **Spending cap**: each Summarize run has a dollar limit; the most important threads (key people, unread, newest) go first and the rest wait for the next run. "All time" covers every unread inbox thread (up to 500 per account).
7. **Keep watching**: while the app is open, checks every 5–60 minutes (default 15; free), summarizes only new or changed threads within a daily spending limit (default $2), refreshes suggested changes at most once a day, and shows a notification when something new lands in Needs you. It replaces the earlier once-a-day run.

Files: `agent/reader.js` (Gmail reading; every Gmail-layout assumption is in `LIST_PROBE`, `THREAD_PROBE` and `MARK_UNREAD`), `agent/ai.js` (Claude prompts and calls), `agent/rules.js` (filter decisions), `agent/clean.js` (strips quoted replies, signatures and footers), `agent/triage.js` (triage and suggestions), `agent/store.js` (`agent.json`, `agent-senders.json`, `agent-triage.json` in the app data folder). Tests: `npm run test:agent`.

## Keeping the browser engine current (automatic)

The app runs Gmail in Electron's built-in Chromium, so Electron has to stay on a supported version. That's automated:

1. **Dependabot** (`.github/dependabot.yml`) checks every Monday for a new Electron version and opens a pull request.
2. **Tests** (`.github/workflows/mail-command-center-ci.yml`) run on it: the feature test in `test/regress.js` against mock Google pages, plus Windows and macOS builds that are started once to make sure they don't crash.
3. **Then** (`.github/workflows/mail-command-center-updates.yml`):
   - **Security/patch updates** (same major version, e.g. 45.6 → 45.7) are merged and released automatically as the next patch version (e.g. 1.4.0 → 1.4.1). Every PC updates itself.
   - **Major updates** (e.g. 45 → 46, about every 8 weeks) wait for you. GitHub emails you about the pull request; when the tests have passed, a comment says so. Click **Merge pull request** and it's released automatically (e.g. 1.4.x → 1.5.0).
   - **If tests fail**, nothing is merged or released, and a comment on the pull request says why.

Run the feature test yourself with `npm test` (on Linux, inside `xvfb-run`).

## Releasing an update

1. Commit your change to `main`. You don't need to edit the version number.
2. On GitHub, open **Actions → Mail Command Center release → Run workflow**, leave the branch on `main`, enter the new version (for example `1.2.1`), and click **Run workflow**.

   Alternatively, push a tag: `git tag mcc-v1.2.1 && git push origin mcc-v1.2.1`.
   To test a build without releasing it, tick **Dry run**. The installers are then attached to the workflow run under **Artifacts**.
3. The workflow builds the Windows installer and the two Mac disk images in parallel, creates the `mcc-v1.2.1` tag, and publishes them together as this repo's latest GitHub Release. If either platform fails to build, nothing is published. Installed apps pick it up within 4 hours, or on their next launch.

Versions look like `MAJOR.MINOR.PATCH`, and each release needs a higher version than the last.

Notes:
- **This repo must stay public.** Installed apps download updates from its Releases page without a login. The workflow refuses to publish if the repo is private.
- **Only Mail Command Center releases should be marked "Latest".** The app checks the repo's latest release. If you add other tools here later, publish their releases with "Set as the latest release" unticked (`gh release create --latest=false`).
- The installers contain no secrets. Passwords and accounts live only on each PC.

## Install

Latest release: **https://github.com/JWellsPRT/Business-Operations/releases/latest** (look under **Assets**).

### Windows 10/11

Download `Mail-Command-Center-Setup-<version>.exe` and run it. It installs for your Windows user only, so you don't need admin rights.

The app isn't code-signed, so Windows SmartScreen may say "Windows protected your PC" the first time. Click **More info**, then **Run anyway**. Auto-updates don't show this warning.

### macOS 13 (Ventura) or later

1. Download the disk image for your Mac:
   - **Apple Silicon** (M1, M2, M3, M4…): `Mail-Command-Center-<version>-mac-arm64.dmg`
   - **Intel**: `Mail-Command-Center-<version>-mac-x64.dmg`

   Not sure? Apple menu → **About This Mac**: "Chip: Apple M…" means Apple Silicon; "Processor: Intel" means Intel.
2. Open the disk image and drag **Mail Command Center** into **Applications**.
3. Open it from Applications. macOS will block it the first time ("Apple could not verify…"), because the app isn't signed with an Apple certificate. Click **Done**, then go to **System Settings → Privacy & Security**, scroll down, and click **Open Anyway** next to Mail Command Center. Confirm with your password. You only need to do this once per version.
4. The first time it saves sign-ins, macOS may ask to let Mail Command Center use its "Safe Storage" key in your Keychain. Click **Always Allow**. You may be asked again after installing a new version.

If macOS ever says the app "is damaged and can't be opened", run this once in Terminal, then open it again:

    xattr -cr "/Applications/Mail Command Center.app"

## Development

    cd mail-command-center
    npm install
    npm start          # run from source (no auto-update)
    npm run dist       # local Windows build into dist/ (needs Wine on Linux/macOS)
