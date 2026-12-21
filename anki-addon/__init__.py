# Copyright (c) 2026 JSDfJ
#
# SPDX-License-Identifier: MIT
#
# Permission is hereby granted, free of charge, to any person obtaining a copy
# of this software and associated documentation files (the "Software"), to deal
# in the Software without restriction, including without limitation the rights
# to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
# copies of the Software, and to permit persons to whom the Software is
# furnished to do so, subject to the following conditions:
#
# The above copyright notice and this permission notice shall be included in all
# copies or substantial portions of the Software.
#
# THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
# IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
# FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
# AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
# LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
# OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
# SOFTWARE.

"""Optional companion add-on for Anki Gate.

Listens on 127.0.0.1:8766, brings the Anki main window to the front, and
shows Anki Gate review progress inside Anki when the browser extension
requests it.
"""

from __future__ import annotations

import json
import queue
import threading
from html import escape
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import aqt
from aqt import gui_hooks
from aqt.qt import QTimer

HOST = "127.0.0.1"
PORT = 8766
POLL_INTERVAL_MS = 100

_requests = queue.SimpleQueue()
_review_event = threading.Event()
_timer = None
_server = None
_progress_state = None

_PROGRESS_STYLE = (
    "align-items: center; gap: 6px; margin: 6px 12px 0 0;"
    " padding: 2px 8px; border: 1px solid var(--border-subtle);"
    " border-radius: 999px; background: var(--canvas-glass);"
    " color: var(--fg-subtle); font-size: 12px; font-weight: 500;"
    " line-height: 1.2; white-space: nowrap;"
)


def _activate_main_window() -> None:
    window = aqt.mw
    if window is None:
        return
    try:
        if window.isMinimized():
            window.showNormal()
        window.activateWindow()
        window.raise_()
    except Exception:
        pass


def _progress_html(state) -> str:
    text = escape(state["text"]) if state else ""
    tooltip = escape(state["tooltip"], quote=True) if state else "Anki Gate"
    display = "inline-flex" if state else "none"
    return (
        f'<span id="anki-gate-progress" title="{tooltip}"'
        f' style="display: {display}; {_PROGRESS_STYLE}">'
        '<span aria-hidden="true" style="width: 5px; height: 5px;'
        ' border-radius: 50%; background: currentColor; opacity: 0.6;">'
        "</span>"
        '<span class="anki-gate-progress-text">'
        f"{text}</span></span>"
    )


def _add_progress_to_toolbar(content, toolbar) -> None:
    content.append(_progress_html(_progress_state))


def _apply_progress_to_toolbar() -> None:
    window = aqt.mw
    if window is None:
        return
    toolbar_web = getattr(window, "toolbarWeb", None)
    if toolbar_web is None or not hasattr(toolbar_web, "eval"):
        return

    state = _progress_state
    if state is None:
        script = (
            "(() => {"
            " const el = document.getElementById('anki-gate-progress');"
            " if (el) el.style.display = 'none';"
            " })();"
        )
    else:
        tooltip = json.dumps(state["tooltip"])
        text = json.dumps(state["text"])
        script = (
            "(() => {"
            " const el = document.getElementById('anki-gate-progress');"
            " if (!el) return;"
            f" el.title = {tooltip};"
            " el.style.display = 'inline-flex';"
            " const text = el.querySelector('.anki-gate-progress-text');"
            f" if (text) text.textContent = {text};"
            " })();"
        )
    try:
        toolbar_web.eval(script)
    except Exception:
        pass


def _update_progress(payload: dict) -> None:
    global _progress_state
    if not isinstance(payload, dict):
        return

    if payload.get("active") is not True:
        _progress_state = None
        _apply_progress_to_toolbar()
        return

    try:
        required = int(payload.get("required"))
    except (TypeError, ValueError):
        return
    if required <= 0:
        return

    label_text = payload.get("label")
    if not isinstance(label_text, str) or not label_text.strip():
        host = payload.get("host")
        label_text = host if isinstance(host, str) else ""
    label_text = label_text.strip() or "Anki Gate"

    done_raw = payload.get("done")
    done = None
    if isinstance(done_raw, (int, float)) and not isinstance(done_raw, bool):
        done = max(0, min(required, int(done_raw)))

    unit = "review" if required == 1 else "reviews"
    if done is None:
        display_text = f"Anki Gate · {required} needed"
        tooltip = f"Anki Gate — {label_text}: {required} {unit} needed"
    else:
        display_text = f"Anki Gate · {done} / {required}"
        tooltip = (
            f"Anki Gate — {label_text}: {done} / {required} {unit} done"
        )

    _progress_state = {"text": display_text, "tooltip": tooltip}
    _apply_progress_to_toolbar()


def _poll_requests() -> None:
    while True:
        try:
            item = _requests.get_nowait()
        except queue.Empty:
            return

        if item is True:
            _activate_main_window()
            continue
        if not isinstance(item, tuple) or len(item) != 2:
            continue

        action, payload = item
        if action == "show":
            _activate_main_window()
        elif action == "progress":
            _update_progress(payload)


def _on_reviewer_did_answer_card(reviewer, card, ease) -> None:
    _review_event.set()


class _RequestHandler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        path = self.path.split("?", 1)[0]
        if path == "/wait":
            reviewed = _review_event.wait(timeout=20.0)
            if reviewed:
                _review_event.clear()
            self._respond({"ok": True, "reviewed": reviewed})
            return
        if path != "/show":
            self.send_error(404)
            return
        _requests.put(("show", None))
        self._respond({"ok": True})

    def do_POST(self) -> None:
        if self.path.split("?", 1)[0] != "/progress":
            self.send_error(404)
            return

        try:
            length = int(self.headers.get("Content-Length", "0"))
        except (TypeError, ValueError):
            length = 0
        if length <= 0 or length > 4096:
            self.send_error(400)
            return

        try:
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self.send_error(400)
            return
        if not isinstance(payload, dict):
            self.send_error(400)
            return

        _requests.put(("progress", payload))
        self._respond({"ok": True})

    def do_OPTIONS(self) -> None:
        self.send_response(204)
        self._send_cors_headers()
        self.end_headers()

    def _respond(self, payload: dict) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self._send_cors_headers()
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _send_cors_headers(self) -> None:
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")

    def log_message(self, format: str, *args) -> None:
        return


def _start() -> None:
    global _timer, _server
    if _server is not None:
        return

    try:
        server = ThreadingHTTPServer((HOST, PORT), _RequestHandler)
    except OSError as error:
        print(
            f"Anki Gate Companion: could not listen on {HOST}:{PORT}: {error}"
        )
        return

    server.daemon_threads = True
    _server = server
    threading.Thread(
        target=server.serve_forever,
        name="AnkiGateCompanion",
        daemon=True,
    ).start()

    _timer = QTimer()
    _timer.setInterval(POLL_INTERVAL_MS)
    _timer.timeout.connect(_poll_requests)
    _timer.start()


gui_hooks.main_window_did_init.append(_start)
gui_hooks.reviewer_did_answer_card.append(_on_reviewer_did_answer_card)
if hasattr(gui_hooks, "top_toolbar_will_set_right_tray_content"):
    gui_hooks.top_toolbar_will_set_right_tray_content.append(
        _add_progress_to_toolbar
    )
