# Anki Gate Companion (optional)

A small optional Anki add-on that lets the Anki Gate browser extension bring
Anki's main window to the front when you click **Open Anki**.

The extension works without it by falling back to opening Anki's Browser
window through AnkiConnect. Install this companion if you want **Open Anki** to
raise the main Anki window directly.

## Install

Download the `anki-gate-companion` artifact from a successful **Build packed
extensions** workflow run and install the `.ankiaddon` file through **Anki →
Tools → Add-ons → Install from file…**, then restart Anki.

The add-on listens only on `127.0.0.1:8766`.

## License

MIT License. See [LICENSE](LICENSE). Copyright © 2026 JSDfJ.
