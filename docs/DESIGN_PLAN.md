# Dasfolio — 심화 설계 명세서 (EDD) 및 Phase 1 구현 계획

> **프로젝트 경로**: `./Dasfolio` (예시: `~/Projects/Dasfolio`)  
> **상태**: 1·2차 `/grill-me` 요구사항 인터뷰 완료 · **Codex 교차 리뷰 준비 완료**  
> **핵심 컨셉**: 외장 DAS를 Mac(Apple Silicon)에 연결하면 로컬 인덱스와 즉시 연동·자동 동기화되어 NAS처럼 웹에서 대량 사진·RAW·동영상을 탐색·검색·분류하고, Apple Neural Engine으로 고정밀 로컬 AI(Face Re-ID · SigLIP 2 장면 피처 태그)를 구동하는 로컬 퍼스트 사진 아카이브 앱

---

## 1. 최종 확정된 요구사항 및 설계 결정

| 영역 | 확정 결정 |
| --- | --- |
| **프로젝트 이름** | `Dasfolio` (GitHub · PyPI · npm · App Store 충돌 없음 검증) |
| **앱 실행 & 패키징** | **`Dasfolio.app` macOS 네이티브 앱 기본** — 메뉴바 상주(서버 상태 · 인덱싱 진행률 · 원클릭 「안전 일시정지(DAS 분리 준비)」 · 로그인 시 자동 실행 · 서버 안전 종료). 기본은 **기본 브라우저로 Web UI 열기**, 설정에서 **전용 앱 창(`WKWebView`) 모드**로 전환 가능. 동시에 **CLI/스크립트(`scripts/start.sh`, `dasfolio serve`)** 병행 지원 |
| **지원 미디어 (Phase 1)** | 사진(`JPG`, `PNG`, `WebP`, `HEIC/HEIF`), **모든 주요 RAW**(`ARW`, `CR2`, `CR3`, `NEF`, `NRW`, `DNG`, `RAF`, `ORF`, `RW2` 등), **동영상**(`MP4`, `MOV` 등 메타데이터 + 대표 프레임 썸네일 + HTTP Range 웹 스트리밍 재생) |
| **RAW+JPG 쌍 처리** | 타임라인에서는 1개 항목으로 묶어 표시(`RAW+JPG` 배지 + 펼치기 토글), 별도 **RAW 관리 탭**에서는 모든 RAW 파일을 개별 리스트로 표시(쌍 상태 · 포맷 · 용량 집계) |
| **원본 파일 안전 정책** | **DAS 원본 폴더 완전 읽기 전용(Read-Only)** — 즐겨찾기·별점·Pick/Reject·숨김·태그는 모두 DB에만 기록. 실제 파일 삭제/이동은 **Finder에서 보기**로 직접 수행 |
| **macOS Finder 연동** | 검색·타임라인·디렉토리 트리·앨범·상세 뷰어 어디서든 **현재 폴더 열기(`open`)** · **파일 선택 열기(`open -R`)** 지원 (로컬 요청 + 등록된 DAS 루트 하위 경로만 화이트리스트 검증) |
| **다중 DAS & 볼륨 식별** | **macOS 볼륨 UUID** 기반 자동 식별(`/Volumes/DAS 1` 등으로 마운트명이 바뀌어도 자동 재연결) + 한 DAS에 **복수 루트 폴더 등록** + 시스템/캐시 제외 패턴(`._*`, `.DS_Store`, `.Trashes`, `@eaDir`, `.dasfolio_cache`, `.dasfolio_backup` 등) 기본 적용 + 설정에서 커스텀 제외 폴더 추가 |
| **3계층 하이브리드 저장** | ① **경량 코어 DB** → 기본 Mac 로컬 SSD (10만 장 ≈ ~100MB, DAS 미연결 시에도 검색·태그·앨범·RAW 리스트 편집 가능)<br>② **그리드 소형 썸네일(~400px WebP)** → 기본 Mac 로컬 SSD (설정에서 각 DAS 내부로 전환 가능)<br>③ **대용량 프리뷰 캐시(~1920px RAW/고화질)** → 열람 시 즉시 생성해 기본 **각 DAS 내부**(`.dasfolio_cache/`)에 LRU 용량 상한으로 캐싱 |
| **코어 DB 자동 백업** | DAS 연결 시 변경사항이 있으면(일 1회 또는 인덱싱 완료 시) `<DAS>/.dasfolio_backup/`에 SQLite 온라인 백업(`sqlite3.backup`) 자동 보관(최근 5개 순환) + 설정에서 On/Off 및 즉시 백업/복원 |
| **DAS 연결 자동 업데이트 & 안전 분리** | DAS 마운트 감지 시 ① 온라인 전환 → ② 이전 중단 작업 자동 이어받기 → ③ **자동 증분 재스캔으로 추가·이동·삭제 반영**.<br>분리 전 **「안전 일시정지 (DAS 분리 준비)」** 클릭 시 즉시 작업 중단·WAL 체크포인트·DAS 파일 핸들 해제 후 안전 추출 안내. 예기치 않은 분리 시 `paused_disconnected`로 안전 보존 |
| **초기 인덱싱 UX & 오류 처리** | **실시간 점진 노출 + 최신 파일 우선 처리**(인덱싱 중에도 완료된 최신 사진부터 즉시 갤러리 열람), 손상/실패 파일은 전체 작업을 멈추지 않고 **인덱싱 검사 > 실패 항목**에 격리해 선택 재시도.<br>**하단 상시 상태바(Footer Status Bar)**: 모든 화면 하단에 `진행 중(퍼센티지·프로그레스 바·건수·ETA)` / `일시정지(멈춘 %)` / `✓ 인덱싱 완료(100% · 마지막 동기화 시각)` + 원클릭 일시정지·재개·DAS 안전 분리 버튼을 상시 표시 |
| **파일 지문(해시) 전략** | **고속 부분 해시**(파일 크기 + 앞/중간/끝 64KB 지문)로 대량 RAW·영상 초고속 인덱싱, 이동/중복 후보 충돌 시에만 전체 파일 SHA-256 2차 정밀 검증 |
| **날짜 & 장소 태깅** | **날짜**: EXIF 촬영일시 → 파일명/폴더명 날짜 패턴 → `mtime` 단계적 Fallback(`추정 날짜` 구분 표시)<br>**장소**: 100% 오프라인 한국어 우선 GeoNames 계층 태그(`대한민국 > 시·도 > 시·군·구`, 해외 `국가 > 도시`, 영문 병기 검색) + GPS 없는 카메라 RAW는 같은 날 근접 시간대(±N시간) 사진 GPS로 **시간 추정 위치** 보간 |
| **분류 · 컬링 · 배치 작업** | 자동 태그 + 커스텀 태그 + 수동 앨범 + 스마트 카테고리(저장된 검색 조건) + 즐겨찾기(`♥`) · 별점(`1~5`) · RAW 선별(`Pick/Reject`). **Shift/Cmd 다중 선택 · 날짜 전체 선택** + 하단 일괄 액션바 + 상세 뷰어 단축키(`←/→`, `P`, `X`, `1~5`, `F`, `O`) |
| **독립 2차 AI 큐 (Phase 2)** | 기본 인덱싱과 완전 분리된 독립 중단/재개 AI 큐(특정 폴더/연도 우선 실행, 로컬 썸네일이 있으면 DAS 미연결 시에도 분석 가능):<br>• **고정밀 Face Re-ID (ANE/CoreML)**: 품질 필터 → 5점 랜드마크 정렬 → 다중 대표 얼굴 → 2위 후보 마진 검증 → 동일 사진 내 중복 배제 → 3단계 신뢰도(확정 / 확인 필요 큐 / 미지정)<br>• **SigLIP 2**: 한국어 자연어 장면 검색 + **고신뢰도 임계값 이상만** AI 피처 태그 자동 부착<br>• **GeoCLIP(선택)**: GPS 없는 사진 중 고신뢰도만 추정 위치 제안 |
| **전용 설정 페이지 (`/settings`)** | DB·썸네일·프리뷰·DAS 루트 경로, 백업, 제외 패턴, DAS 연결 자동동기화, 워커/배치/캐시 상한, 날짜/GPS 보간, RAW+JPG 묶기, AI 임계값, 네트워크 바인딩, 앱 창 모드를 **모두 Web UI 설정에서 제어** |
| **외부 접속 확장 (Phase 3 준비)** | 기본 `127.0.0.1` + `auth_mode: "none"`. 향후 외부 접속 시 **단일 소유자 로그인(비밀번호/토큰 + Tailscale·Cloudflare Tunnel 권장) + 앨범 읽기 전용 공유 링크(`share_links`)**로 확장 가능하도록 Phase 1부터 `0.0.0.0` 바인딩 설정, API 미디어 스트리밍, 경로 추상화, 인증 미들웨어 슬롯, 공유 링크 스키마를 준비 |

