<div align="center">

<img src="frontend/public/icon.png" alt="Dasfolio Icon" width="108" height="108" />

# Dasfolio

**Apple Silicon macOS 向け ローカルファースト DAS 写真・RAW・動画アーカイブマネージャー**

[한국어](README.md) · [English](README.en.md) · **日本語**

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
    <img src="https://img.shields.io/badge/App%20Store-iOS-000000?style=for-the-badge&logo=apple&logoColor=white" alt="App Store (iOS)" />
  </a>
  <a href="https://m.onestore.co.kr/v2/ko-kr/app/0001016430">
    <img src="https://img.shields.io/badge/ONE%20store-Android%20(KR)-FF2E55?style=for-the-badge&logo=android&logoColor=white" alt="ONE store (Android)" />
  </a>
  <a href="https://github.com/Emcalab/Dasfolio/releases/latest">
    <img src="https://img.shields.io/badge/GitHub%20Releases-macOS%20DMG%20%2F%20APK-24292F?style=for-the-badge&logo=github&logoColor=white" alt="GitHub Releases (macOS DMG / Android APK)" />
  </a>
</p>

</div>

---

## 概要

**Dasfolio** は、NAS を使わずに**外付け DAS ストレージ**へ数万〜数十万枚の写真・RAW・動画を保存している Apple Silicon macOS ユーザー向けに設計された、ローカル完結型のアーカイブマネージャーです。

- **DAS 未接続時でも高速検索**: 軽量な SQLite（WAL+FTS5）DB とサムネイルは Mac ローカルに保持し、大容量の原本・高解像度キャッシュ・バックアップは DAS 側へ分離する**3層ストレージ構成**を採用しています。
- **原本は標準で読み取り専用** — 編集内容はカタログに保存します。専用の権限を持つ所有者が選択した場合のみ、原本のバックアップ後に撮影日と地名を JPEG にも書き込みます。
- **中断・再開インデックス ＆ ワンクリック安全取り外し**: 大量ファイルのインデックス処理中でもいつでも一時停止・再開でき、**安全に取り外し**ボタンを押すとタスクの安全停止 → DB チェックポイント＆バックアップ → macOS `diskutil eject` までを一括実行します。
- **Apple Silicon ローカル AI 4種（任意インストール）**: Apple Neural Engine（CoreML）による高精度 **Face Re-ID（InsightFace）**、**選択型ペット（猫・犬）個体別 Re-ID（Apple Vision ＋ DINOv2）**、Metal（MPS）による **多言語シーン検索・自動タグ付け（SigLIP 2）**、GPS 非搭載の古い写真・フィルムスキャン向け **ローカル位置推定（GeoCLIP）** をクラウド送信なしで 100% オフライン実行します。

---

## Dasfolio ならではの独自機能

一般的な写真管理アプリや NAS ギャラリーにはない実践的なアーカイブ機能を備えています。

1. **4段階ハイブリッド位置自動復元（`EXIF → 時刻補間 → フォルダ優先推定 → ローカル GeoCLIP AI`）**
   - **第1段階 `EXIF GPS`**: 外部 API 不要でオフライン逆ジオコーディング（韓国行政区域・全世界 GeoNames 対応）
   - **第2段階 `撮影時刻補間`**: GPS がないカメラ RAW ファイルに、同日 ±2 時間以内のスマホ写真の GPS を自動補間
   - **第3段階 `フォルダベース自動位置推定`（`フォルダ推定`）**: 同一フォルダ・同日の EXIF GPS 多数決（60%以上）および 130 以上の多言語フォルダ名地名辞書から撮影地を自動タグ付け
   - **第4段階 `ローカル GeoCLIP AI 位置推定`（`✦ AI 推定`）**: 上記 3 段階でも位置が特定できない古いデジカメ・フィルムスキャン写真のみを対象に、厳格なしきい値（初期値 85%以上）とフォルダ外れ値除去を経て撮影地域を推定。すべての推定位置には出典バッジが表示され、ワンクリックで個別・一括削除できます。
