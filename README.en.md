<div align="center">

<img src="frontend/public/icon.png" alt="Dasfolio Icon" width="108" height="108" />

# Dasfolio

**Local-First DAS Photo, RAW & Video Archive Manager for Apple Silicon macOS**

[한국어](README.md) · **English** · [日本語](README.ja.md)

<p>
  <img src="https://img.shields.io/badge/macOS-13.0%2B%20Apple%20Silicon%20(arm64)-111113?style=flat-square&logo=apple&logoColor=white" alt="macOS 13+ Apple Silicon" />
  <img src="https://img.shields.io/badge/Originals-Read--Only%20by%20Default-30D158?style=flat-square" alt="Read-only by default" />
  <img src="https://img.shields.io/badge/Local%20AI-CoreML%20%2F%20MPS-0A84FF?style=flat-square" alt="Local AI" />
  <img src="https://img.shields.io/badge/Geo-4--Tier%20EXIF%20%2B%20Folder%20%2B%20GeoCLIP-BF5AF2?style=flat-square" alt="4-Tier Location Resolution" />
  <img src="https://img.shields.io/badge/Formats-RAW%20%2B%20JPG%20%2B%20HEIC%20%2B%20Video-FF9F0A?style=flat-square" alt="Supported Formats" />
  <img src="https://img.shields.io/badge/License-MIT-636366?style=flat-square" alt="MIT License" />
</p>

<p>
  <a href="https://apps.apple.com/app/dasfolio/id6852638968">
    <img src="https://img.shields.io/badge/App%20Store-iOS-000000?style=for-the-badge&logo=apple&logoColor=white" alt="Download on the App Store (iOS)" />
  </a>
  <a href="https://m.onestore.co.kr/v2/ko-kr/app/0001016430">
    <img src="https://img.shields.io/badge/ONE%20store-Android%20(KR)-FF2E55?style=for-the-badge&logo=android&logoColor=white" alt="Download on ONE store (Android)" />
  </a>
  <a href="https://github.com/Emcalab/Dasfolio/releases/latest">
    <img src="https://img.shields.io/badge/GitHub%20Releases-macOS%20DMG%20%2F%20APK-24292F?style=for-the-badge&logo=github&logoColor=white" alt="GitHub Releases (macOS DMG / Android APK)" />
  </a>
</p>

</div>

---

## Overview

**Dasfolio** brings a fast, NAS-like browsing, tagging, and local AI curation experience to photographers and archivists who store tens or hundreds of thousands of photos, RAW files, and videos on **external DAS drives** connected to an Apple Silicon Mac.

- **Browse & Search Even When Your DAS Is Disconnected**: Uses a **3-tier storage architecture** — lightweight SQLite (WAL + FTS5) index and thumbnails stay on your Mac for instant offline browsing, while originals, high-resolution caches, and rotating backups live on your DAS.
- **Read-only originals by default** — Edits stay in the catalog. Owners with explicit permission can also save capture dates and place names to JPEGs after an automatic backup.
- **Resumable Indexing & One-Click Safe Eject**: Pause and resume massive library scans at any time with live percentage progress. Clicking **Safe Eject** gracefully quiesces workers, checkpoints the SQLite DB, writes a rotating backup to the DAS, and automatically unmounts the volume via macOS `diskutil eject`.
- **Four Optional On-Device Apple Silicon AI Engines**: Run high-precision **Face Re-ID (InsightFace on CoreML/ANE)**, **opt-in Pet (Cat/Dog) Individual Re-ID (Apple Vision + DINOv2)**, **multilingual semantic scene search & auto-tagging (SigLIP 2 on Metal/MPS)**, and **GPS-less photo geolocation (GeoCLIP on Metal/MPS)** — 100% locally with zero cloud uploads.

---

## What Makes Dasfolio Different

Purpose-built archival workflows rarely found in standard photo managers or NAS galleries:

1. **4-Tier Hybrid Location Resolution (`EXIF → Time Interpolation → Folder-First Inference → Local GeoCLIP AI`)**
   - **Tier 1 — `EXIF GPS`**: Offline reverse geocoding for Korean administrative districts and worldwide GeoNames with zero external API calls.
   - **Tier 2 — `Time-Proximity Interpolation`**: Automatically borrows GPS from nearby smartphone photos taken within ±2 hours for GPS-less camera RAWs.
   - **Tier 3 — `Folder-First Location Inference` (`Folder Inferred`)**: Infers location from same-folder / same-day EXIF GPS majority consensus (≥60%) and a built-in 130+ multilingual folder-name place dictionary (e.g., `2025_Kyoto_Autumn`).
   - **Tier 4 — `Local GeoCLIP AI Geolocation` (`✦ AI Estimated`)**: Runs only on remaining legacy digital camera / film scan photos that lack both EXIF GPS and folder clues, guarded by strict thresholds (default ≥85%) and folder/day outlier pruning. Every inferred place displays its exact source badge and can be cleared individually or in bulk with one click.