---

## 2. 시스템 아키텍처

```mermaid
flowchart LR
    App["Dasfolio.app (Swift Menu Bar + Optional WKWebView)"]
    Browser["Web UI (React + TypeScript + Tailwind v4)"]
    subgraph Server["Dasfolio Local Server (Python FastAPI + Uvicorn)"]
        Auth["Auth Middleware Slot (none / owner_token / share_token)"]
        API["REST API + SSE Progress Stream"]
        Mount["macOS Volume UUID Mount Watcher"]
        Worker["Phase 1 Resumable Checkpoint Indexer (Quiesce/Pause)"]
        AIQueue["Phase 2 Independent AI Queue (ANE Face Re-ID / SigLIP 2)"]
        Audit["Integrity Audit & Backup Manager"]
        Finder["macOS Finder Bridge (Localhost + Root Whitelist)"]
    end
    subgraph LocalSSD["Mac Local SSD"]
        Config["Bootstrap config.json"]
        CoreDB["SQLite Core DB (WAL + FTS5 + sqlite-vec)"]
        GridThumb["Grid Thumbnails (~400px WebP, Configurable)"]
    end
    subgraph DAS["External DAS Volume(s)"]
        Originals["Originals: Photos / RAW / Videos (Strict Read-Only)"]
        DasCache["Heavy Preview Cache (.dasfolio_cache/, LRU)"]
        DasBackup["Core DB Snapshots (.dasfolio_backup/, Rotating 5)"]
    end

    App -->|"Start / Quiesce / Stop"| Server
    App -->|"Open Default Browser or WKWebView"| Browser
    Browser <-->|"HTTP JSON / SSE / Range Media"| Auth
    Auth --> API
    API --> CoreDB
    API --> GridThumb
    API --> DasCache
    API --> Originals
    API --> Finder
    Mount -->|"Volume UUID Connect -> Resume & Incremental Sync"| Worker
    Worker -->|"Step Checkpoints"| CoreDB
    Worker --> GridThumb
    Worker -->|"Read-Only"| Originals
    AIQueue -->|"Reads Local Thumbs / Previews"| GridThumb
    AIQueue -->|"Vectors & Tags"| CoreDB
    Audit --> CoreDB
    Audit --> Originals
    Audit -->|"Online SQLite Backup"| DasBackup
```

