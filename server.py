"""Loopback-only video subtitle service. Run with python server.py."""
import argparse
import json
import mimetypes
import os
import re
import tempfile
import threading
import traceback
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlencode, urlsplit
from urllib.request import Request, urlopen

from engine import LANGUAGES, ROOT, generate

PORT = 8765
ORIGIN = f"http://127.0.0.1:{PORT}"
MAX_UPLOAD = 4 * 1024**3
worker = threading.Lock()
jobs = {}
jobs_lock = threading.Lock()


def subtitle_matches(title, language):
    key = os.getenv("OPENSUBTITLES_API_KEY")
    if not key:
        return {"configured": False, "matches": []}
    params = urlencode(sorted({"query": title, "languages": language}.items()))
    req = Request("https://api.opensubtitles.com/api/v1/subtitles?" + params,
                  headers={"Api-Key": key, "User-Agent": "Cueframe v1.0", "Accept": "application/json"})
    with urlopen(req, timeout=12) as response:
        data = json.load(response)
    matches = []
    for item in data.get("data", [])[:6]:
        attrs = item["attributes"]
        url = attrs.get("url", "")
        if urlsplit(url).scheme == "https" and urlsplit(url).hostname in {"www.opensubtitles.com", "opensubtitles.com"}:
            matches.append({"title": attrs.get("release") or attrs["feature_details"]["movie_name"], "url": url})
    return {"configured": True, "matches": matches}


class Handler(BaseHTTPRequestHandler):
    def allowed(self, writing=False):
        if self.headers.get("Host") != f"127.0.0.1:{PORT}":
            self.send_error(403)
            return False
        if writing and (self.headers.get("Origin") != ORIGIN or self.headers.get("X-Cueframe") != "1"):
            self.send_error(403)
            return False
        return True

    def headers_for(self, code, kind, size=None):
        self.send_response(code)
        self.send_header("Content-Type", kind)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", "default-src 'self'; media-src 'self' blob:; img-src 'self' blob:; "
                         "object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
        self.send_header("Cache-Control", "no-store")
        if size is not None:
            self.send_header("Content-Length", str(size))
        self.end_headers()

    def json(self, data, code=200):
        content = json.dumps(data, ensure_ascii=False).encode()
        self.headers_for(code, "application/json; charset=utf-8", len(content))
        self.wfile.write(content)

    def do_GET(self):
        if not self.allowed():
            return
        name = urlsplit(self.path).path
        if name == "/health":
            return self.json({"app": "Cueframe", "subtitleSearch": bool(os.getenv("OPENSUBTITLES_API_KEY"))})
        if name == "/":
            path = ROOT / "web/index.html"
        elif name == "/cueframe.user.js":
            path = ROOT / "browser/cueframe.user.js"
        elif re.fullmatch(r"/[\w.-]+", name):
            path = ROOT / "web" / name[1:]
        else:
            return self.send_error(404)
        if not path.is_file():
            return self.send_error(404)
        content = path.read_bytes()
        kind = "text/javascript" if path.suffix == ".js" else mimetypes.guess_type(path)[0]
        self.headers_for(200, kind or "application/octet-stream", len(content))
        self.wfile.write(content)

    def do_POST(self):
        if not self.allowed(writing=True):
            return
        path = urlsplit(self.path)
        params = {k: v[0] for k, v in parse_qs(path.query).items()}
        target, source = params.get("target"), params.get("source")
        job = params.get("job", "")
        if path.path == "/matches":
            title = params.get("title", "").strip()
            if not 1 <= len(title) <= 240 or target not in LANGUAGES:
                return self.json({"error": "Choose a title and language."}, 400)
            try:
                return self.json(subtitle_matches(title, target))
            except (HTTPError, URLError, TimeoutError, ValueError):
                return self.json({"error": "OpenSubtitles could not complete the search. Try the website link."}, 502)
        if not re.fullmatch(r"[0-9a-f-]{36}", job):
            return self.json({"error": "Invalid job ID."}, 400)
        if path.path == "/cancel":
            with jobs_lock:
                if job in jobs:
                    jobs[job].set()
            return self.json({"ok": True})
        if path.path != "/generate":
            return self.send_error(404)
        if source not in {*LANGUAGES, "auto"} or target not in LANGUAGES:
            return self.json({"error": "Unsupported language."}, 400)
        size = self.headers.get("Content-Length", "")
        if not size.isdigit() or not 0 < int(size) <= MAX_UPLOAD:
            return self.json({"error": "Choose a nonempty media file up to 4 GiB."}, 413)
        stopped = threading.Event()
        with jobs_lock:
            if job in jobs or len(jobs) >= 3:
                return self.json({"error": "The engine is busy. Try again when the current file finishes."}, 409)
            jobs[job] = stopped

        def emit(**event):
            self.wfile.write(json.dumps(event, ensure_ascii=False).encode() + b"\n")
            self.wfile.flush()

        try:
            with tempfile.TemporaryDirectory(prefix="cueframe-") as folder:
                media = Path(folder) / "source"
                with media.open("wb") as f:
                    remaining = int(size)
                    while remaining:
                        data = self.rfile.read(min(remaining, 1024 * 1024))
                        if not data or stopped.is_set():
                            return
                        f.write(data)
                        remaining -= len(data)
                self.headers_for(200, "application/x-ndjson")
                emit(status="Waiting for the local engine")
                # ponytail: one model job at a time bounds RAM. Use a worker pool on larger machines.
                with worker:
                    if not stopped.is_set():
                        try:
                            generate(media, Path(folder) / "audio.pcm", source, target, emit, stopped)
                        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                            return
                        except Exception as error:
                            traceback.print_exc()
                            message = str(error) if isinstance(error, ValueError) else (
                                "The local engine could not process this file. Check the launcher for details. "
                                "First use needs internet to download the models.")
                            return emit(error=message)
                    emit(done=True)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass
        finally:
            with jobs_lock:
                jobs.pop(job, None)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--open", action="store_true", help="open the player in your browser")
    args = parser.parse_args()
    # On Windows SO_REUSEADDR can start two listeners on the same address.
    ThreadingHTTPServer.allow_reuse_address = False
    try:
        instance = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    except OSError:
        if args.open:
            try:
                with urlopen(ORIGIN + "/health", timeout=2) as response:
                    if json.load(response).get("app") == "Cueframe":
                        webbrowser.open(ORIGIN)
                        raise SystemExit(0)
            except (OSError, ValueError):
                pass
        raise SystemExit(f"Port {PORT} is already in use.")
    with instance as server:
        print(f"Cueframe is ready at {ORIGIN}/", flush=True)
        if args.open:
            webbrowser.open(ORIGIN)
        server.serve_forever()