2. **Static Albums + Dynamic Smart Categories with Readable Filter Chips**
   - Save any filtered view or selection into a **new album** or **append to an existing album** in one click, and remove items from albums in 3 safe ways without touching originals.
   - Separately save any filter combination as a **Smart Category (auto-updating filter)**. Each Smart Category displays clean, color-coded condition chips (`2025`, `Place: Japan`, `Favorites`, `AI Estimated Location`, `Canon EOS R5`, etc.) instead of cryptic JSON.
3. **Ancestor Folder-Name Auto-Tag Inheritance**
   - Turn your existing folder organization directly into searchable tags. Define rules like `Snap → #SnapPhoto` or `Film → #FilmScan`, and every photo under matching ancestor folders automatically inherits the tag (with full macOS APFS NFD/NFC Unicode normalization).
4. **High-Precision Local Face Re-ID, Group (Multi-Person) Mode & Undo History**
   - Minimizes false positives via face quality gating, multi-prototype matching, second-best margin checks, and same-photo mutual exclusion. Borderline matches are routed to a dedicated **Needs Review** queue for one-click confirmation.
   - Toggle **Group (Multi-Person) Mode** on cohort/club labels so multiple distinct people under one label match purely against the closest prototype (zero centroid dilution) and allow multi-face matching inside the same group photo.
   - Sort registered people by **Most Photos** or **Name (Korean ㄱㄴㄷ → ABC)**, label proposals rapidly with **live face autocomplete (`↑`/`↓`/`Enter`)** and a non-jumping stable list, monitor live background Re-ID progress right in the bottom status bar, and reverse any accidental face label, ignore, or rename in one click from the **Action History** tab.
5. **Zero-Port Expiring Public Link Share (BYOC Cloudflare R2 + SQLite DO)**
   - Connect your own Cloudflare private R2 bucket and Workers (free tier) to share expiring web galleries (24h–30d) and QR codes without opening a single port on your Mac.
   - Supports **original quality & EXIF preservation** (local folder paths never exposed), 6–16 char PIN protection (rate-limited with 15-attempt permanent lockout), instant revocation, and automatic 15-minute Cron GC deletion down to `0 B`.
6. **Real-Time Self-Diagnostic, Multi-Tab SSE Stability & One-Click Full DB Backup/Restore**
   - Continuously monitors storage quiesce locks, online preview-to-thumb fallbacks, SQLite latency/WAL size (`256 MB` threshold), and background worker liveness, reporting **which feature and which file** were affected before running non-destructive recovery (with an opt-in automatic recovery preference).
   - Shares a **single SSE connection across all browser tabs** via Web Locks + BroadcastChannel to prevent HTTP/1.1 6-socket exhaustion.
   - Export a verified online `.db` snapshot to any folder and restore your entire archive (albums, tags, people, settings) directly from a `.db` file even on a fresh Mac install.
7. **4-Way Album Sorting, Manual Best-Shot Cover, Regex Album Search & 100%–500% Lightbox**
   - Sort albums 4 ways (Name, Most Photos, Recently Updated, Newest Photo), rename inline, **pin/clear manual album cover (Dashboard Best Shot) or mark any photo `Exclude from Cover`**, and filter large album lists in a wide 2-column picker with live **Regex (`.*`) search**.
   - Inspect focus on high-res RAWs and photos with wheel/pinch/double-click/`Z` zoom and drag panning, jump across decades via the right-edge **Year/Month Timeline Scrubber**, and cull rapidly with keyboard shortcuts (`F`, `1–5`, `P`/`X`, `O` for Finder).
8. **Opt-in Pet (Cat/Dog) Detection & Individual Re-ID (Apple Vision + DINOv2)**
   - **Opt-in by default (OFF)**: independently enable `🐱 Cat` and/or `🐶 Dog` detection with configurable minimum confidence & bounding-box size filters to ignore distant stray/background animals.
   - Combines native macOS **Apple Vision (ANE)** detection (plus macOS 14+ animal head landmarks) with **DINOv2-with-Registers (Apache 2.0)** head+body fused embeddings, strictly isolating humans (`512-d`), cats, and dogs (`384/768/1024-d`) across DB triggers, Re-ID, proposals, merges, and autocomplete.
   - Backward-compatible with existing **v1.2.0 mobile clients** with zero client update required.

