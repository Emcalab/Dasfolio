import Cocoa
import CoreImage
import Darwin
import WebKit

struct BootstrapConfig: Decodable {
    let host: String?
    let port: Int?
    let app_window_mode: String?
    let auto_open_browser: Bool?
}

struct IndexerStatusPayload: Decodable {
    let state: String?
    let stage_label: String?
    let percent: Double?
    let total_library_items: Int?
}

/// Compact native dark mini-terminal HUD displaying live shutdown / restart progress.
final class ShutdownHUDController {
    private var panel: NSPanel?
    private var titleLabel: NSTextField?
    private var logView: NSTextView?
    private var spinner: NSProgressIndicator?
    private var logLines: [String] = []

    func show(title: String, initialLine: String) {
        DispatchQueue.main.async {
            if self.panel == nil {
                self.buildPanel()
            }
            self.logLines = [initialLine]
            self.titleLabel?.stringValue = title
            self.renderLogs()
            self.spinner?.startAnimation(nil)
            self.panel?.center()
            self.panel?.orderFrontRegardless()
        }
    }

    func appendLog(_ line: String) {
        DispatchQueue.main.async {
            self.logLines.append(line)
            self.renderLogs()
        }
    }

    func finish(title: String, finalLine: String) {
        DispatchQueue.main.async {
            self.titleLabel?.stringValue = title
            self.logLines.append(finalLine)
            self.renderLogs()
            self.spinner?.stopAnimation(nil)
            self.spinner?.isHidden = true
        }
    }

    func close() {
        DispatchQueue.main.async {
            self.spinner?.stopAnimation(nil)
            self.panel?.orderOut(nil)
            self.panel = nil
            self.titleLabel = nil
            self.logView = nil
            self.spinner = nil
        }
    }

    private func renderLogs() {
        guard let lv = logView else { return }
        let text = logLines.joined(separator: "\n")
        lv.string = text
        lv.scrollToEndOfDocument(nil)
    }

