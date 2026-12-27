# Dasfolio 개인정보 처리방침 / Privacy Policy

**최종 업데이트 / Last Updated:** 2026-12-26  
**앱 이름 / App Name:** Dasfolio (`com.emcalab.dasfolio`)  
**개발자 / Developer:** Emcalab  
**문의 / Support:** https://github.com/Emcalab/Dasfolio/issues

---

## 한국어 (Korean)

### 1. 핵심 원칙 (로컬 우선 · 개발자 서버 미수집)
**Dasfolio**는 사용자가 직접 운영하는 개인 Mac 및 외장 저장장치(DAS)와 연결하여 사진·RAW·동영상을 열람하고 백업하는 **셀프호스팅(Self-Hosted) 클라이언트 앱**입니다.
- **개발자(Emcalab)는 사용자의 사진, 동영상, 위치 정보, 인물 데이터, 계정 정보 등 어떠한 개인정보도 외부 서버로 수집·저장·전송·판매하지 않습니다.**
- 모든 미디어 파일과 메타데이터는 **사용자가 직접 지정한 본인(또는 승인된 가족)의 Mac Dasfolio 서버**로만 암호화(HTTPS / Tailscale)되어 전송됩니다.
- 앱 내 제3자 광고 SDK, 행동 분석 트래커, 데이터 브로커 연동은 전혀 포함하지 않습니다.

### 2. 기기 권한 사용 목적
Dasfolio는 핵심 기능 제공을 위해서만 아래 권한을 요청합니다.
- **사진 보관함 (`Photos` / `Media Library`)**: 기기의 사진·동영상을 사용자가 지정한 개인 DAS 폴더로 자동 백업하고, 백업 완료 여부를 타임라인에 표시하거나 선택한 사진을 기기에 저장하기 위해 사용합니다.
- **카메라 (`Camera`)**: 사용자의 Mac Dasfolio 앱에 표시되는 일회용 페어링 QR 코드를 스캔하기 위해서만 사용합니다. 사진 촬영이나 녹음(마이크)은 하지 않습니다.
- **Face ID / 생체인증 (`Face ID` / `Biometrics`)**: 앱 잠금 해제 및 기기 내 암호화 저장소(Keychain / Keystore)의 인증 토큰 보호를 위해 기기 내부에서만 사용합니다. 생체 정보는 외부로 전송되지 않습니다.
- **로컬 네트워크 / 인터넷**: 사용자가 지정한 개인 Mac Dasfolio 서버와의 암호화 통신 및 지도 타일(OpenFreeMap) 표시에 사용합니다.

### 3. 데모 모드 (Demo Mode)
서버 없이 앱을 체험할 수 있는 **데모 모드**는 앱 내부에 내장된 샘플 데이터만 사용하며, 기기의 사진이나 개인정보에 접근하거나 네트워크로 데이터를 전송하지 않습니다.

### 4. 데이터 보관 및 삭제
- 기기 내 인증 토큰 및 로컬 백업 기록(SQLite)은 앱 내 **`기기 연결 해제(로그아웃)`** 또는 앱 삭제 시 즉시 완전히 삭제됩니다.
- Mac DAS에 백업된 원본 파일은 사용자가 직접 소유·관리하며, 언제든 Mac에서 직접 삭제할 수 있습니다.

### 5. 문의
개인정보 보호 관련 문의는 [GitHub Issues](https://github.com/Emcalab/Dasfolio/issues)로 남겨 주시기 바랍니다.

---

## English

### 1. Core Principle (Local-First · Zero Developer Data Collection)
**Dasfolio** is a **self-hosted companion client** that connects exclusively to a personal Mac and external DAS storage operated by the user.
- **The developer (Emcalab) does not collect, store, transmit, share, or sell any personal data, photos, videos, location data, or biometric information.**
- All media files and metadata are transmitted solely over encrypted HTTPS (e.g., Tailscale) directly between the user's device and the user's own Mac Dasfolio server.
- Dasfolio contains **no third-party advertising SDKs, analytics trackers, or cross-app tracking (`NSPrivacyTracking: false`)**.

### 2. Device Permissions
Dasfolio requests device permissions strictly for core functionality:
- **Photo Library**: To automatically back up photos and videos to the user's designated DAS folder, show backed-up badges in the timeline, and save selected media back to the device library.
- **Camera**: Used solely to scan the one-time pairing QR code displayed by the user's Mac Dasfolio app. No audio/microphone access is requested.
- **Face ID / Biometrics**: Used exclusively on-device to unlock the app and protect locally stored session credentials. Biometric data never leaves the device.
- **Network**: Used to communicate with the user's designated personal Dasfolio server and load public map tiles (OpenFreeMap).

### 3. Demo Mode
The built-in **Demo Mode** uses bundled offline sample data only and does not access user photos or transmit any data over the network.

### 4. Data Retention & Deletion
- Local session tokens and backup ledger caches are immediately wiped when signing out / disconnecting the device or uninstalling the app.
- Backed-up files reside exclusively on the user's own DAS storage under the user's full control.

### 5. Contact
For privacy inquiries, please contact us via [GitHub Issues](https://github.com/Emcalab/Dasfolio/issues).
