#!/usr/bin/env python3
"""A stand-in for GitHub release downloads, the helper download host and the team server's release routes (tests only).

    fake_release_server.py --cert CERT --key KEY --assets DIR --helper DIR [--port 443] [--bind ADDRESS]
                           [--install-sh FILE --pinned TAG]

Serves, over HTTPS, files from DIR/<tag>/<file> at /git-ai-project/git-ai/releases/download/<tag>/<file> (the URL the
upstream installer has baked in) and files from the helper directory at /helper/<file>. With --install-sh and --pinned
it also plays the team server's release routes (T20): GET /worker/releases answers the channels document with the
pinned tag, and GET /worker/releases/latest/download/install.sh serves FILE. Everything else is 404.
The tests point github.com and mirror.test at 127.0.0.1 inside a throw-away container; never used outside tests.
"""

from __future__ import annotations

import argparse
import json
import re
import ssl
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

RELEASE = re.compile(r"^/git-ai-project/git-ai/releases/download/(v[0-9]+\.[0-9]+\.[0-9]+)/([A-Za-z0-9._-]+)$")
HELPER = re.compile(r"^/helper/([A-Za-z0-9._-]+)$")


def make_handler(assets: Path, helper: Path, install_sh: Path | None, pinned: str | None):
    class Handler(BaseHTTPRequestHandler):
        def reply(self, body: bytes, content_type: str) -> None:
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if self.path == "/worker/releases" and pinned:
                self.reply(json.dumps({"channels": {"latest": {"version": pinned}}}).encode(), "application/json")
                return
            release = RELEASE.match(self.path)
            helper_file = HELPER.match(self.path)
            path = None
            if self.path == "/worker/releases/latest/download/install.sh" and install_sh:
                path = install_sh
            elif release:
                path = assets / release.group(1) / release.group(2)
            elif helper_file:
                path = helper / helper_file.group(1)
            if path is None or not path.is_file():
                self.send_error(404)
                return
            self.reply(path.read_bytes(), "application/octet-stream")

        def log_message(self, fmt, *args):
            print(f"fake-release-server {self.path} {fmt % args}", flush=True)

    return Handler


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--cert", required=True)
    parser.add_argument("--key", required=True)
    parser.add_argument("--assets", required=True, type=Path)
    parser.add_argument("--helper", required=True, type=Path)
    parser.add_argument("--port", type=int, default=443)
    parser.add_argument("--bind", default="127.0.0.1")
    parser.add_argument("--install-sh", type=Path)
    parser.add_argument("--pinned")
    args = parser.parse_args()
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(args.cert, args.key)
    handler = make_handler(args.assets, args.helper, args.install_sh, args.pinned)
    server = ThreadingHTTPServer((args.bind, args.port), handler)
    server.socket = context.wrap_socket(server.socket, server_side=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
