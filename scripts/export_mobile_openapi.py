"""Export the /api/mobile/v1 OpenAPI schema JSON for client contract verification."""

from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))

from dasfolio.app import AppState  # noqa: E402
from dasfolio.mobile_app import create_mobile_app  # noqa: E402


def main() -> None:
    out_path = ROOT / "packages" / "mobile-contracts" / "openapi.mobile.v1.json"
    out_path.parent.mkdir(parents=True, exist_ok=True)
    state = AppState()
    mobile_app = create_mobile_app(state, include_openapi=True)
    schema = mobile_app.openapi()
    out_path.write_text(json.dumps(schema, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"Exported {len(schema.get('paths', {}))} mobile routes to {out_path}")


if __name__ == "__main__":
    main()
