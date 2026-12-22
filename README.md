# Anki Gate

Anki Gate makes distracting browsing wait until you have done your Anki reviews. Rules can be limited to one site or shared globally across all browsing, and can trigger after:

- **Time** — active browsing time on visible, focused tabs.
- **Mouse / touch clicks** — primary mouse clicks and touch taps only. Keyboard presses are not counted.
- **Page loads** — each full page document load, plus in-site route changes on single-page apps like YouTube (URL changes without a full reload).

When a rule triggers, the page is covered and any playing videos or audio are paused; new playback is blocked until you complete the required number of Anki reviews. Anki Gate reads your review count through [AnkiConnect](https://ankiweb.net/shared/info/2055492159) on your computer.

## Install

### From a packed build

1. Open the repository's **Actions** tab and select the latest successful **Build packed extensions** run.
2. Download the artifact for your browser:
   - **Chrome / Chromium** — download **anki-gate-chrome** and unzip it to get `anki-gate-chrome.crx`. Open `chrome://extensions`, turn on **Developer mode**, and drag `anki-gate-chrome.crx` onto the page. If your Chrome build blocks non-Web Store CRX files, use the unpacked build from source below.
   - **Firefox** — download **anki-gate-firefox** and unzip it. Open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on…**, and select the `manifest.json` file at the root of the extracted folder. Temporary add-ons are removed when Firefox restarts; for a permanent install, submit or sign the extension through AMO or your normal Firefox add-on flow.
3. Optional: download **anki-gate-companion**, then install `anki-gate-companion.ankiaddon` through **Anki → Tools → Add-ons → Install from file…** and restart Anki. This companion add-on is needed for **Open Anki** to focus and raise the existing Anki main window without changing your current Anki screen, and it shows your required review progress inside Anki while a site is blocked. It also tells the browser as soon as you answer a review, so the page unlocks immediately when the required reviews are completed instead of waiting for the next poll. Without it, **Open Anki** shows a message asking you to install the companion add-on instead of navigating Anki, and review progress is not shown inside Anki.
4. Continue with [Anki setup](#anki-setup).

### Build and load from source

Build the extension first:

```bash
npm test
npm run build
```

#### Chrome / Chromium

1. Open `chrome://extensions`.
2. Turn on **Developer mode**.
3. Click **Load unpacked** and select `dist/chrome`.

#### Firefox

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on…**.
3. Select `dist/firefox/manifest.json`.

For a permanent Firefox install, package or sign `dist/firefox` through the normal Firefox add-on flow.

#### Optional companion Anki add-on

The companion add-on is optional. It lets **Open Anki** focus the main Anki window without changing your current screen, and it displays review progress (for example `2 / 5 reviews done`) inside Anki while a site is blocked, and notifies the extension immediately after each answered review so blocked pages check again without waiting for the next poll. Package the files in `anki-addon/` and install the result through **Anki → Tools → Add-ons → Install from file…**:

```bash
(cd anki-addon && zip ../anki-gate-companion.ankiaddon __init__.py manifest.json LICENSE)
```

## Packed builds

Pushing to `main` runs the `Build packed extensions` GitHub Actions workflow, which tests and builds both targets and uploads separate `anki-gate-chrome`, `anki-gate-firefox`, and optional `anki-gate-companion` artifacts.

The Chrome artifact contains `anki-gate-chrome.crx`, packed and signed with the RSA private key stored in the `CHROME_CRX_PRIVATE_KEY` repository secret. Add the key with either its PEM text or base64-encoded PEM content:

```bash
gh secret set CHROME_CRX_PRIVATE_KEY < chrome-extension-key.pem
```

If you do not already have a key, generate one with `openssl genrsa -out chrome-extension-key.pem 2048`. Keep it safe and backed up: it determines the packed extension's ID.

The Firefox artifact contains the extension files at its root, ready to unpack/load. You can also trigger the workflow manually from the Actions tab.

Built manifests get their version from git during `npm run build`:

- On a version tag such as `v1.2.3`, `version` is `1.2.3` and Chrome's `version_name` is `v1.2.3`.
- On commits after a version tag, the numeric version appends the number of commits since that tag, and Chrome's `version_name` is the short commit SHA.
- Before any version tag exists, the numeric version is `0.0.0.<commit count>` and Chrome's `version_name` is the short commit SHA.

Firefox does not support `version_name`, so its manifest uses the numeric version only. Version tags must use 1–4 dot-separated numeric components, optionally prefixed with `v` (for example `v1.2.3`).

## Anki setup

1. In Anki, install the **AnkiConnect** add-on (add-on code `2055492159`).
2. Restart Anki and leave it running while you browse.
3. Open the Anki Gate popup by clicking the toolbar icon.
4. Expand **Settings** and confirm the URL is `http://127.0.0.1:8765/` (or your local AnkiConnect address). Add an API key only if your AnkiConnect configuration requires one. **Sync Anki before and after checking reviews** is on by default; it syncs your collection with AnkiWeb before and after each review-count check, and can be turned off if you do not use AnkiWeb sync.
5. Optionally turn on **Track statistics (opt-in)** in **Settings** to collect local counters. Statistics stay off until you enable them.

Anki Gate only accepts local AnkiConnect URLs (`127.0.0.1` or `localhost`).

## Statistics

Statistics are opt-in. When enabled in **Settings**, Anki Gate records counters at three scopes:

- **Global** — across all browsing.
- **Per site** — for each normalized hostname (for example, `www.example.com` is grouped under `example.com`).
- **Per rule** — for each rule ID, including rules that were later deleted.

The counters are active browsing time (time rules), mouse/touch clicks (click rules), page loads (page-load rules), blocks, blocked time, unlocks, and Anki reviews completed to unlock. Open the **Statistics** section in the popup to view them; **Clear statistics** resets all counters after a confirmation click. Statistics are stored only in local extension storage and are never sent anywhere.

## Rules

Click the Anki Gate toolbar icon to open the popup. Add, edit, enable, disable, or delete rules there.

Each rule has:

- **Scope**
  - **Specific site** — runs only on that domain and its subdomains (for example, `example.com` also matches `www.example.com`).
  - **Global (all browsing)** — shares one budget across every website. A global rule that triggers after 5 minutes uses one running total: 3 minutes on Twitter plus 2 minutes on YouTube reaches 5 minutes, and so does 5 minutes spread across 20 different sites. Global click and page-load counts work the same way across sites.
- **Trigger** — time, mouse/touch clicks, or page loads (including SPA route changes).
- **Threshold** — every X minutes, every X clicks, or every X page loads.
- **Reviews required** — how many Anki reviews must be completed after the rule triggers before browsing unlocks. If no reviews are currently available, the rule does not block or show the overlay at all; if fewer reviews are available than required, completing all of them also unlocks browsing.

### How rules combine

- All enabled global rules apply on every site.
- For a given site, enabled site rules with the most specific matching pattern also apply. For example, rules for `mail.google.com` take precedence over rules for `google.com` on that host.
- Multiple matching rules can be active together. If one rule blocks the page, the overlay stays up until that rule's reviews are met; if another matching rule is also blocked, it is shown next.
- Global rules share state across sites. A global rule blocking on one site blocks every site until its reviews are done.

### Unlocking

When a rule triggers, Anki Gate first checks whether any Anki reviews are currently available. If none are due, it does not show the overlay and resets that rule's trigger count. Otherwise it records your review count for today as a baseline. Finish the required number of additional reviews in Anki, and the page unlocks automatically; once all blocking rules on that page are cleared, Anki Gate brings the browser window and that tab back to the front. If you finish all currently available reviews before reaching the required count, the page still unlocks, so a rule cannot leave you stuck when there are not enough cards left to review. While the overlay is open, it checks AnkiConnect about every 3 seconds. You can also click **Check reviews** to check immediately. If sync-before-and-after-checking is enabled, each of these checks syncs Anki with AnkiWeb before and after reading your review count.

If AnkiConnect is unreachable, the overlay stays up and shows the error so you can open Anki and try again.

## Permissions and privacy

- Anki Gate stores rules, settings, and (if you opt in) statistics in the browser's local extension storage. Statistics never leave your browser.
- It reads page activity and page loads so content scripts can count time, clicks, and page loads for matching rules.
- Network access is only used to send AnkiConnect requests (including sync requests, when enabled) to your configured local AnkiConnect server, and to tell the optional local companion add-on at `127.0.0.1:8766` to focus the Anki window, show review progress, and wait for immediate review-answer notifications. No data is sent to external services by the extension itself; AnkiWeb sync is handled by Anki.

## Development

```bash
npm test          # unit tests
npm run build     # builds dist/chrome and dist/firefox
```

Source layout:

- `src/shared.js` — rule validation, matching, formatting, statistics schemas, and shared constants.
- `src/background.js` — rule state, trigger accounting, opt-in statistics recording, AnkiConnect requests, message handling.
- `src/content.js` / `src/content.css` — triggers, overlay, and countdown/unlock polling.
- `src/popup.html` / `src/popup.css` / `src/popup.js` — toolbar popup UI.
- `manifests/` — Chrome and Firefox manifest templates.
- `anki-addon/` — optional Anki Gate companion add-on for raising Anki's main window, displaying review progress, and notifying the extension immediately after answered reviews.

## License

The browser extension is MITNC-1.0. See [LICENSE](LICENSE). Copyright © 2026 JSDfJ.

The optional companion Anki add-on in `anki-addon/` is licensed under the MIT License; see [anki-addon/LICENSE](anki-addon/LICENSE). Copyright © 2026 JSDfJ.
