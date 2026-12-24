# Dasfolio Release QA & Store Readiness Process

이 문서는 Dasfolio(Backend · Web/macOS · Mobile iOS & Android)를 **Apple App Store / Google Play Store**에 배포하기 전 반드시 통과해야 하는 **자동화 QA 게이트 및 심사 체크리스트**를 정의합니다.

---

## 1. 4-Stage Automated QA Gate (`./scripts/run_qa_gate.sh`)

출시 전 아래 4단계 게이트가 **전부 PASS**해야 배포 승인을 진행합니다.

| Gate | 대상 | 도구 | 합격 기준 (Release Blocker) |
| :--- | :--- | :--- | :--- |
| **Gate 1: Unit & Type & Hygiene** | Backend / Web / Mobile | `pytest`, `vitest`, `node --test`, `tsc`, `vite build`, manifest validator | 테스트 실패 0건, TS 에러 0건, 금지 권한/임시 플레이스홀더 0건, 아이콘 규격 통과, PII/시크릿 0건 |
| **Gate 2: Web / WKWebView E2E** | Desktop Web (WebKit) | Playwright (`frontend/e2e/`) | 대시보드·필터(사진/RAW/DNG/동영상)·상세 모달·설정 인앱 `ConfirmDialog` 저장소 해제 전 시나리오 통과, 콘솔 에러 0건, HTTP 5xx 0건 |
| **Gate 3: Mobile E2E (iOS & Android)** | iOS Simulator & Android Emulator | Maestro (`mobile/.maestro/`) | 페어링 화면·QR 스캐너(Android Back 포함)·타임라인·필터·보관함·뷰어·자동 백업 설정 전 플로우 통과, 크래시 0건, 단계별 스크린샷 캡처 |
| **Gate 4: AI QA Verification Review** | 스크린샷 + 로그 + Diff | Cross-Model AI QA Agent | Gate 1~3 결과물(`qa-artifacts/report.md`, 스크린샷, 서버 로그)을 검토해 레이아웃 깨짐·오탈자·빈 화면 오표시·미처리 4xx/5xx가 없는지 최종 판정 |

---

## 2. 실행 방법

### 전체 QA 게이트 실행 (로컬)
```bash
# 1. 기본 Gate 1 (Unit + Build + Android/iOS Store Hygiene Check)
./scripts/run_qa_gate.sh

# 2. Web E2E (Playwright) 포함 실행
./scripts/run_qa_gate.sh --web-e2e

# 3. Mobile E2E (Maestro — iOS Simulator 또는 Android Emulator 실행 상태에서)
./scripts/run_qa_gate.sh --mobile-ios
./scripts/run_qa_gate.sh --mobile-android

# 4. 전체 실행 (Release 전 최종 게이트)
./scripts/run_qa_gate.sh --all
```

### 도구 1회 설치 (macOS 개발 머신)
```bash
# Maestro (iOS + Android 공용 E2E 러너)
curl -Ls "https://get.maestro.mobile.dev" | bash

# Playwright (WebKit 엔진 포함 — macOS WKWebView와 동일 계열)
cd frontend && npm install -D @playwright/test && npx playwright install webkit
```

---

## 3. App Store (iOS) & Google Play (Android) 공개 심사 체크리스트

### 공통 (필수)
- [ ] **Guideline 2.1 / Play App Access (심사관 로그인)**:
  - 셀프호스팅 앱은 심사관이 집 Mac/Tailscale에 접속할 수 없어 빈 페어링 화면만 있으면 즉시 리젝됩니다.
  - **공개 스토어 제출 시**: (A) 공개 HTTPS 데모 서버 + 1단계 심사 계정 제공, 또는 (B) 앱 내 샘플 사진 체험 **데모 모드** 제공, 또는 (C) **비공개(Unlisted) / TestFlight** 채널 선택.
- [ ] **개인정보 처리방침 URL**: 사진/영상·EXIF 메타데이터가 사용자가 지정한 개인 서버로만 전송되며 개발자 서버로 수집되지 않음을 명시.
- [ ] **버전 통일**: `mobile/package.json`, `mobile/app.json` (`version`, `ios.buildNumber`, `android.versionCode`), `mobile/eas.json` (`autoIncrement: true`).

### iOS (App Store)
- [ ] **앱 아이콘**: `1024×1024` 불투명 RGB PNG (알파 채널 없음).
- [ ] **불필요 권한 제거**: `NSMicrophoneUsageDescription` 플레이스홀더 제거 (`expo-camera` `microphonePermission: false`).
- [ ] **Privacy Manifest**: `mobile/app.json`의 `expo.ios.privacyManifests`에 `NSPrivacyAccessedAPITypes` (`UserDefaults`, `FileTimestamp`, `SystemBootTime`, `DiskSpace`) 선언 (`expo prebuild --clean` / EAS Build 시 유실 방지).
- [ ] **생체잠금 탈출 경로**: 기기 잠금/생체인증 미등록 환경에서도 영구 잠금되지 않도록 잠금 화면에 "기기 연결 해제" 버튼 제공.

### Android (Google Play Store)
- [ ] **불필요 권한 차단 (`android.blockedPermissions`)**: `RECORD_AUDIO`, `SYSTEM_ALERT_WINDOW`, `ACCESS_FINE_LOCATION`, `ACCESS_COARSE_LOCATION` 차단.
- [ ] **사진/동영상 권한 선언 (Play Console)**: `READ_MEDIA_IMAGES`, `READ_MEDIA_VIDEO`는 자동 백업(핵심 기능) 사유로 Play Console의 Photo & Video Permissions Declaration 제출.
- [ ] **Android 10~15 `ACCESS_MEDIA_LOCATION` 대응**: 제한적 사진 접근 시 무한 에러 루프 방지 및 설정 이동 안내.
- [ ] **적응형 아이콘**: `android.adaptiveIcon.foregroundImage` + `monochromeImage` 연결 및 512×512 스토어 아이콘 준비.
- [ ] **릴리즈 서명**: `eas.json` production 프로파일(AAB) 또는 Play App Signing 릴리즈 키스토어 사용 (`signingConfigs.debug` 금지).
- [ ] **하드웨어 Back 버튼 & Edge-to-Edge 키보드**: QR 스캐너 오버레이에서 Back 버튼으로 닫기, 모달 입력창 키보드 가림 방지.
