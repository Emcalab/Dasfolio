<div align="center">

<img src="frontend/public/icon.png" alt="Dasfolio Icon" width="108" height="108" />

# Dasfolio

**Apple Silicon macOS를 위한 로컬 우선 DAS 사진 · RAW · 동영상 아카이브 매니저**

**한국어** · [English](README.en.md) · [日本語](README.ja.md)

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
    <img src="https://img.shields.io/badge/App%20Store-iOS%20%EB%8B%A4%EC%9A%B4%EB%A1%9C%EB%93%9C-000000?style=for-the-badge&logo=apple&logoColor=white" alt="Download on the App Store (iOS)" />
  </a>
  <a href="https://m.onestore.co.kr/v2/ko-kr/app/0001016430">
    <img src="https://img.shields.io/badge/ONE%20store-Android%20%EB%8B%A4%EC%9A%B4%EB%A1%9C%EB%93%9C-FF2E55?style=for-the-badge&logo=android&logoColor=white" alt="Download on ONE store (Android)" />
  </a>
  <a href="https://github.com/Emcalab/Dasfolio/releases/latest">
    <img src="https://img.shields.io/badge/GitHub%20Releases-macOS%20DMG%20%2F%20APK-24292F?style=for-the-badge&logo=github&logoColor=white" alt="GitHub Releases (macOS DMG / Android APK)" />
  </a>
</p>

</div>

---

## 소개

**Dasfolio**는 NAS 없이 **외장 DAS 스토리지**에 수십만 장의 사진·RAW·동영상을 보관하는 사용자를 위해 설계된 Apple Silicon macOS 전용 로컬 우선 아카이브 매니저입니다.

- **DAS가 연결되지 않아도 검색 가능**: 가벼운 SQLite(WAL+FTS5) DB와 썸네일은 Mac 로컬에 저장하고, 대용량 원본과 고해상도 캐시·백업은 DAS에 분리 보관하는 **3계층 스토리지 구조**를 사용합니다.
- **원본은 기본 읽기 전용** — 편집 내용은 Dasfolio에 저장합니다. 별도 권한을 받은 소유자가 직접 선택하면 원본을 백업한 뒤 JPEG에도 촬영일과 장소명을 기록합니다.
- **중단·재개 인덱싱 & 원클릭 안전 분리**: 대용량 아카이브 인덱싱 중 언제든 일시정지 후 이어서 작업할 수 있으며, `안전 분리` 클릭 한 번으로 진행 중인 작업 정지 → DB 체크포인트 및 백업 → macOS `diskutil eject` 자동 분리까지 안전하게 처리합니다.
- **Apple Silicon 로컬 AI 3종 (선택 설치)**: Apple Neural Engine(CoreML) 기반 고정밀 **얼굴 Re-ID(InsightFace)**, Metal(MPS) 기반 **장면 검색·자동 태깅(SigLIP 2)**, 그리고 GPS 없는 옛날 사진·필름 스캔용 **로컬 위치 추정(GeoCLIP)**을 클라우드 전송 없이 100% 온디바이스로 실행합니다.

---

## Dasfolio만의 차별화 기능

기존 사진 관리 앱이나 NAS 포토 앱에서 찾아보기 어려운 실전 아카이브 기능들을 기본 내장했습니다.

1. **4단계 하이브리드 위치 자동 복원 (`EXIF → 시간 보간 → 폴더 우선 추론 → GeoCLIP AI`)**
   - **1순위 `EXIF GPS`**: 내장 GPS 좌표를 오프라인 한국 행정구역(시/도·시/군/구) 및 전 세계 GeoNames로 변환
   - **2순위 `시간 근접 보간`**: GPS가 없는 카메라 RAW 파일은 같은 날 ±2시간 이내 스마트폰 사진의 GPS를 자동 보간
   - **3순위 `폴더 기반 자동 위치` (`폴더추정`)**: 같은 폴더·같은 날짜 GPS 다수결 합의(60%+)와 130+ 한국어·영문 지명 사전으로 폴더명(`2025_교토_가을스냅` 등)에서 위치를 자동 태깅
   - **4순위 `로컬 GeoCLIP AI 추정` (`✦ AI 추정`)**: 위 3단계로도 위치가 없는 옛날 디지털카메라·필름 스캔 사진만 엄격 임계값(기본 85%+)과 폴더 아웃라이어 정제를 거쳐 AI가 촬영 지역을 추정합니다. 모든 추정 위치에는 출처 배지가 표시되며, 원클릭으로 개별/일괄 삭제할 수 있습니다.