2. **静的アルバム ＋ 動的スマートカテゴリー（読みやすいカラー条件チップ）**
   - 現在のフィルター結果や選択写真をワンクリックで**新規アルバム作成**または**既存アルバムへ追加**でき、原本に影響せず 3 通りの方法でアルバムから外せます。
   - 別途**スマートフィルター保存**を使えば、検索・年/月・場所・カメラ・レンズ・人物・選別条件を動的カテゴリーとして保存可能。複雑な JSON ではなくカラー条件チップでフィルター内容をひと目で確認できます。
3. **親フォルダ名による自動タグ継承ルール**
   - フォルダ整理のルールをそのままタグへ反映。たとえば「スナップ → `#ス냅사진`」のように親フォルダのキーワードを登録すると、配下の全写真へ自動的にタグが継承されます（macOS APFS の NFD/NFC 正規化対応）。
4. **誤認識を抑えるローカル Face Re-ID ・ グループ（複数人）モード ・ 作業履歴の取り消し（Undo）**
   - 顔品質フィルタリング・マルチプロトタイプ・2位候補マージン・同一写真内相互排他で誤認識を抑制し、境界線上の顔だけを**確認必要**キューへ集約します。
   - サークルや同期など複数人を1つの名前にまとめる場合は**グループ（複数人）モード**を有効にすることで、平均ベクトルの希釈を防ぎつつ集合写真内の複数人同時マッチに対応します。
   - 登録済み人物の**写真枚数順／名前順**切り替え、代表顔提案での**リアルタイム名前オートコンプリート（`↑`/`↓`/`Enter`）**・リスト順序固定、下部ステータスバーでのリアルタイム Re-ID 進捗表示に加え、誤って指定・無視した操作も**作業履歴**タブからワンクリックで取り消せます。
5. **ポート開放不要の期限付き外部リンク共有（BYOC Cloudflare R2 ＋ SQLite DO）**
   - ご自身の Cloudflare 非公開 R2 バケットと Workers（無料枠）を連携し、Mac のポートを一切開放せずに有効期限付き Web ギャラリー（24時間〜30日）と QR コードを共有できます。
   - **原本画質・EXIF 保持**（ローカルフォルダパス非公開）、6〜16桁 PIN 保護（レート制限＋15回永久ロック）、即時失効、15分 Cron GC による自動完全削除に対応しています。
6. **リアルタイム自己診断 ・ マルチタブ SSE 共有 ・ ワンクリック完全 DB バックアップ／復元**
   - ストレージ読み取りロック、プレビューのサムネイルフォールバック、DB 応答・WAL 肥大化（`256MB` 基準）、ワーカー停止を監視し、**対象機能とファイル名**を明示して確認後に無停止復旧を実行します（自動復旧オプション選択可）。
   - Web Locks ＋ BroadcastChannel により**複数タブ間で単一の SSE 接続を共有**し、HTTP/1.1 ソケット枯渇を防ぎます。
   - オンライン `.db` スナップショットを任意のフォルダへ書き出し、Mac 初期化や新規インストール直後でも `.db` ファイルからアルバム・タグ・人物・設定を一括復元できます。
7. **アルバム 4 種ソート ・ 手動カバー（ベストショット）指定 ・ 正規表現検索 ・ 100%〜500% ズーム**
   - アルバム 4 種ソート、インライン名前変更、**アルバム代表写真（ダッシュボードベストショット）の手動ピン留め／解除および写真ごとの「代表写真から除外」**、2列ワイドピッカー＋**正規表現（`.*`）リアルタイム検索**に対応。
   - ホイール／ピンチ／ダブルクリック／`Z` キー拡大とドラッグパン、右端の**年/月タイムラインスクラバー**即時ジャンプ、キーボード操作（`F`・`1〜5`・`P`/`X`・`O`）を完備しています。