    private func buildPanel() {
        let width: CGFloat = 420
        let height: CGFloat = 184
        let rect = NSRect(x: 0, y: 0, width: width, height: height)

        let p = NSPanel(
            contentRect: rect,
            styleMask: [.titled, .fullSizeContentView, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        p.isFloatingPanel = true
        p.level = .floating
        p.titleVisibility = .hidden
        p.titlebarAppearsTransparent = true
        p.isMovableByWindowBackground = true
        p.backgroundColor = NSColor(red: 0.08, green: 0.09, blue: 0.12, alpha: 0.96)
        p.isOpaque = false
        p.hasShadow = true
        p.collectionBehavior = [.canJoinAllSpaces, .transient]

        let root = NSView(frame: rect)
        root.wantsLayer = true
        root.layer?.backgroundColor = NSColor(red: 0.08, green: 0.09, blue: 0.12, alpha: 0.96).cgColor
        root.layer?.cornerRadius = 12
        root.layer?.borderWidth = 1
        root.layer?.borderColor = NSColor(white: 1.0, alpha: 0.12).cgColor
        p.contentView = root

        let spin = NSProgressIndicator(frame: NSRect(x: 18, y: height - 38, width: 16, height: 16))
        spin.style = .spinning
        spin.controlSize = .small
        spin.isIndeterminate = true
        spin.appearance = NSAppearance(named: .darkAqua)
        root.addSubview(spin)

        let title = NSTextField(labelWithString: "Dasfolio 종료 중...")
        title.frame = NSRect(x: 42, y: height - 40, width: width - 60, height: 20)
        title.font = NSFont.systemFont(ofSize: 13, weight: .semibold)
        title.textColor = NSColor(white: 0.95, alpha: 1.0)
        root.addSubview(title)

        let scroll = NSScrollView(frame: NSRect(x: 16, y: 16, width: width - 32, height: height - 68))
        scroll.hasVerticalScroller = false
        scroll.drawsBackground = true
        scroll.backgroundColor = NSColor(red: 0.05, green: 0.06, blue: 0.08, alpha: 1.0)
        scroll.wantsLayer = true
        scroll.layer?.cornerRadius = 8
        scroll.layer?.borderWidth = 1
        scroll.layer?.borderColor = NSColor(white: 1.0, alpha: 0.08).cgColor

        let tv = NSTextView(frame: scroll.bounds)
        tv.isEditable = false
        tv.isSelectable = false
        tv.drawsBackground = false
        tv.font = NSFont.monospacedSystemFont(ofSize: 11.5, weight: .regular)
        tv.textColor = NSColor(red: 0.78, green: 0.84, blue: 0.93, alpha: 1.0)
        tv.textContainerInset = NSSize(width: 8, height: 8)
        scroll.documentView = tv
        root.addSubview(scroll)

        self.panel = p
        self.titleLabel = title
        self.logView = tv
        self.spinner = spin
    }
}

final class DasfolioAppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, NSToolbarDelegate, WKUIDelegate {
    private static let toolbarReloadID = NSToolbarItem.Identifier("dasfolio.reload")
    private static let toolbarHardReloadID = NSToolbarItem.Identifier("dasfolio.hardReload")
    private static let toolbarOpenBrowserID = NSToolbarItem.Identifier("dasfolio.openBrowser")
    private var statusItem: NSStatusItem!
    private var statusMenu: NSMenu!
    private var statusMenuItem: NSMenuItem!
    private var loginToggleItem: NSMenuItem!
    private var activeMenuBarImage: NSImage?
    private var grayMenuBarImage: NSImage?

    private var serverProcess: Process?
    private var pollTimer: Timer?
    private var webWindow: NSWindow?
    private var webView: WKWebView?
    private var hasOpenedInitialUI = false
    private var isShuttingDown = false
    private var isRestarting = false
    private var isBootstrapping = false
    private let shutdownHUD = ShutdownHUDController()

    private var appSupportDir: URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Application Support/Dasfolio", isDirectory: true)
    }

    private var bundledBackendURL: URL? {
        guard let url = Bundle.main.resourceURL?.appendingPathComponent("backend", isDirectory: true),
              FileManager.default.fileExists(atPath: url.appendingPathComponent("dasfolio/__init__.py").path) else {
            return nil
        }
        return url
    }

    private var bundledFrontendDistURL: URL? {
        guard let url = Bundle.main.resourceURL?.appendingPathComponent("frontend/dist", isDirectory: true),
              FileManager.default.fileExists(atPath: url.appendingPathComponent("index.html").path) else {
            return nil
        }
        return url
    }

    private var devRepoRoot: String? {
        let fm = FileManager.default
        if let envRoot = ProcessInfo.processInfo.environment["DASFOLIO_ROOT"],
           fm.isExecutableFile(atPath: "\(envRoot)/backend/.venv/bin/python") {
            return envRoot
        }
        if let infoPath = Bundle.main.object(forInfoDictionaryKey: "DasfolioProjectRoot") as? String,
           !infoPath.isEmpty,
           fm.isExecutableFile(atPath: "\(infoPath)/backend/.venv/bin/python") {
            return infoPath
        }
        return nil
    }

    private var backendInstanceId: String = UUID().uuidString

    private var managedRuntimeDir: URL {
        appSupportDir.appendingPathComponent("runtime", isDirectory: true)
    }

    private var managedVenvPythonPath: String {
        managedRuntimeDir.appendingPathComponent("venv/bin/python").path
    }

    private var managedStampPath: URL {
        managedRuntimeDir.appendingPathComponent(".bundle_version")
    }

    private var bundleVersionStamp: String {
        let shortVer = (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String) ?? "0.2.1"
        let buildVer = (Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String) ?? "1"
        let lockHash = (Bundle.main.object(forInfoDictionaryKey: "DasfolioLockHash") as? String) ?? "nolock"
        return "\(shortVer)-\(buildVer)-\(lockHash)"
    }

    private var configPath: URL {
        let home = FileManager.default.homeDirectoryForCurrentUser
        return home.appendingPathComponent("Library/Application Support/Dasfolio/config.json")
    }

    private var serverLogPath: URL {
        let home = FileManager.default.homeDirectoryForCurrentUser
        return home.appendingPathComponent("Library/Logs/Dasfolio/server.log")
    }

    private var launchAgentURL: URL {
        let home = FileManager.default.homeDirectoryForCurrentUser
        return home.appendingPathComponent("Library/LaunchAgents/com.dasfolio.app.plist")
    }

    private func loadConfig() -> (host: String, port: Int, windowMode: String, autoOpen: Bool) {
        if let data = try? Data(contentsOf: configPath),
           let cfg = try? JSONDecoder().decode(BootstrapConfig.self, from: data) {
            let h = (cfg.host == "0.0.0.0" || cfg.host == nil) ? "127.0.0.1" : cfg.host!
            return (h, cfg.port ?? 8765, cfg.app_window_mode ?? "browser", cfg.auto_open_browser ?? true)
        }
        return ("127.0.0.1", 8765, "browser", true)
    }

    private func baseURLString() -> String {
        let cfg = loadConfig()
        return "http://\(cfg.host):\(cfg.port)"
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        setupMainMenu()
        setupMenuBar()
        startBackendServer()
        startStatusPolling()
        refreshStatus()
    }

    /// Standard macOS Edit / View / Window key equivalents (⌘R, ⌘⇧R, ⌘C/V/X/A/Z, ⌘W) for the WKWebView window.
    private func setupMainMenu() {
        let mainMenu = NSMenu()

        // App menu
        let appMenuItem = NSMenuItem()
        let appMenu = NSMenu()
        let quitItem = NSMenuItem(title: "Dasfolio 종료", action: #selector(quitApp), keyEquivalent: "q")
        quitItem.target = self
        appMenu.addItem(quitItem)
        appMenuItem.submenu = appMenu
        mainMenu.addItem(appMenuItem)

        // Edit menu (enables ⌘C, ⌘V, ⌘X, ⌘A, ⌘Z inside WKWebView inputs)
        let editMenuItem = NSMenuItem()
        let editMenu = NSMenu(title: "편집")
        editMenu.addItem(NSMenuItem(title: "실행 취소", action: Selector(("undo:")), keyEquivalent: "z"))
        let redoItem = NSMenuItem(title: "다시 실행", action: Selector(("redo:")), keyEquivalent: "Z")
        redoItem.keyEquivalentModifierMask = [.command, .shift]
        editMenu.addItem(redoItem)
        editMenu.addItem(.separator())
        editMenu.addItem(NSMenuItem(title: "오려두기", action: #selector(NSText.cut(_:)), keyEquivalent: "x"))
        editMenu.addItem(NSMenuItem(title: "복사", action: #selector(NSText.copy(_:)), keyEquivalent: "c"))
        editMenu.addItem(NSMenuItem(title: "붙여넣기", action: #selector(NSText.paste(_:)), keyEquivalent: "v"))
        editMenu.addItem(NSMenuItem(title: "모두 선택", action: #selector(NSResponder.selectAll(_:)), keyEquivalent: "a"))
        editMenuItem.submenu = editMenu
        mainMenu.addItem(editMenuItem)

        // View menu (⌘R reload, ⌘⇧R hard reload from origin, ⌘O open in default browser)
        let viewMenuItem = NSMenuItem()
        let viewMenu = NSMenu(title: "보기")
        let reloadItem = NSMenuItem(title: "새로고침", action: #selector(reloadAppWindow), keyEquivalent: "r")
        reloadItem.target = self
        viewMenu.addItem(reloadItem)

        let hardReloadItem = NSMenuItem(title: "강력 새로고침 (캐시 무시)", action: #selector(hardReloadAppWindow), keyEquivalent: "r")
        hardReloadItem.keyEquivalentModifierMask = [.command, .shift]
        hardReloadItem.target = self
        viewMenu.addItem(hardReloadItem)

        viewMenu.addItem(.separator())

        let browserItem = NSMenuItem(title: "기본 브라우저로 열기", action: #selector(openInBrowser), keyEquivalent: "o")
        browserItem.target = self
        viewMenu.addItem(browserItem)
        viewMenuItem.submenu = viewMenu
        mainMenu.addItem(viewMenuItem)

        // Window menu (⌘W close, ⌘M minimize)
        let windowMenuItem = NSMenuItem()
        let windowMenu = NSMenu(title: "윈도우")
        windowMenu.addItem(NSMenuItem(title: "창 닫기", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w"))
        windowMenu.addItem(NSMenuItem(title: "최소화", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m"))
        windowMenuItem.submenu = windowMenu
        mainMenu.addItem(windowMenuItem)

        NSApp.mainMenu = mainMenu
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !isShuttingDown {
            openPreferredUI()
        }
        return true
    }

    /// Graceful, non-blocking shutdown with immediate gray menu bar icon + live Shutdown HUD.
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if isShuttingDown {
            return .terminateLater
        }
        isShuttingDown = true
        pollTimer?.invalidate()
        pollTimer = nil

        // 1. Immediately switch menu bar icon to gray & update menu state on main thread
        setMenuBarGrayedOut(true, tooltip: "Dasfolio — 안전 종료 중...")
        statusMenuItem.title = "Dasfolio 종료 중..."
        setMenuItemsEnabled(false)
        webWindow?.close()

        shutdownHUD.show(
            title: "Dasfolio 안전 종료 중...",
            initialLine: "› [1/4] SSE 연결 · AI 워커 · 인덱서 안전 정지 요청 중..."
        )

        // 2. Run shutdown steps asynchronously so UI stays responsive and never hangs
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self = self else {
                DispatchQueue.main.async {
                    NSApp.reply(toApplicationShouldTerminate: true)
                }
                return
            }

            self.stopBackendServerAsync(progress: { line in
                self.shutdownHUD.appendLog(line)
            })

            self.shutdownHUD.finish(
                title: "Dasfolio 종료 완료",
                finalLine: "✓ [4/4] 모든 리소스 정리 완료 — 앱을 종료합니다."
            )

            // Brief pause so user clearly sees completion before HUD closes
            Thread.sleep(forTimeInterval: 0.35)
            self.shutdownHUD.close()

            DispatchQueue.main.async {
                NSApp.reply(toApplicationShouldTerminate: true)
            }
        }

        return .terminateLater
    }

    func applicationWillTerminate(_ notification: Notification) {
        // Safety fallback if terminated unexpectedly without going through applicationShouldTerminate
        if let proc = serverProcess, proc.isRunning {
            proc.terminate()
        }
    }

    private func makeGrayscaleIcon(from source: NSImage) -> NSImage {
        guard let tiff = source.tiffRepresentation,
              let ciInput = CIImage(data: tiff),
              let filter = CIFilter(name: "CIColorControls") else {
            let fallback = source.copy() as! NSImage
            fallback.isTemplate = true
            return fallback
        }
        filter.setValue(ciInput, forKey: kCIInputImageKey)
        filter.setValue(0.0, forKey: kCIInputSaturationKey)
        filter.setValue(0.04, forKey: kCIInputBrightnessKey)
        filter.setValue(0.85, forKey: kCIInputContrastKey)

        guard let output = filter.outputImage else {
            let fallback = source.copy() as! NSImage
            fallback.isTemplate = true
            return fallback
        }
        let ctx = CIContext(options: nil)
        guard let cgImg = ctx.createCGImage(output, from: output.extent) else {
            let fallback = source.copy() as! NSImage
            fallback.isTemplate = true
            return fallback
        }

        let gray = NSImage(cgImage: cgImg, size: NSSize(width: 18, height: 18))
        gray.isTemplate = false
        return gray
    }

    private func setMenuBarGrayedOut(_ grayed: Bool, tooltip: String? = nil) {
        DispatchQueue.main.async {
            guard let btn = self.statusItem?.button else { return }
            if grayed {
                btn.image = self.grayMenuBarImage ?? self.activeMenuBarImage
                btn.alphaValue = 0.55
                btn.toolTip = tooltip ?? "Dasfolio — 종료 중..."
            } else {
                btn.image = self.activeMenuBarImage
                btn.alphaValue = 1.0
                btn.toolTip = tooltip ?? "Dasfolio — Local DAS Photo & RAW Archive"
            }
        }
    }

    private func setMenuItemsEnabled(_ enabled: Bool) {
        for item in statusMenu.items {
            if item === statusMenuItem || item.isSeparatorItem {
                continue
            }
            item.isEnabled = enabled
        }
    }

    private func setupMenuBar() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let btn = statusItem.button {
            if let iconURL = Bundle.main.url(forResource: "MenuBarIcon", withExtension: "png"),
               let img = NSImage(contentsOf: iconURL) {
                img.size = NSSize(width: 18, height: 18)
                img.isTemplate = false
                activeMenuBarImage = img
                grayMenuBarImage = makeGrayscaleIcon(from: img)
                btn.image = img
            } else if let sym = NSImage(systemSymbolName: "photo.stack.fill", accessibilityDescription: "Dasfolio") {
                activeMenuBarImage = sym
                grayMenuBarImage = sym
                btn.image = sym
            }
            btn.toolTip = "Dasfolio — Local DAS Photo & RAW Archive"
        }

        let menu = NSMenu()
        menu.autoenablesItems = false
        statusMenuItem = NSMenuItem(title: "Dasfolio 시작 중...", action: nil, keyEquivalent: "")
        statusMenuItem.isEnabled = false
        menu.addItem(statusMenuItem)
        menu.addItem(.separator())

        let openBrowserItem = NSMenuItem(title: "Dasfolio 열기 (기본 브라우저)", action: #selector(openInBrowser), keyEquivalent: "o")
        openBrowserItem.target = self
        menu.addItem(openBrowserItem)

        let openWindowItem = NSMenuItem(title: "전용 앱 창으로 열기 (WKWebView)", action: #selector(openInAppWindow), keyEquivalent: "w")
        openWindowItem.target = self
        menu.addItem(openWindowItem)

        menu.addItem(.separator())

        let safeEjectAndDetachItem = NSMenuItem(title: "DAS 안전 분리 + 자동 디스크 추출", action: #selector(triggerSafeEjectAndDetach), keyEquivalent: "e")
        safeEjectAndDetachItem.target = self
        menu.addItem(safeEjectAndDetachItem)

        let safePauseItem = NSMenuItem(title: "DAS 안전 일시정지 (준비만)", action: #selector(triggerSafePauseOnly), keyEquivalent: "")
        safePauseItem.target = self
        menu.addItem(safePauseItem)

        let syncNowItem = NSMenuItem(title: "지금 증분 동기화", action: #selector(triggerSyncNow), keyEquivalent: "r")
        syncNowItem.target = self
        menu.addItem(syncNowItem)

        menu.addItem(.separator())

        loginToggleItem = NSMenuItem(title: "로그인 시 자동 실행", action: #selector(toggleLaunchAtLogin), keyEquivalent: "")
        loginToggleItem.target = self
        loginToggleItem.state = FileManager.default.fileExists(atPath: launchAgentURL.path) ? .on : .off
        menu.addItem(loginToggleItem)

        let restartItem = NSMenuItem(title: "서버 재시작", action: #selector(restartServer), keyEquivalent: "")
        restartItem.target = self
        menu.addItem(restartItem)

        let logsItem = NSMenuItem(title: "서버 로그 보기 (터미널)", action: #selector(openServerLogsInTerminal), keyEquivalent: "l")
        logsItem.target = self
        menu.addItem(logsItem)

        menu.addItem(.separator())

        let quitItem = NSMenuItem(title: "Dasfolio 종료", action: #selector(quitApp), keyEquivalent: "q")
        quitItem.target = self
        menu.addItem(quitItem)

        statusMenu = menu
        statusItem.menu = menu
    }

    private func startStatusPolling() {
        pollTimer?.invalidate()
        pollTimer = Timer.scheduledTimer(withTimeInterval: 1.5, repeats: true) { [weak self] _ in
            self?.refreshStatus()
        }
    }

    private func findExecutable(named name: String, extraCandidates: [String] = []) -> String? {
        let fm = FileManager.default
        let home = fm.homeDirectoryForCurrentUser.path
        let candidates = extraCandidates + [
            "/opt/homebrew/bin/\(name)",
            "/usr/local/bin/\(name)",
            "\(home)/.local/bin/\(name)",
            "\(home)/.cargo/bin/\(name)",
            "/usr/bin/\(name)",
        ]
        for path in candidates where fm.isExecutableFile(atPath: path) {
            return path
        }
        return nil
    }

    private func startBackendServer() {
        if let proc = serverProcess, proc.isRunning {
            return
        }
        if isBootstrapping {
            return
        }

        // 1. Developer workspace mode (instant launch using repo's backend/.venv)
        if let root = devRepoRoot {
            launchBackendProcess(
                pythonPath: "\(root)/backend/.venv/bin/python",
                workingDir: URL(fileURLWithPath: "\(root)/backend"),
                frontendDist: "\(root)/frontend/dist",
                extraPythonPath: nil
            )
            return
        }

        // 2. Standalone bundled .app mode (DMG install on any Apple Silicon Mac)
        guard let backendURL = bundledBackendURL, let frontendURL = bundledFrontendDistURL else {
            DispatchQueue.main.async {
                self.statusMenuItem.title = "오류: 백엔드 리소스를 찾을 수 없음"
            }
            return
        }

        let fm = FileManager.default
        let stamped = (try? String(contentsOf: managedStampPath, encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines)
        if fm.isExecutableFile(atPath: managedVenvPythonPath), stamped == bundleVersionStamp {
            launchBackendProcess(
                pythonPath: managedVenvPythonPath,
                workingDir: backendURL,
                frontendDist: frontendURL.path,
                extraPythonPath: backendURL.path
            )
            return
        }

        bootstrapStandaloneRuntime(backendURL: backendURL, frontendURL: frontendURL)
    }

    private func bootstrapStandaloneRuntime(backendURL: URL, frontendURL: URL) {
        isBootstrapping = true
        DispatchQueue.main.async {
            self.statusMenuItem.title = "초기 Python 런타임 구성 중..."
            self.shutdownHUD.show(
                title: "Dasfolio 초기 환경 구성 중...",
                initialLine: "› [1/3] Apple Silicon Python 3.12 런타임 준비 중 (최초 1회)..."
            )
        }

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self = self else { return }
            let fm = FileManager.default
            let projectDir = self.managedRuntimeDir.appendingPathComponent("project", isDirectory: true)
            let venvDir = self.managedRuntimeDir.appendingPathComponent("venv", isDirectory: true)

            do {
                try fm.createDirectory(at: projectDir, withIntermediateDirectories: true)
                for fname in ["pyproject.toml", "uv.lock"] {
                    let src = backendURL.appendingPathComponent(fname)
                    let dst = projectDir.appendingPathComponent(fname)
                    if fm.fileExists(atPath: dst.path) {
                        try fm.removeItem(at: dst)
                    }
                    if fm.fileExists(atPath: src.path) {
                        try fm.copyItem(at: src, to: dst)
                    }
                }
            } catch {
                self.failBootstrap("런타임 디렉터리 준비 실패: \(error.localizedDescription)")
                return
            }

            if let uvPath = self.findExecutable(named: "uv") {
                self.shutdownHUD.appendLog("› [2/3] uv로 Python 3.12 및 백엔드 패키지 설치 중...")
                let proc = Process()
                proc.executableURL = URL(fileURLWithPath: uvPath)
                proc.arguments = [
                    "sync",
                    "--frozen",
                    "--no-install-project",
                    "--python", "3.12",
                    "--python-preference", "only-managed",
                ]
                proc.currentDirectoryURL = projectDir
                var env = ProcessInfo.processInfo.environment
                let existingPath = env["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin"
                env["PATH"] = "/opt/homebrew/bin:/usr/local/bin:\(existingPath)"
                env["UV_PROJECT_ENVIRONMENT"] = venvDir.path
                proc.environment = env

                let logHandle = self.openServerLogHandle()
                if let h = logHandle {
                    proc.standardOutput = h
                    proc.standardError = h
                }
                defer {
                    try? logHandle?.close()
                }
                do {
                    try proc.run()
                    proc.waitUntilExit()
                } catch {
                    self.failBootstrap("uv 실행 실패: \(error.localizedDescription)")
                    return
                }
                if proc.terminationStatus != 0 || !fm.isExecutableFile(atPath: self.managedVenvPythonPath) {
                    self.failBootstrap("패키지 설치 실패 (메뉴바 → 서버 로그 보기를 확인해 주세요)")
                    return
                }
            } else {
                self.failBootstrap(
                    "초기 실행에 uv가 필요합니다.\n터미널에서 아래 명령을 실행한 뒤 Dasfolio를 다시 열어 주세요:\n\nbrew install uv ffmpeg exiftool"
                )
                return
            }

            try? self.bundleVersionStamp.write(to: self.managedStampPath, atomically: true, encoding: .utf8)
            self.shutdownHUD.finish(
                title: "초기 환경 구성 완료",
                finalLine: "› [3/3] ✓ Dasfolio 로컬 서버를 시작합니다..."
            )
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) {
                self.shutdownHUD.close()
                self.isBootstrapping = false
                self.launchBackendProcess(
                    pythonPath: self.managedVenvPythonPath,
                    workingDir: backendURL,
                    frontendDist: frontendURL.path,
                    extraPythonPath: backendURL.path
                )
            }
        }
    }

    private func failBootstrap(_ message: String) {
        DispatchQueue.main.async {
            self.isBootstrapping = false
            self.shutdownHUD.close()
            self.statusMenuItem.title = "오류: 초기 런타임 구성 필요"
            let alert = NSAlert()
            alert.alertStyle = .warning
            alert.messageText = "Dasfolio 초기 환경 구성 안내"
            alert.informativeText = message
            alert.addButton(withTitle: "명령어 복사")
            alert.addButton(withTitle: "닫기")
            let resp = alert.runModal()
            if resp == .alertFirstButtonReturn {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString("brew install uv ffmpeg exiftool", forType: .string)
            }
        }
    }

    private func openServerLogHandle() -> FileHandle? {
        let logDir = serverLogPath.deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: logDir, withIntermediateDirectories: true)
        if !FileManager.default.fileExists(atPath: serverLogPath.path) {
            FileManager.default.createFile(atPath: serverLogPath.path, contents: nil)
        }
        if let handle = try? FileHandle(forWritingTo: serverLogPath) {
            handle.seekToEndOfFile()
            return handle
        }
        return nil
    }

    private func launchBackendProcess(
        pythonPath: String,
        workingDir: URL,
        frontendDist: String,
        extraPythonPath: String?
    ) {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: pythonPath)
        proc.arguments = ["-m", "dasfolio.cli", "serve"]
        proc.currentDirectoryURL = workingDir

        var env = ProcessInfo.processInfo.environment
        let existingPath = env["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin"
        env["PATH"] = "/opt/homebrew/bin:/usr/local/bin:\(existingPath)"
        env["DASFOLIO_FRONTEND_DIST"] = frontendDist
        if let helperURL = Bundle.main.executableURL?.deletingLastPathComponent().appendingPathComponent("DasfolioPetVision"),
           FileManager.default.isExecutableFile(atPath: helperURL.path) {
            env["DASFOLIO_PET_VISION_BIN"] = helperURL.path
        }
        backendInstanceId = UUID().uuidString
        env["DASFOLIO_INSTANCE_ID"] = backendInstanceId
        if let pyPath = extraPythonPath {
            if let existing = env["PYTHONPATH"], !existing.isEmpty {
                env["PYTHONPATH"] = "\(pyPath):\(existing)"
            } else {
                env["PYTHONPATH"] = pyPath
            }
        }
        env["PYTHONUNBUFFERED"] = "1"
        proc.environment = env

        if let handle = openServerLogHandle() {
            proc.standardOutput = handle
            proc.standardError = handle
        }

        do {
            try proc.run()
            serverProcess = proc
        } catch {
            DispatchQueue.main.async {
                self.statusMenuItem.title = "서버 실행 실패: \(error.localizedDescription)"
            }
        }
    }

    /// Runs off the main thread: closes SSE streams & checkpoints DB, sends SIGTERM, escalates to SIGKILL only after full grace window.
    private func stopBackendServerAsync(progress: (String) -> Void) {
        // Never send prepare-shutdown to an externally managed backend that this app did not spawn;
        // otherwise it would permanently quiesce that surviving server without terminating it.
        guard let proc = serverProcess, proc.isRunning else {
            progress("› [2/4] 이 앱이 실행한 로컬 백엔드 없음 (외부 서버 유지)")
            progress("› [3/4] 실행 중인 로컬 백엔드 프로세스 없음")
            serverProcess = nil
            return
        }

        // Step 1-2: Ask backend to close SSE streams, stop AI/indexer workers, and checkpoint SQLite WAL
        let sem = DispatchSemaphore(value: 0)
        var preparedSummary = "서버 응답 없음 (이미 종료되었거나 시작 중)"
        if let url = URL(string: "\(baseURLString())/api/system/prepare-shutdown") {
            var req = URLRequest(url: url)
            req.httpMethod = "POST"
            req.setValue(backendInstanceId, forHTTPHeaderField: "X-Dasfolio-Instance-Id")
            req.timeoutInterval = 12.0
            URLSession.shared.dataTask(with: req) { data, response, _ in
                if let http = response as? HTTPURLResponse, http.statusCode == 200,
                   let data = data,
                   let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                    let closed = (json["closed_sse_streams"] as? Int) ?? 0
                    let ok = (json["ok"] as? Bool) ?? true
                    preparedSummary = ok
                        ? "SSE \(closed)개 정리 · 워커 정지 · SQLite WAL 체크포인트 완료"
                        : "SSE \(closed)개 정리 · 일부 워커 지연 (SIGTERM으로 안전 종료 진행)"
                }
                sem.signal()
            }.resume()
            _ = sem.wait(timeout: .now() + 12.5)
        }
        progress("› [2/4] \(preparedSummary)")

        // Step 3: Terminate child backend process cleanly, giving full grace window before SIGKILL
        let pid = proc.processIdentifier
        progress("› [3/4] 백엔드 서버 종료 신호 전송 중 (PID \(pid))...")
        proc.terminate() // SIGTERM

        let deadline = Date().addingTimeInterval(6.0)
        while proc.isRunning && Date() < deadline {
            Thread.sleep(forTimeInterval: 0.05)
        }

        if proc.isRunning {
            progress("› [!] 유예 시간 초과 — 강제 종료(SIGKILL) 수행 중 (PID \(pid))...")
            kill(pid, SIGKILL)
            let killDeadline = Date().addingTimeInterval(1.5)
            while proc.isRunning && Date() < killDeadline {
                Thread.sleep(forTimeInterval: 0.05)
            }
        }
        serverProcess = nil
    }

    private func refreshStatus() {
        if isShuttingDown || isRestarting {
            return
        }
        guard let url = URL(string: "\(baseURLString())/api/indexer/status") else { return }
        var req = URLRequest(url: url)
        req.timeoutInterval = 1.5

        URLSession.shared.dataTask(with: req) { [weak self] data, response, _ in
            guard let self = self, !self.isShuttingDown, !self.isRestarting else { return }
            guard let http = response as? HTTPURLResponse, http.statusCode == 200, let data = data,
                  let payload = try? JSONDecoder().decode(IndexerStatusPayload.self, from: data) else {
                return
            }

            DispatchQueue.main.async {
                guard !self.isShuttingDown, !self.isRestarting else { return }
                let state = payload.state ?? "idle"
                let pct = payload.percent ?? 0.0
                let totalItems = payload.total_library_items ?? 0
                switch state {
                case "running", "pausing":
                    self.statusMenuItem.title = String(format: "인덱싱 중 %.1f%% · %@", pct, payload.stage_label ?? "")
                case "paused", "paused_disconnected":
                    self.statusMenuItem.title = String(format: "일시정지됨 (%.1f%%)", pct)
                case "safe_to_eject":
                    self.statusMenuItem.title = "✓ DAS 안전 분리 가능"
                default:
                    self.statusMenuItem.title = "✓ 실행 중 (총 \(totalItems)건)"
                }

                if !self.hasOpenedInitialUI {
                    self.hasOpenedInitialUI = true
                    let cfg = self.loadConfig()
                    if cfg.autoOpen {
                        self.openPreferredUI()
                    }
                }
            }
        }.resume()
    }

    private func openPreferredUI() {
        let cfg = loadConfig()
        if cfg.windowMode == "webview" {
            openInAppWindow()
        } else {
            openInBrowser()
        }
    }

    @objc private func openInBrowser() {
        if let url = URL(string: baseURLString()) {
            NSWorkspace.shared.open(url)
        }
    }

    @objc private func reloadAppWindow() {
        guard let wk = webView else { return }
        if NSApp.currentEvent?.modifierFlags.contains(.shift) == true ||
           NSApp.currentEvent?.modifierFlags.contains(.option) == true {
            wk.reloadFromOrigin()
        } else {
            wk.reload()
        }
    }

    @objc private func hardReloadAppWindow() {
        webView?.reloadFromOrigin()
    }

    func toolbarDefaultItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] {
        return [.flexibleSpace, Self.toolbarReloadID, Self.toolbarOpenBrowserID]
    }

    func toolbarAllowedItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] {
        return [.flexibleSpace, Self.toolbarReloadID, Self.toolbarHardReloadID, Self.toolbarOpenBrowserID]
    }

    func toolbar(
        _ toolbar: NSToolbar,
        itemForItemIdentifier itemIdentifier: NSToolbarItem.Identifier,
        willBeInsertedIntoToolbar flag: Bool
    ) -> NSToolbarItem? {
        if itemIdentifier == Self.toolbarReloadID {
            let item = NSToolbarItem(itemIdentifier: itemIdentifier)
            item.label = "새로고침"
            item.paletteLabel = "새로고침"
            item.toolTip = "새로고침 (⌘R · Shift+클릭 시 캐시 무시)"
            item.image = NSImage(systemSymbolName: "arrow.clockwise", accessibilityDescription: "새로고침")
            item.target = self
            item.action = #selector(reloadAppWindow)
            return item
        }
        if itemIdentifier == Self.toolbarHardReloadID {
            let item = NSToolbarItem(itemIdentifier: itemIdentifier)
            item.label = "강력 새로고침"
            item.paletteLabel = "강력 새로고침"
            item.toolTip = "캐시 무시 강력 새로고침 (⌘⇧R)"
            item.image = NSImage(systemSymbolName: "arrow.triangle.2.circlepath", accessibilityDescription: "강력 새로고침")
            item.target = self
            item.action = #selector(hardReloadAppWindow)
            return item
        }
        if itemIdentifier == Self.toolbarOpenBrowserID {
            let item = NSToolbarItem(itemIdentifier: itemIdentifier)
            item.label = "브라우저로 열기"
            item.paletteLabel = "브라우저로 열기"
            item.toolTip = "기본 브라우저로 열기 (⌘O)"
            item.image = NSImage(systemSymbolName: "safari", accessibilityDescription: "브라우저로 열기")
            item.target = self
            item.action = #selector(openInBrowser)
            return item
        }
        return nil
    }

    @objc private func openInAppWindow() {
        guard let url = URL(string: baseURLString()) else { return }
        if webWindow == nil {
            let rect = NSRect(x: 0, y: 0, width: 1320, height: 860)
            let win = NSWindow(
                contentRect: rect,
                styleMask: [.titled, .closable, .miniaturizable, .resizable],
                backing: .buffered,
                defer: false
            )
            win.title = "Dasfolio"
            win.appearance = NSAppearance(named: .darkAqua)
            win.center()
            win.delegate = self
            win.isReleasedWhenClosed = false
            win.backgroundColor = NSColor(red: 0.04, green: 0.04, blue: 0.05, alpha: 1.0)
            if #available(macOS 11.0, *) {
                win.toolbarStyle = .unifiedCompact
            }

            let toolbar = NSToolbar(identifier: "DasfolioWebWindowToolbar")
            toolbar.delegate = self
            toolbar.displayMode = .iconOnly
            toolbar.showsBaselineSeparator = false
            win.toolbar = toolbar

            let wk = WKWebView(frame: rect)
            wk.uiDelegate = self
            wk.autoresizingMask = [.width, .height]
            win.contentView = wk
            webView = wk
            webWindow = win
        }
        webView?.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData))
        NSApp.activate(ignoringOtherApps: true)
        webWindow?.makeKeyAndOrderFront(nil)
    }

    private func performSafeEject(ejectVolumes: Bool) {
        guard let url = URL(string: "\(baseURLString())/api/indexer/safe-eject") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = "{\"eject_volumes\":\(ejectVolumes ? "true" : "false")}".data(using: .utf8)
        req.timeoutInterval = 25.0

        URLSession.shared.dataTask(with: req) { [weak self] data, response, error in
            // Fail-safe default: NEVER tell the user it is safe to unplug unless explicitly verified.
            var title = "DAS 안전 분리 확인 실패"
            var body = "서버 응답을 확인하지 못했습니다. 데이터 손상을 방지하기 위해 지금 케이블을 뽑지 마세요."
            var style: NSAlert.Style = .warning
            var menuTitle = "⚠ DAS 분리 상태 확인 필요"

            if let error = error {
                body = "로컬 서버와 통신하지 못했습니다 (\(error.localizedDescription)). 지금 케이블을 뽑지 마세요."
            } else if let http = response as? HTTPURLResponse, !(200...299).contains(http.statusCode) {
                var detail = "HTTP \(http.statusCode)"
                if let data = data,
                   let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                   let msg = (json["detail"] as? String) ?? (json["message"] as? String) {
                    detail = "\(msg) (HTTP \(http.statusCode))"
                }
                title = http.statusCode == 401 ? "인증이 필요합니다" : "DAS 안전 분리 실패"
                body = "\(detail)\n\n작업이 정상 종료되지 않았을 수 있으니 케이블을 뽑지 마세요."
            } else if let data = data,
                      let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                let serverMsg = json["message"] as? String
                let tasksQuiesced = (json["tasks_quiesced"] as? Bool) ?? (json["quiesced"] as? Bool) ?? false
                let safeToUnplug = (json["safe_to_unplug"] as? Bool) ?? false

                if ejectVolumes {
                    if safeToUnplug {
                        title = "이제 DAS를 분리해도 됩니다"
                        body = serverMsg ?? "모든 디스크 작업 정리 및 외장 볼륨 추출이 안전하게 완료되었습니다."
                        style = .informational
                        menuTitle = "✓ DAS 안전 분리 가능"
                    } else {
                        title = "일부 디스크 추출이 보류되었습니다"
                        body = serverMsg ?? "진행 중인 작업 또는 파일 핸들이 남아 있습니다. 케이블을 뽑지 마세요."
                        style = .warning
                        menuTitle = "⚠ DAS 사용 중 확인 필요"
                    }
                } else {
                    if tasksQuiesced {
                        title = "디스크 작업 일시정지 완료"
                        body = serverMsg ?? "모든 인덱싱·AI 작업과 DB 체크포인트를 멈췄습니다. Finder에서 DAS를 추출한 뒤 분리하세요."
                        style = .informational
                        menuTitle = "⏸ 작업 일시정지됨 (Finder 추출 필요)"
                    } else {
                        title = "작업 일시정지가 완료되지 않았습니다"
                        body = serverMsg ?? "일부 작업이 아직 실행 중입니다. 잠시 후 다시 시도해 주세요."
                        style = .warning
                        menuTitle = "⚠ 작업 정지 대기 중"
                    }
                }
            } else {
                body = "서버 응답 형식이 올바르지 않습니다. 데이터 보호를 위해 케이블을 뽑지 마세요."
            }

            DispatchQueue.main.async {
                self?.statusMenuItem.title = menuTitle
                NSApp.activate(ignoringOtherApps: true)
                let alert = NSAlert()
                alert.messageText = title
                alert.informativeText = body
                alert.alertStyle = style
                alert.runModal()
            }
        }.resume()
    }

    @objc private func triggerSafeEjectAndDetach() {
        performSafeEject(ejectVolumes: true)
    }

    @objc private func triggerSafePauseOnly() {
        performSafeEject(ejectVolumes: false)
    }

    @objc private func triggerSyncNow() {
        guard let url = URL(string: "\(baseURLString())/api/indexer/start") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = "{\"job_type\":\"incremental\"}".data(using: .utf8)
        URLSession.shared.dataTask(with: req).resume()
    }

    @objc private func toggleLaunchAtLogin() {
        let fm = FileManager.default
        if fm.fileExists(atPath: launchAgentURL.path) {
            try? fm.removeItem(at: launchAgentURL)
            loginToggleItem.state = .off
        } else {
            let appPath = Bundle.main.bundlePath
            let plist: [String: Any] = [
                "Label": "com.dasfolio.app",
                "ProgramArguments": ["/usr/bin/open", "-a", appPath],
                "RunAtLoad": true,
            ]
            try? fm.createDirectory(at: launchAgentURL.deletingLastPathComponent(), withIntermediateDirectories: true)
            if let data = try? PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0) {
                try? data.write(to: launchAgentURL)
                loginToggleItem.state = .on
            }
        }
    }

    @objc private func openServerLogsInTerminal() {
        let logDir = serverLogPath.deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: logDir, withIntermediateDirectories: true)
        if !FileManager.default.fileExists(atPath: serverLogPath.path) {
            FileManager.default.createFile(atPath: serverLogPath.path, contents: nil)
        }
        let escapedPath = serverLogPath.path.replacingOccurrences(of: "\"", with: "\\\"")
        let script = """
        tell application "Terminal"
            activate
            do script "tail -n 80 -f \\"\(escapedPath)\\""
        end tell
        """
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
        proc.arguments = ["-e", script]
        try? proc.run()
    }

    @objc private func restartServer() {
        if isShuttingDown || isRestarting {
            return
        }
        isRestarting = true
        setMenuBarGrayedOut(true, tooltip: "Dasfolio — 서버 재시작 중...")
        statusMenuItem.title = "서버 재시작 중..."
        setMenuItemsEnabled(false)
        shutdownHUD.show(
            title: "Dasfolio 서버 재시작 중...",
            initialLine: "› [1/4] 기존 백엔드 안전 정지 요청 중..."
        )

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self = self else { return }
            self.stopBackendServerAsync(progress: { line in
                self.shutdownHUD.appendLog(line)
            })
            self.shutdownHUD.appendLog("› [4/4] 새 백엔드 서버 시작 중...")
            DispatchQueue.main.async {
                self.startBackendServer()
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.45) {
                    if !self.isBootstrapping {
                        self.shutdownHUD.close()
                    }
                    self.isRestarting = false
                    self.setMenuBarGrayedOut(false)
                    self.setMenuItemsEnabled(true)
                    self.refreshStatus()
                }
            }
        }
    }

    @objc private func quitApp() {
        NSApp.terminate(nil)
    }

    // MARK: - WKUIDelegate (JavaScript alert / confirm / prompt support)

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        let alert = NSAlert()
        alert.messageText = "Dasfolio"
        alert.informativeText = message
        alert.addButton(withTitle: "확인")
        alert.runModal()
        completionHandler()
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (Bool) -> Void
    ) {
        let alert = NSAlert()
        alert.messageText = "Dasfolio"
        alert.informativeText = message
        alert.addButton(withTitle: "확인")
        alert.addButton(withTitle: "취소")
        let response = alert.runModal()
        completionHandler(response == .alertFirstButtonReturn)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptTextInputPanelWithPrompt prompt: String,
        defaultText: String?,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (String?) -> Void
    ) {
        let alert = NSAlert()
        alert.messageText = "Dasfolio"
        alert.informativeText = prompt
        alert.addButton(withTitle: "확인")
        alert.addButton(withTitle: "취소")
        let input = NSTextField(frame: NSRect(x: 0, y: 0, width: 260, height: 24))
        input.stringValue = defaultText ?? ""
        alert.accessoryView = input
        let response = alert.runModal()
        completionHandler(response == .alertFirstButtonReturn ? input.stringValue : nil)
    }
}

let app = NSApplication.shared
let delegate = DasfolioAppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