---

## Screenshots

> All screenshots are captured directly from the live UI using 100% synthetic example data (`PhotoDAS 16TB`, zero personal information).

### 1. Library Dashboard
At-a-glance overview of featured hero photos, media/RAW counts, **4-tier location breakdown (`EXIF · Time · Folder · AI`)**, format distribution, completion rings, year/month sidebar explorer, Smart Categories, and the persistent bottom status bar.

![Dasfolio Dashboard](docs/screenshots/dashboard.png)

### 2. All Photos Timeline, Filters & Save-to-Album / Smart Filter
Date-grouped timeline grid with unified search, AI semantic search, adjustable tile size slider, `Group RAW+JPG`, **`⚑ Pick` / `✕ Reject` / `Folder` / `✦ AI Location`** badges, and side-by-side **Save to Album** and **Save Smart Filter** buttons.

![Dasfolio Timeline](docs/screenshots/timeline.png)

### 3. Static Albums & Dynamic Smart Categories (Readable Filter Chips)
Manage curated static **Albums** alongside dynamic **Smart Categories** that clearly show the exact filter conditions driving each category as color-coded chips.

![Dasfolio Albums and Smart Categories](docs/screenshots/albums-smart.png)

### 4. Detail Inspector, 100%–500% Zoom, AI Location Metadata & Album Chips
Full-screen lightbox with zoom controls, EXIF camera/lens/exposure details, **`✦ AI Estimated (93%)` badge with one-click delete**, detected people avatars, removable **Albums** chips, folder/AI tags, and **Reveal in Finder** integration.

![Dasfolio Detail Inspector](docs/screenshots/detail.png)

### 5. Local People AI — "Is This the Same Person?" Ambiguous Review Queue
Borderline CoreML Face Re-ID matches are grouped into the **Needs Review** queue so you can compare candidates side-by-side against existing prototypes and confirm or add them as new prototypes in one click.

![Dasfolio People AI Review Queue](docs/screenshots/people-review.png)

### 6. Folder Auto-Tag Rules & 4-Tier Location Resolution Controls
Configure ancestor folder-name tag inheritance rules, tune Face Re-ID and GeoCLIP strict thresholds, and trigger folder-first location resolution or remaining AI geolocation directly from Settings.

![Dasfolio Folder Tags and Location Pipeline](docs/screenshots/settings-location.png)

### 7. Local AI Model Manager (3 Engines) & Side-by-Side Upgrades
Compare accuracy, speed, disk footprint, and RAM usage across all three local AI families (**InsightFace**, **SigLIP 2**, and **GeoCLIP**) and install or upgrade any model in-app with live step-by-step progress and logs.

![Dasfolio Local AI Model Manager](docs/screenshots/settings-ai.png)

### 8. Zero-Port Expiring Public Link Share (BYOC Cloudflare R2)
Share original-quality, EXIF-preserving photo links (24h–30d expiry, PIN protection, QR code, instant revocation, and 15-minute Cron GC) through your own private Cloudflare R2 bucket without exposing your Mac.

![Dasfolio Public Link Share](docs/screenshots/showcase/card_07_public_share.jpg)

### 9. People Group Mode, Name/Count Sort & Re-ID Action History Undo
Group multiple people under one cohort label with zero centroid dilution, switch between photo-count and alphabetical sorting, and undo accidental face assignments in one click.

![Dasfolio People Group Mode and Undo History](docs/screenshots/showcase/card_08_people_group_history.jpg)

### 10. Real-Time Self-Diagnostic & User-Confirmed Recovery
Detect storage locks, preview fallbacks, and stalled workers with exact feature/file reporting and recover safely without restarting — with an opt-in automatic recovery toggle.

![Dasfolio Self-Diagnostic and Recovery](docs/screenshots/showcase/card_09_self_diagnostic.jpg)

### 11. Opt-in Pet (Cat/Dog) Detection & Individual Re-ID
Independently opt into Cat and/or Dog recognition powered by native Apple Vision (ANE) and DINOv2 (Apache 2.0), with dedicated `All / People / 🐾 Pets` filtering and strict species isolation.