8. **選択型ペット（猫・犬）認識 ＆ 個体別 Re-ID（Apple Vision ＋ DINOv2）**
   - 初期設定 OFF の**オプトイン方式**で `🐱 猫（Cat）`・`🐶 犬（Dog）` を個別に選択でき、遠方の野良猫や背景の動物を除外する信頼度・最小サイズフィルターを備えています。
   - macOS ネイティブの **Apple Vision（ANE）** 検出（macOS 14+ 頭部ランドマーク対応）と **DINOv2-with-Registers（Apache 2.0）** 頭部＋全身融合埋め込みを組み合わせ、人物（512次元）と猫・犬（384/768/1024次元）の DB・埋め込み・統合・オートコンプリートを完全に分離します。
   - 既存の **v1.2.0 モバイルアプリとも後方互換**を維持し、アプリ更新なしですぐにペット一覧・提案・確認キューを利用できます。

---

## スクリーンショット

> すべてのスクリーンショットは個人情報を一切含まない合成サンプルデータ（`PhotoDAS 16TB`）を用いて実際の画面から撮影しています。

### 1. ライブラリダッシュボード
代表写真、全メディア・RAW、**4段階の場所タグ内訳（`EXIF・時間・フォルダ・AI`）**、フォーマット比率、整理完成度、年・月別ナビゲーション、スマートカテゴリー、下部のリアルタイムステータスバーを一目で確認できます。

![Dasfolio ダッシュボード](docs/screenshots/dashboard.png)

### 2. 全写真タイムライン ・ 高速フィルター ・ アルバム／スマート保存
日付別グリッドで統合検索、AI 自然言語検索、タイルサイズ調整、`RAW+JPG まとめ表示`、**`⚑ 選別` / `✕ 除外` / `フォルダ推定` / `✦ AI 位置`** バッジを表示し、ツールバーから**アルバムに保存**と**スマートフィルター保存**を即座に実行できます。

![Dasfolio タイムライン](docs/screenshots/timeline.png)

### 3. 静的アルバム ＆ 動的スマートカテゴリー（条件チップ表示）
手動キュレーションの**アルバム**と、新しい写真も自動で集まる**スマートカテゴリー**を一画面で管理。各カテゴリーのフィルター条件がカラーチップで分かりやすく表示されます。

![Dasfolio アルバムとスマートカテゴリー](docs/screenshots/albums-smart.png)

### 4. 詳細インスペクター ・ 100%〜500% ズーム ・ AI 位置メタ ＆ 所属アルバム
ライトボックス拡大・パン、EXIF（カメラ・レンズ・露出）、**`✦ AI 推定（信頼度 93%）` バッジとワンクリック削除**、検出人物アバター、削除可能な**所属アルバム**チップ、タグ編集、**Finder で表示**連携を備えています。

![Dasfolio 詳細インスペクター](docs/screenshots/detail.png)

### 5. ローカル人物 AI — 「この人で合っていますか？」確認キュー
CoreML Face Re-ID で自動確定しきい値にわずかに届かない顔だけを**確認必要**キューへ集約し、代表顔と並べて比較しながらワンクリックで確定または代表顔へ追加できます。

![Dasfolio 人物 AI 確認キュー](docs/screenshots/people-review.png)

### 6. フォルダ自動タグルール ＆ 4段階位置推定パイプライン設定
親フォルダ名自動タグルール、4段階位置推定の優先順位（`EXIF → 時刻補間 → フォルダ位置 → 残り写真の AI 推定`）、Face Re-ID しきい値を直感的に調整し、既存ライブラリへ即時反映できます。

![Dasfolio フォルダタグと位置推定設定](docs/screenshots/settings-location.png)

### 7. ローカル AI 3大モデル管理 ＆ 性能比較アップグレード
顔 Re-ID（**InsightFace**）、シーン検索（**SigLIP 2**）、専用位置推定（**GeoCLIP**）の精度・速度・容量・RAM を並べて比較し、段階別進捗ポップアップとログを見ながらワンクリックで導入・切替できます。

![Dasfolio ローカル AI モデル管理](docs/screenshots/settings-ai.png)

### 8. ポート開放不要の期限付き外部リンク共有（BYOC Cloudflare R2）
ご自身の Cloudflare 非公開 R2・Worker を通じて、原本画質・EXIF を保持したまま 24時間〜30日自動削除リンク・PIN 保護・即時失効を安全に運用できます。

![Dasfolio 外部リンク共有](docs/screenshots/showcase/card_07_public_share.jpg)

