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

Listens on 127.0.0.1:8766 and brings the Anki main window to the front when
the Anki Gate browser extension requests it.
"""

from __future__ import annotations

import json
import queue
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import aqt
from aqt import gui_hooks
from aqt.qt import QTimer

HOST = "127.0.0.1"
PORT = 8766
POLL_INTERVAL_MS = 100

_requests = queue.SimpleQueue()
_timer = None
_server = None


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


def _poll_requests() -> None:
    while True:
        try:
            _requests.get_nowait()
        except queue.Empty:
            return
        _activate_main_window()


class _RequestHandler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        if self.path.split("?", 1)[0] != "/show":
            self.send_error(404)
            return
        _requests.put(True)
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
        self.wfile.write(body)

    def _send_cors_headers(self) -> None:
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, OPTIONS")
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