![Dasfolio Opt-in Pet Recognition and Individual Re-ID](docs/screenshots/showcase/card_10_pet_reid.jpg)

---

## Key Features

| Area | Highlights |
| --- | --- |
| **3-Tier DAS Storage** | Lightweight local SQLite WAL + FTS5 DB & thumbnails on Mac · Heavy originals, HD cache & rotating backups on DAS · Multi-folder registration · Auto-detect & incremental sync on reconnect |
| **RAW & Video Support** | `CR2`, `CR3`, `NEF`, `ARW`, `RAF`, `ORF`, `RW2`, `DNG`, `HEIC`, `JPG`, `PNG`, `MOV`, `MP4` · Automatic `RAW+JPG` pairing · Dedicated RAW Vault |
| **4-Tier Location Pipeline** | `1. Offline EXIF Reverse Geocoding` → `2. ±2h Time Interpolation` → `3. Folder GPS Consensus & 130+ Place Dictionary` → `4. Strict Local GeoCLIP AI + Outlier Pruning` |
| **Albums & Smart Categories** | Create/append static albums from any filter or selection · Safe 3-way removal without touching originals · Dynamic Smart Categories with readable condition chips |
| **Folder Auto-Tag Rules** | Automatic tag inheritance from ancestor folder keywords with full macOS APFS NFD/NFC Unicode normalization |
| **Local Face Re-ID (CoreML/ANE)** | Background Re-ID with progress · **Group (Multi-Person) Mode** · Photo-count / Name sort · **Action History & One-Click Undo** |
| **Opt-in Pet Re-ID (Vision + DINOv2)** | Default OFF opt-in (`🐱 Cat` / `🐶 Dog` selection) · Distant stray/background filter · Native Apple Vision (ANE) + DINOv2 Re-ID · Strict species DB/embedding isolation · v1.2.0 mobile compatible |
| **Expiring Public Share (BYOC)** | Zero-port Cloudflare private R2 + SQLite DO expiring web links · Original quality & EXIF preserved · PIN protection · 15-min Cron GC & instant revoke |
| **Self-Diagnostic & Recovery** | Real-time storage lock, preview fallback, DB & worker diagnostics · Feature/file alert with user-confirmed zero-downtime recovery & optional auto-heal |
| **[Mobile app](docs/MOBILE_CLIENT.md)** | Browse your Mac library on iOS ([App Store](https://apps.apple.com/app/dasfolio/id6852638968)) and Android ([ONE store](https://m.onestore.co.kr/v2/ko-kr/app/0001016430) · [APK](https://github.com/Emcalab/Dasfolio/releases/latest)) over private Tailscale HTTPS (`tailscale serve` + Node Sharing for family/friends — [Setup & Family Invite Guide (KO)](docs/MOBILE_SETUP_GUIDE.md) · [Architecture](docs/MOBILE_CLIENT.md)). |
| **Similar photo stacks** | See one cover and a count for each stack. Open the viewer to compare shots and choose a favorite. |
| **Maps, folders & timeline** | Explore by map, Tri-state hierarchical folder tree, or **Year/Month Timeline Scrubber**. Missing dates are estimated from filenames or the immediate folder. |
| **Scene Search & Tagging (MPS)** | Multilingual SigLIP 2 natural-language search and strict confidence-threshold auto-tagging (default ≥78%) |
| **Resumable Sync & Safe Eject** | Checkpoint-based Pause/Resume · Live `%` status bar · One-click worker quiesce, DB backup & `diskutil eject` · Gray icon & Shutdown HUD |
| **Library Integrity Audit** | Detects missing files, changed metadata, duplicates, and orphan caches with one-click cleanup |
| **Native App & CLI** | macOS menu bar app (`Dasfolio.app`, dedicated WebView window or browser) and terminal CLI (`dasfolio`) |

---

## System Requirements & Getting Started

### Supported Systems

- **OS**: **macOS 13.0 (Ventura) or later** (`LSMinimumSystemVersion: 13.0`)
- **Architecture**: **Apple Silicon only (`arm64` — M1 / M2 / M3 / M4 / M5)**  
  *(Intel Macs `x86_64` are not supported — single `arm64` native build relying on CoreML ANE & Metal MPS acceleration)*
- **Recommended Memory**: 8 GB+ for indexing & browsing · **16 GB+ recommended** when running local AI models
- **Prerequisites**: [Homebrew](https://brew.sh/), `uv` (Python 3.12+), `node` (20+), `exiftool`, `ffmpeg`

```bash
brew install uv node exiftool ffmpeg
```

### 1. Clone & Install Dependencies

```bash
git clone https://github.com/Emcalab/Dasfolio.git
cd Dasfolio

# Set up Python 3.12 backend environment
cd backend
uv sync --python 3.12 --python-preference only-managed
cd ..

# Build frontend production bundle
cd frontend
npm ci
npm run build
cd ..
```

### 2. Option A — Install macOS App or Build Local DMG (Recommended)

```bash
# Build, install to /Applications/Dasfolio.app, and launch (recommended)
./scripts/install_app.sh

# Build .app bundle only (dist/Dasfolio.app)
./scripts/build_app.sh

# Create local drag-and-drop DMG installer (dist/Dasfolio.dmg)
./scripts/package_dmg.sh
```

- Adds a Dasfolio menu bar icon, automatically starts the local backend, and opens the UI in your browser (or built-in WebView window).
- Control **indexing progress**, **Safe Eject**, **Launch at Login**, and **View Server Logs (Terminal)** directly from the menu bar. During shutdown, the icon turns gray and a Shutdown HUD displays live cleanup progress until exit.
- To uninstall, choose **Quit Dasfolio** from the menu bar and drag `/Applications/Dasfolio.app` to the Trash.

### 3. Option B — Launch via Script / CLI

```bash
# Start the local web UI (default: http://127.0.0.1:8765)
./scripts/start.sh
```

Or invoke the CLI directly:

```bash
# Run server
backend/.venv/bin/python -m dasfolio.cli serve --host 127.0.0.1 --port 8765

# Run incremental scan across connected DAS roots
backend/.venv/bin/python -m dasfolio.cli scan

# Audit index integrity
backend/.venv/bin/python -m dasfolio.cli audit

# Quiesce workers, back up DB, and safely eject DAS volumes
backend/.venv/bin/python -m dasfolio.cli eject
```

---

## Local AI Models, Precision & Upgradability

To preserve **high-precision Face Re-ID boundaries** and **calibrated confidence thresholds** for auto-tagging and geolocation, Dasfolio avoids low-bit INT8/INT4 quantization and runs **official upstream weights** natively accelerated on Apple Silicon. Every model supports **live step-by-step installation progress** and **in-app performance comparison & upgrades**.

### 1. Face Re-ID Models — [InsightFace](https://github.com/deepinsight/insightface) ([Model Zoo](https://github.com/deepinsight/insightface/tree/master/model_zoo))

- **Runtime & Precision**: Official **FP32 `.onnx`** weights → automatically compiled & accelerated to **native FP16 on Apple Neural Engine (ANE)** via ONNX Runtime `CoreMLExecutionProvider` · Final 512-dim cosine similarity & margin checks run in **FP32**
- **Safe Model Upgrades**: Upgrading a face model preserves all **named people, user-confirmed faces, and multi-prototype representatives**, re-linking new embeddings via bounding-box IoU matching.

| Model | Architecture | Dim | Download | Est. RAM | Accuracy / Speed | Official Link |
| --- | --- | --- | --- | --- | --- | --- |
| `buffalo_s` (Fast) | SCRFD-500MF + MobileFaceNet | 512 | ~159 MB | ~0.4 GB | 82 / 95 | [InsightFace Model Zoo](https://github.com/deepinsight/insightface/tree/master/model_zoo) |
| **`buffalo_l` (Recommended)** | SCRFD-10GF + ArcFace ResNet-50 | 512 | ~281 MB | ~0.7 GB | 93 / 78 | [InsightFace Model Zoo](https://github.com/deepinsight/insightface/tree/master/model_zoo) |
| `antelopev2` (High Precision) | SCRFD-10GF + Glint-ResNet100 | 512 | ~360 MB | ~1.1 GB | 97 / 58 | [InsightFace Model Zoo](https://github.com/deepinsight/insightface/tree/master/model_zoo) |

### 2. Scene Search & Auto Feature Tagging — Google SigLIP 2 (Hugging Face)

- **Runtime & Precision**: Official Hugging Face `.safetensors` weights loaded in **`bfloat16 (BF16)` on Apple Silicon GPU (Metal / MPS)** (automatic **FP32** fallback on CPU/older macOS) · L2 normalization, cosine search, and sigmoid calibration always compute in **FP32**

| Model | Architecture | Dim | Download | Est. RAM (BF16) | Accuracy / Speed | Official Link |
| --- | --- | --- | --- | --- | --- | --- |
| **`SigLIP 2 Base-256` (Recommended)** | ViT-B/16 (256×256 · Multilingual Gemma) | 768 | ~1.5 GB | ~0.7 GB | 88 / 86 | [`google/siglip2-base-patch16-256`](https://huggingface.co/google/siglip2-base-patch16-256) |
| `SigLIP 2 Large-384` (High Precision) | ViT-L/16 (384×384 · Multilingual Gemma) | 1024 | ~3.5 GB | ~1.3 GB | 94 / 62 | [`google/siglip2-large-patch16-384`](https://huggingface.co/google/siglip2-large-patch16-384) |
| `SigLIP 2 SO400M-384` (Flagship) | Shape-Optimized 400M/14 (384×384) | 1152 | ~4.5 GB | ~1.8 GB | 98 / 45 | [`google/siglip2-so400m-patch14-384`](https://huggingface.co/google/siglip2-so400m-patch14-384) |

### 3. Dedicated AI Geolocation — [GeoCLIP](https://github.com/VicenteVivan/geo-clip) (MIT License)

- **Runtime & Precision**: `openai/clip-vit-large-patch14` vision backbone (MPS `bfloat16`) + GeoCLIP Random Fourier Features 100K GPS gallery (FP32 cosine & spatial probability scoring)
- **Strict Safeguards**: Runs only on photos still missing a location after EXIF, time interpolation, and folder-based inference, enforcing minimum cosine similarity, 50 km city-level probability (default ≥85%), and folder/day outlier pruning.

| Model | Architecture | GPS Gallery | Download | Est. RAM | Accuracy / Speed | Official Link |
| --- | --- | --- | --- | --- | --- | --- |
| **`GeoCLIP Worldwide`** | CLIP ViT-L/14 + RFF Location Encoder | 100,000 coords | ~1.7 GB | ~1.2 GB | 88 / 84 | [`VicenteVivanco/geoclip-geolocation`](https://huggingface.co/VicenteVivanco/geoclip-geolocation) |

---

## Keyboard Shortcuts (Lightbox)

| Shortcut | Action |
| --- | --- |
| `←` / `→` | Previous / Next photo |
| `Z` / Double-click | Toggle 100% ↔ 250% zoom (with drag panning) |
| `+` / `-` / `0` | Zoom in/out (100%–500%) or reset to fit |
| `F` | Toggle Favorite |
| `1` – `5` | Set 1–5 star rating (`0` to clear) |
| `P` / `X` | Toggle Pick / Reject flag |
| `O` | Reveal original file in macOS Finder |
| `Esc` | Close lightbox |

---

## Configuration & Privacy

- Runtime configuration is created automatically at `~/Library/Application Support/Dasfolio/config.json`.
- A clean, anonymized sample config is provided in [`config.example.json`](config.example.json).
- All indexing, reverse geocoding, Face Re-ID, semantic search, and AI geolocation execute strictly on your Mac — nothing is ever uploaded to external cloud services.

---

## Project Structure

```text
Dasfolio/
├── backend/              # FastAPI, SQLite (WAL+FTS5), indexer, 4-tier geocoder, CoreML/MPS AI, diagnostics & public share
├── frontend/             # React 19 + TypeScript + Vite + Tailwind CSS v4 (Apple Photos style)
├── mobile/               # Expo iOS & Android companion app (Tailscale direct connect, SHA-256 auto backup)
├── cloudflare/           # BYOC Public Link Share Worker + SQLite Durable Object + R2 Cron GC
├── app/                  # Native Swift macOS menu bar app source (Dasfolio.app)
├── scripts/              # App bundler (build_app.sh), installer (install_app.sh), DMG packager (package_dmg.sh)
├── docs/                 # Architecture design doc & UI screenshots
├── config.example.json   # Default/example configuration (zero personal data)
└── README.md             # Multilingual docs (KO / EN / JA)
```

---

## Development & Testing

```bash
# Run full backend unit & integration test suite
backend/.venv/bin/pytest -v backend/tests

# Run frontend Vitest unit tests & production build
cd frontend && npm test -- --run && npm run build

# Run Cloudflare Public Share Worker tests (workerd Vitest)
cd cloudflare/share-worker && npm run typecheck && npm test
```

See [`docs/DESIGN_PLAN.md`](docs/DESIGN_PLAN.md) for the full architecture and design specification.

---

## License

Released under the [MIT License](LICENSE) — Copyright © 2026 Emcalab.