### 9. 人物グループモード ・ 並び替え ・ Re-ID 作業履歴ワンクリック取り消し
複数人をまとめたグループラベルの精度低下を防ぎ、写真枚数順／名前順の切り替えや誤操作の即時取り消し（Undo）を行えます。

![Dasfolio 人物グループモードと作業履歴取り消し](docs/screenshots/showcase/card_08_people_group_history.jpg)

### 10. リアルタイム自己診断（Self-Diagnostic）＆ 確認ベース無停止復旧
ストレージロックやプレビューフォールバックを検知すると機能名・ファイル名を明示して確認を求め、アプリを閉じずに安全に復旧します。

![Dasfolio 自己診断と自動復旧](docs/screenshots/showcase/card_09_self_diagnostic.jpg)

### 11. 選択型ペット（猫・犬）認識 ＆ 個体別 Re-ID
猫・犬の検出対象を個別に選択し、Apple Vision（ANE）＋ DINOv2（Apache 2.0）でペットを個体ごとに自動分類。`全体 / 人物 / 🐾 ペット` フィルターで人物と完全に分離して管理できます。

![Dasfolio 選択型ペット認識と個体別 Re-ID](docs/screenshots/showcase/card_10_pet_reid.jpg)

---

## 主な機能

| カテゴリ | 機能詳細 |
| --- | --- |
| **3層 DAS ストレージ** | Mac 側の軽量 SQLite（WAL+FTS5）DB・サムネイル ＋ DAS 側の原本・高解像度キャッシュ・ローテーションバックアップ · 複数フォルダ登録 · 再接続自動検知＆差分同期 |
| **RAW・動画フル対応** | `CR2`, `CR3`, `NEF`, `ARW`, `RAF`, `ORF`, `RW2`, `DNG`, `HEIC`, `JPG`, `PNG`, `MOV`, `MP4` 対応 · `RAW+JPG` 自動ペアリング · RAW 専用ビュー |
| **4段階位置自動復元** | `1. オフライン EXIF 逆ジオコーディング` → `2. ±2時間 時刻補間` → `3. フォルダ GPS 多数決＆130+ 地名辞書` → `4. 厳格なローカル GeoCLIP AI ＋ 外れ値除去` |
| **アルバム ＆ スマートカテゴリー** | フィルター・選択写真の一括アルバム作成／追加 · 原本安全な3経路アルバム除外 · カラー条件チップ付き動的スマートカテゴリー |
| **フォルダ自動タグ継承** | 親フォルダキーワードのルール登録で配下写真へ自動タグ付与（macOS APFS NFD/NFC 正規化対応） |
| **ローカル Face Re-ID（CoreML）** | バックグラウンド自動再識別 · **グループ（複数人）モード** · 枚数順／名前順ソート · **作業履歴＆ワンクリック取り消し** |
| **選択型ペット Re-ID（Vision ＋ DINOv2）** | 初期 OFF オプトイン（`🐱 猫`・`🐶 犬` 個別選択） · 遠方背景除外フィルター · Apple Vision（ANE）＋ DINOv2 個体別 Re-ID · 種別 DB/埋め込み完全分離 · v1.2.0 モバイル互換 |
| **期限付き外部リンク共有（BYOC）** | Mac ポート開放不要の Cloudflare 非公開 R2・Worker 共有 · 原本画質・EXIF 保持 · PIN 保護 · 15分 Cron 自動完全削除 · 即時失効 |
| **自己診断 ＆ 安全復旧** | ストレージロック・プレビュー低下・DB・ワーカーをリアルタイム診断 · 機能／ファイル明示後に確認ベース無停止復旧（自動復旧オプション付） |
| **[モバイルアプリ](docs/MOBILE_CLIENT.md)** | iOS（[App Store](https://apps.apple.com/app/dasfolio/id6852638968)）・Android（[ONE store](https://m.onestore.co.kr/v2/ko-kr/app/0001016430) · [APK](https://github.com/Emcalab/Dasfolio/releases/latest)）から Tailscale HTTPS 経由で Mac ライブラリに接続（`tailscale serve` ＋ 家族向け Node Sharing — [セットアップ・家族招待ガイド (韓国語)](docs/MOBILE_SETUP_GUIDE.md) · [アーキテクチャ](docs/MOBILE_CLIENT.md)）。 |
| **類似写真のグループ化** | 似た写真は代表の1枚と枚数で表示。ビューアでほかのカットを選んで見比べられます。 |
| **地図・フォルダ・タイムライン** | 地図、Tri-state 階層フォルダツリー、**年/月タイムラインスクラバー**で高速探索。撮影日欠落時はファイル名・親フォルダ名から推定。 |
| **シーン検索 ＆ 自動特徴タグ（MPS）** | 多言語 SigLIP 2 自然言語シーン検索と、最小信頼度（初期値 78%）以上のみを付与する厳格な自動タグ付け |
| **中断・再開 ＆ 安全取り外し** | チェックポイント方式の一時停止／再開 · 下部ステータスバー進捗 `%` · ワンクリック停止＋バックアップ＋`diskutil eject` · グレーアイコン＆終了 HUD |
| **インデックス整合性チェック** | 原本欠損、メタデータ更新、重複ファイル、不要キャッシュを検出してクリーンアップ |
| **ネイティブアプリ ＆ CLI** | macOS メニューバー常駐アプリ（`Dasfolio.app`、専用ウィンドウ／ブラウザ選択可）およびターミナル CLI（`dasfolio`）両対応 |

---

## 動作要件 ＆ セットアップ

### 対応環境（System Requirements）

- **対応 OS**: **macOS 13.0（Ventura）以降**（`LSMinimumSystemVersion: 13.0`）
- **対応チップ**: **Apple Silicon 専用（`arm64` — M1 / M2 / M3 / M4 / M5）**  
  *（Intel Mac `x86_64` 非対応 — `arm64` ネイティブビルドおよび CoreML ANE / Metal MPS 加速前提）*
- **推奨メモリ**: 基本インデックス 8 GB 以上 · ローカル AI 3種利用時は **16 GB 以上推奨**
- **必須ツール**: [Homebrew](https://brew.sh/), `uv`（Python 3.12+）, `node`（20+）, `exiftool`, `ffmpeg`

```bash
brew install uv node exiftool ffmpeg
```

### 1. リポジトリのクローンと依存関係のインストール

```bash
git clone https://github.com/Emcalab/Dasfolio.git
cd Dasfolio

# Python 3.12 バックエンド環境の構築
cd backend
uv sync --python 3.12 --python-preference only-managed
cd ..

# フロントエンドのビルド
cd frontend
npm ci
npm run build
cd ..
```

### 2. 起動方法 A — macOS アプリインストール・ローカル DMG 作成（推奨）

```bash
# ビルド ＋ /Applications/Dasfolio.app へインストール ＋ 自動起動（推奨）
./scripts/install_app.sh

# .app バンドルのみビルド (dist/Dasfolio.app)
./scripts/build_app.sh

# ローカル環境向けドラッグ＆ドロップ DMG 作成 (dist/Dasfolio.dmg)
./scripts/package_dmg.sh
```

- 起動すると macOS メニューバーに Dasfolio アイコンが表示され、ローカルサーバーが自動起動してブラウザ（または専用ウィンドウ）で UI が開きます。
- メニューバーから**インデックス状況の確認**、**安全取り外し**、**ログイン時に自動起動**、**サーバーログ表示（ターミナル）** を操作でき、終了時にはアイコンがグレーになり終了進行 HUD を表示して確実に終了します。
- アンインストール時はメニューバーから **Dasfolio を終了** し、`/Applications/Dasfolio.app` をゴミ箱へ移動してください。

### 3. 起動方法 B — スクリプト / CLI から起動

```bash
# ローカル Web UI を起動（デフォルト: http://127.0.0.1:8765）
./scripts/start.sh
```

または CLI コマンドを直接実行できます。

```bash
# サーバー起動
backend/.venv/bin/python -m dasfolio.cli serve --host 127.0.0.1 --port 8765

# 接続中の DAS ルートを差分スキャン
backend/.venv/bin/python -m dasfolio.cli scan

# インデックス整合性チェック
backend/.venv/bin/python -m dasfolio.cli audit

# 作業を安全停止し、DB バックアップ後に DAS を自動取り外し
backend/.venv/bin/python -m dasfolio.cli eject
```

---

## ローカル AI モデル ・ 精度（Precision） ・ モデル更新・切替

Dasfolio は **Face Re-ID の誤認識防止**と**自動タグ付け・位置推定の確率キャリブレーション維持**のため、INT8/INT4 量子化モデルを使わず、**公式オリジナルの重み**を Apple Silicon ハードウェアに最適化して実行します。すべてのモデルは段階別進捗ポップアップとログ付きで**ワンクリック導入・切替・アップグレード**できます。

### 1. Face Re-ID（人物識別）モデル — [InsightFace](https://github.com/deepinsight/insightface) ([Model Zoo](https://github.com/deepinsight/insightface/tree/master/model_zoo))

- **実行バックエンド ＆ Precision**: 公式オリジナル **FP32 `.onnx`** → 実行時に ONNX Runtime **`CoreMLExecutionProvider`** が **Apple Neural Engine（ANE）ネイティブ FP16** へ自動コンパイル・高速化 · 最終 512 次元コサイン類似度・マージン判定は **FP32**
- **モデル切替時のデータ保護**: アップグレードしても既存の**人物名・ユーザー確定済みの顔・代表顔（プロトタイプ）**はすべて保持され、バウンディングボックス IoU マッチングにより新モデルの埋め込みのみを安全に更新します。

| モデル | アーキテクチャ | 次元数 | 容量 | 目安 RAM | 精度 / 速度 | 公式リンク |
| --- | --- | --- | --- | --- | --- | --- |
| `buffalo_s`（軽量） | SCRFD-500MF + MobileFaceNet | 512 | 約 159 MB | 約 0.4 GB | 82 / 95 | [InsightFace Model Zoo](https://github.com/deepinsight/insightface/tree/master/model_zoo) |
| **`buffalo_l`（標準推奨）** | SCRFD-10GF + ArcFace ResNet-50 | 512 | 約 281 MB | 約 0.7 GB | 93 / 78 | [InsightFace Model Zoo](https://github.com/deepinsight/insightface/tree/master/model_zoo) |
| `antelopev2`（超高精度） | SCRFD-10GF + Glint-ResNet100 | 512 | 約 360 MB | 約 1.1 GB | 97 / 58 | [InsightFace Model Zoo](https://github.com/deepinsight/insightface/tree/master/model_zoo) |

### 2. シーン検索 ・ 自動特徴タグモデル — Google SigLIP 2（Hugging Face）

- **実行バックエンド ＆ Precision**: 公式 Hugging Face `.safetensors` 重みを PyTorch **Apple Silicon GPU（Metal / MPS）** 上で **`bfloat16（BF16）` 自動高速化**ロード（CPU・非対応環境では自動で **FP32** フォールバック） · L2 正規化およびシグモイド確率計算は **FP32**

| モデル | アーキテクチャ | 次元数 | 容量 | 目安 RAM（BF16） | 精度 / 速度 | 公式リンク |
| --- | --- | --- | --- | --- | --- | --- |
| **`SigLIP 2 Base-256`（標準推奨）** | ViT-B/16 (256×256 · 多言語 Gemma) | 768 | 約 1.5 GB | 約 0.7 GB | 88 / 86 | [`google/siglip2-base-patch16-256`](https://huggingface.co/google/siglip2-base-patch16-256) |
| `SigLIP 2 Large-384`（高精度） | ViT-L/16 (384×384 · 多言語 Gemma) | 1024 | 約 3.5 GB | 約 1.3 GB | 94 / 62 | [`google/siglip2-large-patch16-384`](https://huggingface.co/google/siglip2-large-patch16-384) |
| `SigLIP 2 SO400M-384`（フラッグシップ） | Shape-Optimized 400M/14 (384×384) | 1152 | 約 4.5 GB | 約 1.8 GB | 98 / 45 | [`google/siglip2-so400m-patch14-384`](https://huggingface.co/google/siglip2-so400m-patch14-384) |

### 3. 専用 AI 位置推定モデル — [GeoCLIP](https://github.com/VicenteVivan/geo-clip)（MIT License）

- **実行バックエンド ＆ Precision**: `openai/clip-vit-large-patch14` ビジョンバックボーン（MPS `bfloat16`）＋ GeoCLIP Random Fourier Features 100K GPS ギャラリー（FP32 コサイン・空間確率計算）
- **安全ガード**: EXIF・時刻補間・フォルダ位置推定を経ても位置が未設定の写真のみを対象に、最小コサイン類似度＋50 km 都市圏確率（初期値 85%以上）＋フォルダ／同日多数決による外れ値除去を適用します。

| モデル | アーキテクチャ | GPS ギャラリー | 容量 | 目安 RAM | 精度 / 速度 | 公式リンク |
| --- | --- | --- | --- | --- | --- | --- |
| **`GeoCLIP Worldwide`** | CLIP ViT-L/14 + RFF Location Encoder | 100,000 座標 | 約 1.7 GB | 約 1.2 GB | 88 / 84 | [`VicenteVivanco/geoclip-geolocation`](https://huggingface.co/VicenteVivanco/geoclip-geolocation) |

---

## キーボードショートカット（詳細ビュー）

| ショートカット | 操作 |
| --- | --- |
| `←` / `→` | 前後の写真へ移動 |
| `Z` / ダブルクリック | 100% ↔ 250% クイック拡大・縮小（ドラッグパン対応） |
| `+` / `-` / `0` | 100%〜500% 段階ズーム・フィットリセット |
| `F` | お気に入り切り替え |
| `1` 〜 `5` | 星評価 1〜5 を設定（`0` で解除） |
| `P` / `X` | 選別（Pick） / 除外（Reject）切り替え |
| `O` | macOS Finder で原本ファイルの場所を開く |
| `Esc` | 詳細ビューを閉じる |

---

## 設定とプライバシー保護

- 実際の設定ファイルは Mac ローカルの `~/Library/Application Support/Dasfolio/config.json` に自動生成されます。
- リポジトリには個人情報を一切含まないサンプル設定 [`config.example.json`](config.example.json) を同梱しています。
- 画像解析・逆ジオコーディング・顔識別・シーン検索・AI 位置推定はすべてローカル端末内で完結し、外部クラウドへの送信は一切行いません。

---

## プロジェクト構成

```text
Dasfolio/
├── backend/              # FastAPI, SQLite (WAL+FTS5), インデクサー, 4段階ジオコーダー, CoreML/MPS AI, 自己診断・外部共有
├── frontend/             # React 19 + TypeScript + Vite + Tailwind CSS v4 (Apple Photos スタイル)
├── mobile/               # Expo ベース iOS・Android コンパニオンアプリ (Tailscale 直結, SHA-256 自動バックアップ)
├── cloudflare/           # BYOC 外部リンク共有 Cloudflare Worker + SQLite Durable Object + R2 Cron GC
├── app/                  # macOS ネイティブ Swift メニューバーアプリソース (Dasfolio.app)
├── scripts/              # アプリビルド (build_app.sh), インストール (install_app.sh), DMG作成 (package_dmg.sh)
├── docs/                 # アーキテクチャ設計書 ＆ UI スクリーンショット
├── config.example.json   # デフォルト／サンプル設定（個人情報なし）
└── README.md             # 多言語ドキュメント (한국어 / English / 日本語)
```

---

## 開発とテスト

```bash
# バックエンド単体・統合テスト一括実行
backend/.venv/bin/pytest -v backend/tests

# フロントエンド単体テスト（Vitest）＆ プロダクションビルド
cd frontend && npm test -- --run && npm run build

# Cloudflare 外部リンク共有 Worker テスト（workerd Vitest）
cd cloudflare/share-worker && npm run typecheck && npm test
```

詳細な設計仕様については [`docs/DESIGN_PLAN.md`](docs/DESIGN_PLAN.md) をご参照ください。

---

## ライセンス

本プロジェクトは [MIT License](LICENSE) の下で公開されています — Copyright © 2026 Emcalab.