---

## 3. 상세 데이터베이스 스키마 설계 (SQLite WAL + FTS5 + `sqlite-vec`)

### 3.1 Phase 1 코어 테이블
- `app_settings`: `(key TEXT PRIMARY KEY, value_json TEXT, updated_at TEXT)` — Web UI 설정 페이지의 모든 설정값 저장 (단, DB 경로 자체는 `~/Library/Application Support/Dasfolio/config.json` 부트스트랩 파일에 저장)
- `storages`:
  - `id`, `name`, `volume_uuid`, `volume_name`, `root_rel_path`, `last_mount_path`, `preview_cache_dir`, `thumb_location` (`local`/`das`), `exclude_patterns_json`, `status` (`online`/`offline`), `last_seen_at`, `last_synced_at`, `auto_sync_enabled`
- `media_items`:
  - 식별/경로: `id`, `storage_id`, `rel_path`, `dir_path`, `filename`, `stem`, `ext`, `media_type` (`photo`/`raw`/`video`), `pair_group_id`
  - 지문/상태: `file_size`, `fast_hash`, `full_sha256`, `mtime_ns`, `is_missing`, `index_stage` (`discovered`/`hashed`/`metadata_done`/`thumb_done`/`geocoded`), `index_error`, `retry_count`
  - 시간: `captured_at`, `date_source` (`exif`/`filename`/`folder`/`mtime`), `capture_year`, `capture_month`, `capture_day`
  - 카메라/영상: `camera_make`, `camera_model`, `lens_model`, `focal_length`, `aperture`, `shutter_speed`, `iso`, `width`, `height`, `orientation`, `duration_sec`, `video_codec`
  - 위치: `gps_lat`, `gps_lon`, `gps_source` (`exif`/`inferred_time`/`ai_estimated`), `gps_confidence`, `place_country`, `place_admin1`, `place_admin2`, `place_locality`, `place_display`
  - 캐시: `thumb_rel_path`, `thumb_location`, `preview_rel_path`, `preview_cached_at`
  - 컬링/정리: `favorite` (0/1), `rating` (0~5), `pick_flag` (`none`/`pick`/`reject`), `hidden` (0/1), `created_at`, `updated_at`
  - 핵심 인덱스: `(storage_id, rel_path) UNIQUE`, `(fast_hash, file_size)`, `(captured_at DESC, id DESC)`, `(storage_id, dir_path, stem)`, `(media_type, captured_at DESC)`, `(index_stage)`