2. **정적 앨범 + 동적 스마트 카테고리 (한글 조건 칩)**
   - 필터링 결과 전체나 선택 사진을 한 번에 **새 앨범으로 생성**하거나 **기존 앨범에 추가**할 수 있고, 원본 파일에 영향 없이 앨범에서만 3가지 경로로 간편하게 뺄 수 있습니다.
   - 별도로 **`스마트 필터 저장`**을 사용하면 현재 검색·연/월·장소·카메라·렌즈·인물·선별 조건이 동적 카테고리로 저장되어 새 사진이 들어와도 자동 수집됩니다. 어떤 필터로 만든 카테고리인지 복잡한 JSON 대신 **`2025년` `장소: 일본` `즐겨찾기` `AI 추정 위치`** 같은 컬러 한글 칩으로 한눈에 확인합니다.
3. **상위 폴더명 자동 태그 상속 규칙**
   - 폴더 정리 습관을 그대로 태그로 활용합니다. 예를 들어 `스냅 → #스냅사진`, `필름 → #필름스캔` 규칙을 등록하면 상위 폴더 경로에 해당 키워드가 포함된 모든 하위 사진에 태그가 자동 상속됩니다.
4. **오매칭을 억제하는 로컬 Face Re-ID & "이 사람이 맞나요?" 검토 큐**
   - 얼굴 품질 게이팅 → 다중 프로토타입 매칭 → 2위 후보 마진 체크 → 동일 사진 내 상호 배타성으로 오탐을 최소화하고, 경계선의 애매한 얼굴만 **`확인 필요`** 큐에 모아 `맞음` / `대표추가` 원클릭으로 정확도를 높입니다.
5. **100%~500% 라이트박스 줌·팬 & 고속 선별(Pick/Reject)**
   - 휠/핀치/더블클릭/`Z` 키 확대와 드래그 패닝으로 RAW/사진 초점을 정밀 확인하고, 키보드 단축키만으로 즐겨찾기(`F`), 별점(`1~5`), 선별/제외(`P`/`X`), Finder 열기(`O`)를 처리합니다.

---

## 화면 미리보기

### 데스크톱 앱 (macOS · Web)

#### 1. 라이브러리 대시보드 · 외장하드 읽기 전용 보관함
대표 사진, 전체 미디어/RAW, **4단계 장소 태깅 내역(`EXIF · 시간 · 폴더 · AI`)**, 포맷 비율, 분류 완성도, 연도·월별 탐색 및 실시간 DAS 상태바를 한눈에 확인합니다.

![Dasfolio 대시보드](docs/screenshots/showcase/card_01_dashboard.jpg)

#### 2. 전체 사진 타임라인 · RAW + ProRAW(.DNG) 통합 필터
DSLR RAW와 아이폰 ProRAW(`.DNG`), 사진·동영상 다중 선택 필터, `RAW+JPG 묶기`, `비슷한 사진 묶기`, 최신순/오래된순 정렬을 지원합니다.

![Dasfolio 사진 타임라인](docs/screenshots/showcase/card_02_timeline.jpg)

#### 3. 폴더 구조 그대로 앨범 · 폴더별 보기 & 스마트 필터
외장하드의 기존 폴더 구성을 그대로 앨범에 연동해 **전체 보기 ↔ 폴더별 보기**로 탐색하며, `AND / OR` 스마트 필터로 동적 카테고리를 저장합니다.

![Dasfolio 폴더별 앨범 보기](docs/screenshots/showcase/card_03_album_folder_view.jpg)

#### 4. 상세 뷰어 · EXIF · 카메라/렌즈 메타데이터 & 고속 선별
고해상도 프리뷰, 카메라·렌즈·노출·GPS 원본 정보, 즐겨찾기(`F`)·별점(`1~5`)·선별(`P`/`X`)·Finder 바로 열기(`O`)를 제공합니다.

![Dasfolio 상세 뷰어 및 EXIF](docs/screenshots/showcase/card_04_detail_exif.jpg)

