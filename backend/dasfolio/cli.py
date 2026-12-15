"""CLI entrypoint for Dasfolio (`dasfolio serve`) with optional isolated mobile gateway listener."""

from __future__ import annotations

import argparse
import asyncio
import logging
import threading
import time
import webbrowser

import uvicorn

from .app import AppState, create_app
from .config import load_bootstrap_config
from .mobile_app import create_mobile_app


class _QuietPollingAccessFilter(logging.Filter):
    """Hide noisy 200-OK status polling lines so server.log stays focused on real activity & AI progress."""

    _NOISY_PATHS = (
        '"GET /api/indexer/status ',
        '"GET /api/ai/status ',
        '"GET /api/health ',
        '"GET /api/mobile/v1/health ',
        '"GET /api/mobile/v1/status ',
    )

    def filter(self, record: logging.LogRecord) -> bool:
        msg = record.getMessage()
        if " 200" in msg and any(p in msg for p in self._NOISY_PATHS):
            return False
        return True


async def _serve_dual(
    desktop_host: str,
    desktop_port: int,
    mobile_enabled: bool,
    mobile_host: str,
    mobile_port: int,
) -> None:
    """Run desktop (8765) and optional mobile-only (8766) ASGI apps in one shared-state process."""
    shared_state = AppState()
    desktop_app = create_app(enable_mount_watcher=True, shared_state=shared_state)

    desktop_cfg = uvicorn.Config(
        desktop_app,
        host=desktop_host,
        port=desktop_port,
        log_level="info",
        timeout_graceful_shutdown=2,
    )
    desktop_server = uvicorn.Server(desktop_cfg)

    if not mobile_enabled:
        await desktop_server.serve()
        return

    # Mobile gateway is strictly loopback-only (exposed solely via Tailscale Serve)
    safe_mobile_host = mobile_host if mobile_host in ("127.0.0.1", "::1") else "127.0.0.1"
    mobile_app = create_mobile_app(shared_state, include_openapi=False)
    mobile_cfg = uvicorn.Config(
        mobile_app,
        host=safe_mobile_host,
        port=mobile_port,
        log_level="info",
        timeout_graceful_shutdown=2,
    )
    mobile_server = uvicorn.Server(mobile_cfg)
    # Only desktop server handles OS signals cleanly; propagate shutdown to mobile server
    mobile_server.install_signal_handlers = lambda: None  # type: ignore[method-assign]

    async def _run_desktop() -> None:
        try:
            await desktop_server.serve()
        finally:
            mobile_server.should_exit = True

    await asyncio.gather(_run_desktop(), mobile_server.serve())


def main() -> None:
    cfg = load_bootstrap_config()
    parser = argparse.ArgumentParser(prog="dasfolio", description="Dasfolio local photo/RAW archive server")
    sub = parser.add_subparsers(dest="command")

    serve_p = sub.add_parser("serve", help="Start Dasfolio web server")
    serve_p.add_argument("--host", default=cfg.host, help=f"Bind host (default: {cfg.host})")
    serve_p.add_argument("--port", type=int, default=cfg.port, help=f"Bind port (default: {cfg.port})")
    serve_p.add_argument(
        "--mobile",
        action="store_true",
        default=cfg.mobile_enabled,
        help="Enable dedicated loopback-only mobile API listener",
    )
    serve_p.add_argument(
        "--mobile-port",
        type=int,
        default=cfg.mobile_port,
        help=f"Mobile API loopback port (default: {cfg.mobile_port})",
    )
    serve_p.add_argument(
        "--open-browser",
        action="store_true",
        help="Automatically open the default web browser after startup",
    )
    serve_p.add_argument("--reload", action="store_true", help="Enable dev auto-reload")

    args = parser.parse_args()
    if args.command is None:
        host, port = cfg.host, cfg.port
        mobile_enabled, mobile_port = cfg.mobile_enabled, cfg.mobile_port
        open_browser, reload = False, False
    else:
        host, port = args.host, args.port
        mobile_enabled, mobile_port = bool(args.mobile), int(args.mobile_port)
        open_browser, reload = args.open_browser, args.reload

    if open_browser:
        url = f"http://{'127.0.0.1' if host == '0.0.0.0' else host}:{port}"

        def _open_later() -> None:
            time.sleep(1.2)
            webbrowser.open(url)

        threading.Thread(target=_open_later, daemon=True).start()

    logging.getLogger("uvicorn.access").addFilter(_QuietPollingAccessFilter())

    if reload:
        uvicorn.run(
            "dasfolio.app:create_app",
            factory=True,
            host=host,
            port=port,
            reload=True,
            log_level="info",
            timeout_graceful_shutdown=2,
        )
        return

    asyncio.run(
        _serve_dual(
            desktop_host=host,
            desktop_port=port,
            mobile_enabled=mobile_enabled,
            mobile_host=cfg.mobile_host,
            mobile_port=mobile_port,
        )
    )


if __name__ == "__main__":
    main()