- `tags` & `media_tags`:
  - `tags`: `id`, `name`, `normalized_name`, `category` (`date`/`place`/`camera`/`format`/`user`/`person`/`ai_feature`), `parent_id`
  - `media_tags`: `media_id`, `tag_id`, `source`, `confidence`, `created_at` (`PRIMARY KEY (media_id, tag_id, source)`)
- `albums` & `album_items`: 수동 앨범(`id`, `name`, `description`, `cover_media_id`, `sort_order`) 및 매핑
- `smart_categories`: `id`, `name`, `icon`, `filter_json`, `sort_order`
- `index_jobs`: `id`, `job_type` (`full_scan`/`incremental`/`audit`/`ai_face`/`ai_scene`), `storage_id`, `status` (`queued`/`running`/`pausing`/`paused`/`paused_disconnected`/`completed`/`cancelled`), `total_discovered`, `processed_count`, `failed_count`, `started_at`, `updated_at`, `finished_at`
- `media_fts` (SQLite FTS5): `filename`, `dir_path`, `place_display`, `place_aliases_en`, `camera_model`, `lens_model`, `tag_names` 통합 검색

### 3.2 Phase 2 & 3 확장 준비 테이블 (스키마 선반영)
- **Phase 2 AI (`ai_jobs` / Face Re-ID / SigLIP 2)**:
  - `people`: `id`, `name`, `cover_face_id`, `hidden`, `created_at`
  - `face_detections`: `id`, `media_id`, `bbox_x`, `bbox_y`, `bbox_w`, `bbox_h`, `det_score`, `blur_score`, `pose_yaw`, `quality_pass`, `person_id`, `match_state` (`unassigned`/`auto_confirmed`/`needs_review`/`user_confirmed`/`ignored`), `match_score`, `margin_score`
  - `face_prototypes`: `id`, `person_id`, `face_id`, `is_primary`, `added_by` (인물당 다중 대표 얼굴)
  - `face_embeddings` / `scene_embeddings` (`sqlite-vec` 가상 테이블)
- **Phase 3 외부 공유 준비**:
  - `share_links`: `id`, `token_hash`, `album_id`, `expires_at`, `allow_download`, `revoked`

---

## 4. 핵심 엔지니어링 리스크 & 대응 전략 (Codex 리뷰 중점 확인 항목)

1. **SQLite 동시성 & 대량 쓰기 경합**
   - *리스크*: 백그라운드 인덱서가 초당 수백 건을 기록하는 동안 웹 UI 검색/별점 편집 시 `database is locked` 발생 가능.
   - *대응*: WAL 모드 + `busy_timeout = 10000` + **단일 쓰기 직렬화 큐(Single Writer / Batched Commit, 50~200건 단위 트랜잭션)** + 읽기 전용 커넥션 풀 분리.
2. **DAS 안전 분리(Quiesce) & 파일 핸들 누수**
   - *리스크*: `ExifTool` 상주 프로세스나 `rawpy`/`ffmpeg` 서브프로세스가 DAS 파일을 붙잡고 있으면 macOS에서 디스크 추출(Eject)이 거부됨.
   - *대응*: Quiesce 시 ① 워커 큐 즉시 차단 → ② 진행 중 파일 완료 대기(최대 3초 타임아웃 후 서브프로세스 종료) → ③ `ExifTool` 상주 프로세스 명시적 재시작/종료 → ④ SQLite `PRAGMA wal_checkpoint(TRUNCATE)` → ⑤ 상태 `safe_to_eject` 브로드캐스트.
3. **고속 부분 해시 충돌 & 이동 파일 오매칭**
   - *리스크*: 헤더가 동일한 RAW 포맷이나 64KB 이하 작은 파일에서 부분 해시 충돌 가능.
   - *대응*: 192KB 미만 파일은 전체 해시 사용, 대용량 파일은 `file_size + BLAKE2b(first 64KB + mid 64KB + last 64KB)` 사용. 이동 재연결·중복 판정 시 후보가 2개 이상이거나 동일 해시가 감지되면 전체 SHA-256으로 2차 검증.
