# Anki Gate Companion (optional)

A small optional Anki add-on that lets the Anki Gate browser extension bring
Anki's main window to the front when you click **Open Anki**, and shows how many
Anki reviews you have completed out of the number required to continue browsing.

The extension works without it for blocking and unlocking. Without this
companion, **Open Anki** shows an error message instead of navigating Anki, and
review progress is not shown inside Anki. Install this companion to focus and
raise the existing Anki main window without changing your current screen; while
a site is blocked, a small progress indicator in Anki's top-right corner shows
the current progress, such as `Anki Gate · 2 / 5`. After each answered review it
also notifies the browser so
a blocked page rechecks immediately instead of waiting for the extension's poll.

## Install

Download the `anki-gate-companion` artifact from a successful **Build packed
extensions** workflow run and install the `.ankiaddon` file through **Anki →
Tools → Add-ons → Install from file…**, then restart Anki.

The add-on listens only on `127.0.0.1:8766`. It receives progress updates from the extension at `/progress`, displays them in Anki's top toolbar (right side), and serves a long-poll `/wait` endpoint that replies as soon as you answer a review.

## License

MIT License. See [LICENSE](LICENSE). Copyright © 2026 JSDfJ.