#### 5. 촬영지 지도 & 3D 지구본
EXIF GPS · 시간 보간 · 폴더 기반 위치 추정으로 국내외 출사 기록을 **깃발 · 사진 · 히트맵 마커**와 3D 지구본에서 탐색합니다.

![Dasfolio 촬영지 지도](docs/screenshots/showcase/card_05_map_travel.jpg)

#### 6. 로컬 AI 인물 인식 & 정밀 Re-ID (Apple Silicon)
클라우드 전송 없이 Apple Neural Engine(CoreML)에서 얼굴을 자동 군집화하고, 대표 얼굴 지정 한 번으로 전체 보관함 인물을 정밀 재식별합니다.

![Dasfolio 로컬 AI 인물 및 Re-ID](docs/screenshots/showcase/card_06_people_ai_reid.jpg)

---

### 모바일 앱 (iOS & Android)

<p align="center">
  <img src="docs/screenshots/showcase/mobile_01_timeline_backup.jpg" width="19%" alt="모바일 타임라인 및 백업 배지" />
  <img src="docs/screenshots/showcase/mobile_02_albums_folders.jpg" width="19%" alt="모바일 폴더별 앨범" />
  <img src="docs/screenshots/showcase/mobile_03_viewer_exif.jpg" width="19%" alt="모바일 3-슬롯 뷰어 및 EXIF" />
  <img src="docs/screenshots/showcase/mobile_04_auto_backup.jpg" width="19%" alt="모바일 자동 사진 백업" />
  <img src="docs/screenshots/showcase/mobile_05_map_privacy.jpg" width="19%" alt="모바일 여행 지도 및 보안 직결" />
</p>