4. **대량 RAW 썸네일 속도 vs 색감**
   - *리스크*: `rawpy.postprocess()` 풀 디모자이킹은 장당 0.5~2초 소요되어 10만 장 기준 15~50시간 걸림.
   - *대응*: `raw.extract_thumb()`로 카메라 내장 JPEG 프리뷰를 우선 추출(장당 ~5~15ms, 카메라 색감 유지 + 100배 고속), 내장 프리뷰가 없거나 손상된 RAW만 `postprocess(half_size=True, use_camera_wb=True)` 폴백.
5. **macOS Finder 열기 & 경로 트래버설 보안**
   - *리스크*: 추후 `0.0.0.0` 바인딩 시 임의 파일 경로 노출 또는 원격에서 Mac Finder 실행 위험.
   - *대응*: Finder API는 `request.client.host in ("127.0.0.1", "::1")` 엄격 검증 + `os.path.realpath()`가 등록된 `storages` 루트 하위인지 재검증.
6. **오프라인 GeoNames 한국어 행정구역 정확도**
   - *리스크*: 기본 영문 GeoNames 덤프만 쓰면 한국 지명이 로마자(`Gangnam-gu`)로만 나오고 동/읍/면 누락 가능.
   - *대응*: GeoNames `KR.txt` + `cities15000.txt` + `alternateNamesV2`(`ko` 필터)를 빌드 시 경량 오프라인 인덱스(SQLite/압축 바이너리, ~5~10MB)로 전처리해 한국어 우선 계층 태그(`대한민국 > 서울특별시 > 강남구`) + 영문 별칭 검색 동시 지원.
7. **가상 스크롤 타임라인 & 10만+ 건 키셋 페이지네이션**
   - *리스크*: `OFFSET 80000` SQL 쿼리는 대량 데이터에서 급격히 느려짐.
   - *대응*: 타임라인 API는 날짜 버킷 요약(`/api/timeline/buckets` — 연/월별 사진 수로 스크러버 점프 지원) + `(captured_at, id)` **Keyset Pagination** + 프론트엔드 가상 스크롤 그리드 적용.

---

## 5. Phase 1 구현 로드맵 (`Dasfolio`)

> [!NOTE]
> 환경 점검 결과 Homebrew(`/opt/homebrew/bin/brew`)가 설치되어 있으며, 구현 시작 시 `uv`, `node`, `exiftool`, `ffmpeg`를 먼저 설치합니다.

1. **Step 1 — 환경 세팅 & 모노레포 스캐폴딩**: 프로젝트 루트 생성 (`backend/`, `frontend/`, `app/`, `scripts/`, `docs/`), `config.json` 부트스트랩 및 3계층 경로 관리 구현.
2. **Step 2 — DB 레이어(WAL + FTS5) & 오프라인 한국어 GeoNames 엔진**: 스키마 마이그레이션, Single-Writer 배치 커밋, 오프라인 역지오코딩 인덱스 구축 및 테스트.
3. **Step 3 — 중단/재개 인덱서 · Mount Watcher · Quiesce · 자동 백업**: 볼륨 UUID 감지, 고속 부분 해시, RAW/HEIC/동영상(`rawpy`/`pillow-heif`/`ExifTool`/`ffmpeg`), 시간 근접 GPS 보간, RAW+JPG 페어링, SSE 진행률 스트림, 안전 일시정지 구현.
4. **Step 4 — 인덱싱 검사(Audit) · Finder 브릿지 · 검색/앨범/컬링 API**: 누락/고아/이동/중복 검사 및 선택 재시도, Keyset 타임라인, 복합 필터, 다중 배치 편집, 로컬 전용 Finder 열기 API.
5. **Step 5 — Web UI 구축**: 가상 스크롤 타임라인(RAW+JPG 스택 + 날짜 스크러버 + 오프라인 배지), RAW 전용 관리 탭, 디렉토리 트리(현재 폴더 열기), 복합 검색·앨범·스마트 카테고리, 다중 선택 하단 액션바, 상세 뷰어(RAW 프리뷰·영상 재생·EXIF·키보드 단축키), **하단 상시 인덱싱 상태바(완료/진행중/일시정지 + 퍼센티지 프로그레스 바 + 건수·ETA + 안전 분리 버튼)**, 인덱싱 검사 페이지, **전용 설정 페이지(`/settings`)**.
6. **Step 6 — `Dasfolio.app` 네이티브 앱 빌드 · CLI 스크립트 · 통합 검증**: Swift 메뉴바 앱(서버 자동 시작/안전 종료/DAS 분리 준비/브라우저·WKWebView 전환/로그인 시 자동 실행) + `./scripts/build_app.sh` + `./scripts/start.sh` + 실제 샘플(JPG·HEIC·RAW·MP4)로 전 기능 E2E 검증.
