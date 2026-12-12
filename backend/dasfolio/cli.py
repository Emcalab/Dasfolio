"""CLI entrypoint for Dasfolio (`dasfolio serve`)."""

from __future__ import annotations

import argparse
import logging
import threading
import time
import webbrowser

import uvicorn

from .config import load_bootstrap_config


class _QuietPollingAccessFilter(logging.Filter):
    """Hide noisy 200-OK status polling lines so server.log stays focused on real activity & AI progress."""

    _NOISY_PATHS = (
        '"GET /api/indexer/status ',
        '"GET /api/ai/status ',
        '"GET /api/health ',
    )

    def filter(self, record: logging.LogRecord) -> bool:
        msg = record.getMessage()
        if " 200" in msg and any(p in msg for p in self._NOISY_PATHS):
            return False
        return True


def main() -> None:
    cfg = load_bootstrap_config()
    parser = argparse.ArgumentParser(prog="dasfolio", description="Dasfolio local photo/RAW archive server")
    sub = parser.add_subparsers(dest="command")

    serve_p = sub.add_parser("serve", help="Start Dasfolio web server")
    serve_p.add_argument("--host", default=cfg.host, help=f"Bind host (default: {cfg.host})")
    serve_p.add_argument("--port", type=int, default=cfg.port, help=f"Bind port (default: {cfg.port})")
    serve_p.add_argument(
        "--open-browser",
        action="store_true",
        help="Automatically open the default web browser after startup",
    )
    serve_p.add_argument("--reload", action="store_true", help="Enable dev auto-reload")

    args = parser.parse_args()
    if args.command is None:
        # Default to serve when invoked bare
        host, port, open_browser, reload = cfg.host, cfg.port, False, False
    else:
        host, port, open_browser, reload = args.host, args.port, args.open_browser, args.reload

    if open_browser:
        url = f"http://{'127.0.0.1' if host == '0.0.0.0' else host}:{port}"

        def _open_later() -> None:
            time.sleep(1.2)
            webbrowser.open(url)

        threading.Thread(target=_open_later, daemon=True).start()

    logging.getLogger("uvicorn.access").addFilter(_QuietPollingAccessFilter())

    uvicorn.run(
        "dasfolio.app:create_app",
        factory=True,
        host=host,
        port=port,
        reload=reload,
        log_level="info",
        timeout_graceful_shutdown=2,
    )


if __name__ == "__main__":
    main()