- **스토어 다운로드**: [iOS — Apple App Store](https://apps.apple.com/app/dasfolio/id6852638968) · [Android — ONE store](https://m.onestore.co.kr/v2/ko-kr/app/0001016430) · [Android APK — GitHub Releases](https://github.com/Emcalab/Dasfolio/releases/latest) *(macOS 데스크톱 서버 연동 전용, 서버 없이 체험 가능한 데모 모드 포함)*
- **전체 DAS 중복 방지 자동 백업**: 외장하드 전체 SHA-256 해시를 대조해 이미 백업된 사진은 건너뛰고 새 사진만 Wi-Fi 전용으로 안전 미러링하며, 타임라인에 **초록색 백업 완료 배지**를 표시합니다.
- **3-슬롯 물리 스와이프 뷰어 & Tailscale 3-Factor QR 연결**: 외부 클라우드 구독료 없이 개인 Mac DAS에 E2E 암호화로 직결됩니다.

---

## 핵심 기능 요약

| 영역 | 기능 설명 |
| --- | --- |
| **3계층 DAS 스토리지** | `로컬(Mac)` 경량 DB·썸네일 + `DAS` 원본·고해상도 캐시·자동 로테이션 백업 · 다중 폴더 선택 · 재연결 자동 감지 및 증분 동기화 |
| **RAW & 동영상 지원** | `CR2`, `CR3`, `NEF`, `ARW`, `RAF`, `ORF`, `RW2`, `DNG`, `HEIC`, `JPG`, `PNG`, `MOV`, `MP4` 지원 · `RAW+JPG` 자동 페어링 · 전용 RAW 보관함 |
| **4단계 위치 자동 복원** | `1순위 EXIF 오프라인 역지오코딩` → `2순위 ±2h 시간 보간` → `3순위 폴더 GPS 다수결 & 130+ 폴더명 사전` → `4순위 로컬 GeoCLIP AI 추정(엄격 임계값 + 폴더 아웃라이어 정제)` |
| **앨범 & 스마트 카테고리** | 필터/선택 결과 일괄 앨범 생성·추가 · 원본 안전 앨범 제거(3경로) · 동적 스마트 필터 저장 및 한글 조건 칩 시각화 |
| **폴더명 자동 태그 상속** | 상위 폴더 키워드 규칙 등록 시 모든 하위 폴더 사진에 자동 태그 상속 (macOS APFS NFD/NFC 유니코드 정규화 지원) |
| **로컬 Face Re-ID (CoreML)** | 대표 얼굴을 등록하면 백그라운드에서 같은 인물을 찾습니다. 진행률을 확인하며 다음 인물을 바로 정리할 수 있습니다. |
| **[모바일 앱](docs/MOBILE_CLIENT.md)** | iOS·Android에서 Mac 보관함에 연결 · 사진과 영상은 탭 한 번으로 전체 화면 · 촬영일과 장소명 일괄 수정 |
| **유사 사진 묶음** | 비슷한 사진은 대표 한 장과 묶음 개수로 표시 · 뷰어에서 다른 컷을 골라 비교 |
| **지도·폴더·타임라인** | 지도와 폴더 트리로 탐색 · 촬영일이 없으면 파일명과 직속 폴더명에서 날짜 추정 · 날짜 미상은 맨 뒤로 |
| **장면 검색 & 피처 태그 (MPS)** | SigLIP 2 다국어(한국어) 자연어 장면 검색 및 최소 신뢰도(기본 78%) 이상만 반영하는 엄격한 자동 피처 태깅 |
| **중단·재개 & 안전 분리** | 체크포인트 기반 일시정지/재개 · 하단 상태바 실시간 `%` · 원클릭 작업 정지 + DB 백업 + `diskutil eject` · 회색 아이콘 & 종료 HUD |
| **인덱싱 무결성 검사** | 원본 누락, 메타데이터 변경, 중복 파일, 고아 캐시 스캔 및 일괄 복구 |
| **네이티브 앱 & CLI** | macOS 메뉴바 네이티브 앱(`Dasfolio.app`, 내장 창/브라우저 선택) 및 터미널 CLI(`dasfolio`) 듀얼 지원 |

---

## 시스템 요구사항 & 시작하기

### 지원 환경 (System Requirements)

- **지원 OS**: **macOS 13.0 (Ventura) 이상** (`LSMinimumSystemVersion: 13.0`)
- **지원 칩셋**: **Apple Silicon 전용 (`arm64` — M1 / M2 / M3 / M4 / M5)**  
  *(Intel Mac `x86_64` 미지원 — `arm64` 네이티브 빌드 및 CoreML ANE / Metal MPS 가속 기반)*
- **권장 메모리**: 기본 인덱싱 8 GB 이상 · 로컬 AI 3종(얼굴·장면·위치) 사용 시 **16 GB 이상 권장**
- **필수 도구**: [Homebrew](https://brew.sh/), `uv` (Python 3.12+), `node` (20+), `exiftool`, `ffmpeg`

```bash
brew install uv node exiftool ffmpeg
```

### 1. 저장소 클론 및 의존성 설치

```bash
git clone https://github.com/Emcalab/Dasfolio.git
cd Dasfolio

# 백엔드 Python 환경 구성 (Python 3.12)
cd backend
uv sync --python 3.12 --python-preference only-managed
cd ..

# 프론트엔드 빌드
cd frontend
npm ci
npm run build
cd ..
```

### 2. 실행 방법 A — macOS 앱 설치 · 로컬 DMG 생성 (권장)

```bash
# 빌드 + /Applications/Dasfolio.app 자동 설치 + 실행 (권장)
./scripts/install_app.sh

# 앱 번들만 빌드 (dist/Dasfolio.app)
./scripts/build_app.sh

# 현재 Mac용 드래그 앤 드롭 DMG 생성 (dist/Dasfolio.dmg)
./scripts/package_dmg.sh
```

- 실행 시 macOS 상단 메뉴바에 Dasfolio 아이콘이 표시되며 로컬 서버가 자동으로 시작되고 브라우저(또는 전용 내장 창)로 UI가 열립니다.
- 메뉴바에서 **인덱싱 상태 확인**, **안전 분리**, **로그인 시 자동 실행**, **서버 로그 보기(터미널)** 를 제어할 수 있으며, 종료 시 메뉴바 아이콘이 회색으로 바뀌고 실시간 종료 HUD가 표시된 뒤 안전하게 종료됩니다.
- 제거 시 메뉴바에서 **Dasfolio 종료** 후 `/Applications/Dasfolio.app`을 휴지통으로 옮기면 됩니다.

### 3. 실행 방법 B — 스크립트 / CLI로 실행

```bash
# 웹 서버 바로 실행 (기본 주소: http://127.0.0.1:8765)
./scripts/start.sh
```

또는 백엔드 CLI 명령을 직접 실행할 수 있습니다.

```bash
# 서버 실행
backend/.venv/bin/python -m dasfolio.cli serve --host 127.0.0.1 --port 8765

# 등록된 DAS 전체 증분 스캔
backend/.venv/bin/python -m dasfolio.cli scan

# 라이브러리 무결성 검사
backend/.venv/bin/python -m dasfolio.cli audit

# 작업 안전 정지 및 DAS 자동 분리
backend/.venv/bin/python -m dasfolio.cli eject
```

---

## 로컬 AI 모델 · 정밀도(Precision) · 교체 지원

Dasfolio는 **얼굴 Re-ID의 오탐 최소화**와 **자동 태깅·위치 추정의 확률 보정(Calibration) 유지**를 위해 INT8/INT4 저비트 양자화 모델을 사용하지 않고, **공식 원본 가중치**를 Apple Silicon 하드웨어에 최적화해 실행합니다. 모든 모델은 설정 화면에서 **단계별 설치 진행 팝업·상세 로그 확인** 및 **성능 비교 후 원클릭 교체·업그레이드**를 지원합니다.

### 1. 얼굴 Re-ID 모델 — [InsightFace](https://github.com/deepinsight/insightface) ([Model Zoo](https://github.com/deepinsight/insightface/tree/master/model_zoo))

- **실행 백엔드 & 정밀도**: 공식 원본 **FP32 `.onnx`** → 실행 시 `onnxruntime` **`CoreMLExecutionProvider`** 가 **Apple Neural Engine(ANE) 네이티브 FP16**으로 자동 컴파일·가속 · 최종 512차원 코사인 유사도·마진 판정은 **FP32**
- **모델 교체 시 보존**: 모델을 업그레이드해도 기존 **인물 이름 · 사용자 확정 얼굴 · 대표 얼굴(프로토타입)** 은 유지되며, 바운딩박스 IoU 매칭으로 새 모델의 임베딩만 안전하게 갱신됩니다.

| 모델 | 아키텍처 | 차원 | 다운로드 | 예상 RAM | 정확도 / 속도 | 공식 링크 |
| --- | --- | --- | --- | --- | --- | --- |
| `buffalo_s` (경량) | SCRFD-500MF + MobileFaceNet | 512 | ~159 MB | ~0.4 GB | 82 / 95 | [InsightFace Model Zoo](https://github.com/deepinsight/insightface/tree/master/model_zoo) |
| **`buffalo_l` (기본 권장)** | SCRFD-10GF + ArcFace ResNet-50 | 512 | ~281 MB | ~0.7 GB | 93 / 78 | [InsightFace Model Zoo](https://github.com/deepinsight/insightface/tree/master/model_zoo) |
| `antelopev2` (초고정밀) | SCRFD-10GF + Glint-ResNet100 | 512 | ~360 MB | ~1.1 GB | 97 / 58 | [InsightFace Model Zoo](https://github.com/deepinsight/insightface/tree/master/model_zoo) |

### 2. 장면 검색 · AI 피처 태그 모델 — Google SigLIP 2 (Hugging Face)

- **실행 백엔드 & 정밀도**: 공식 원본 `.safetensors` 가중치를 PyTorch **Apple Silicon GPU(Metal / MPS)** 에서 **`bfloat16 (BF16)` 자동 가속**으로 적재 (구형 macOS/CPU 환경은 자동 **FP32** 폴백) · 임베딩 L2 정규화 및 시그모이드 확률 계산은 **FP32**

| 모델 | 아키텍처 | 차원 | 다운로드 | 예상 RAM (BF16) | 정확도 / 속도 | 공식 링크 |
| --- | --- | --- | --- | --- | --- | --- |
| **`SigLIP 2 Base-256` (기본 권장)** | ViT-B/16 (256×256 · Gemma 다국어) | 768 | ~1.5 GB | ~0.7 GB | 88 / 86 | [`google/siglip2-base-patch16-256`](https://huggingface.co/google/siglip2-base-patch16-256) |
| `SigLIP 2 Large-384` (고정밀) | ViT-L/16 (384×384 · Gemma 다국어) | 1024 | ~3.5 GB | ~1.3 GB | 94 / 62 | [`google/siglip2-large-patch16-384`](https://huggingface.co/google/siglip2-large-patch16-384) |
| `SigLIP 2 SO400M-384` (플래그십) | Shape-Optimized 400M/14 (384×384) | 1152 | ~4.5 GB | ~1.8 GB | 98 / 45 | [`google/siglip2-so400m-patch14-384`](https://huggingface.co/google/siglip2-so400m-patch14-384) |

### 3. 전용 AI 위치 추정 모델 — [GeoCLIP](https://github.com/VicenteVivan/geo-clip) (MIT License)

- **실행 백엔드 & 정밀도**: `openai/clip-vit-large-patch14` 비전 백본(MPS `bfloat16` 가속) + GeoCLIP Random Fourier Features 100K GPS 갤러리(FP32 코사인·확률 매칭)
- **안전 장치**: EXIF · 시간 보간 · 폴더 기반 위치 추정이 모두 끝난 뒤에도 위치가 없는 사진만 대상으로 실행되며, 최소 코사인 유사도 + 50 km 반경 신뢰도(기본 85%+) + 폴더/날짜 다수결 아웃라이어 정제를 통과한 결과만 `✦ AI 추정` 배지로 기록합니다.

| 모델 | 아키텍처 | GPS 갤러리 | 다운로드 | 예상 RAM | 정확도 / 속도 | 공식 링크 |
| --- | --- | --- | --- | --- | --- | --- |
| **`GeoCLIP Worldwide`** | CLIP ViT-L/14 + RFF Location Encoder | 100,000 좌표 | ~1.7 GB | ~1.2 GB | 88 / 84 | [`VicenteVivanco/geoclip-geolocation`](https://huggingface.co/VicenteVivanco/geoclip-geolocation) |

---

## 키보드 단축키 (상세 보기)

| 단축키 | 동작 |
| --- | --- |
| `←` / `→` | 이전 / 다음 사진 이동 |
| `Z` / 더블클릭 | 100% ↔ 250% 빠른 확대/축소 전환 (드래그 팬 지원) |
| `+` / `-` / `0` | 100% ~ 500% 단계별 확대 · 축소 · 맞춤 초기화 |
| `F` | 즐겨찾기 토글 |
| `1` ~ `5` | 별점 1~5점 지정 (`0`으로 해제) |
| `P` / `X` | 선별(Pick) / 제외(Reject) 토글 |
| `O` | macOS Finder에서 원본 파일 위치 열기 |
| `Esc` | 상세 보기 닫기 |

---

## 설정 및 개인정보 보호

- 실제 설정 파일은 사용자 Mac 로컬의 `~/Library/Application Support/Dasfolio/config.json`에 자동 생성됩니다.
- 저장소에는 개인 경로가 전혀 포함되지 않은 예시 설정 파일 [`config.example.json`](config.example.json)이 함께 제공됩니다.
- 모든 이미지 분석, 메타데이터 색인, 오프라인 지오코딩, 얼굴 Re-ID, 위치 추정은 100% 로컬 기기 내에서 동작하며 외부 서버로 사진이나 메타데이터를 전송하지 않습니다.

---

## 프로젝트 구조

```text
Dasfolio/
├── backend/              # FastAPI, SQLite(WAL+FTS5), 인덱서, 4단계 지오코더, CoreML/MPS AI 워커
├── frontend/             # React 19 + TypeScript + Vite + Tailwind CSS v4 (Apple Photos 스타일)
├── app/                  # macOS 네이티브 Swift 메뉴바 앱 소스 (Dasfolio.app)
├── scripts/              # 앱 빌드(build_app.sh), 설치(install_app.sh), DMG 패키징(package_dmg.sh), 실행(start.sh)
├── docs/                 # 아키텍처 설계 문서 및 UI 스크린샷
├── config.example.json   # 기본/예시 설정 파일 (개인정보 없음)
└── README.md             # 한국어 / English / 日本語 문서
```

---

## 개발 및 테스트

```bash
# 백엔드 단위 · 통합 테스트 전체 실행 (28개)
backend/.venv/bin/pytest -v backend/tests

# 프론트엔드 단위 테스트(Vitest, 17개) 및 프로덕션 빌드
cd frontend && npm test && npm run build
```

자세한 아키텍처 및 설계 문서는 [`docs/DESIGN_PLAN.md`](docs/DESIGN_PLAN.md)를 참고하세요.

---

## 라이선스

이 프로젝트는 [MIT License](LICENSE)로 배포됩니다 — Copyright © 2026 Emcalab.
