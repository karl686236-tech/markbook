import AppKit
import Foundation
import WebKit

final class MarkBookApp: NSObject, NSApplicationDelegate, WKNavigationDelegate {
    private let port: Int
    private var serverProcess: Process?
    private var window: NSWindow!
    private var webView: WKWebView!
    private var statusLabel: NSTextField!
    private var retryButton: NSButton!
    private var retryTimer: Timer?

    override init() {
        let configuredPort = Int(ProcessInfo.processInfo.environment["MARKBOOK_PORT"] ?? "")
        self.port = (configuredPort ?? 5180).clamped(to: 1024...65535)
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        log("MarkBook launched")
        buildWindow()
        startServer()
        waitForServer()
        NSApp.activate(ignoringOtherApps: true)
    }

    func applicationWillTerminate(_ notification: Notification) {
        retryTimer?.invalidate()
        if let serverProcess, serverProcess.isRunning { serverProcess.terminate() }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag { window.makeKeyAndOrderFront(nil) }
        return true
    }

    @objc private func retryConnection() {
        retryTimer?.invalidate()
        if serverProcess?.isRunning != true { startServer() }
        waitForServer()
    }

    @objc private func reloadPage() { webView.reload() }

    private func buildWindow() {
        let contentRect = NSRect(x: 0, y: 0, width: 1240, height: 820)
        window = NSWindow(contentRect: contentRect, styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        window.title = "MarkBook · 文集"
        window.minSize = NSSize(width: 860, height: 560)
        window.center()

        let container = NSView(frame: contentRect)
        container.autoresizingMask = [.width, .height]
        let configuration = WKWebViewConfiguration()
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = true
        webView = WKWebView(frame: contentRect, configuration: configuration)
        webView.navigationDelegate = self
        webView.autoresizingMask = [.width, .height]
        container.addSubview(webView)

        statusLabel = NSTextField(labelWithString: "正在启动 MarkBook…")
        statusLabel.alignment = .center
        statusLabel.font = .systemFont(ofSize: 16, weight: .medium)
        statusLabel.textColor = .secondaryLabelColor
        statusLabel.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(statusLabel)
        retryButton = NSButton(title: "重新连接", target: self, action: #selector(retryConnection))
        retryButton.bezelStyle = .rounded
        retryButton.translatesAutoresizingMaskIntoConstraints = false
        retryButton.isHidden = true
        container.addSubview(retryButton)
        NSLayoutConstraint.activate([
            statusLabel.centerXAnchor.constraint(equalTo: container.centerXAnchor),
            statusLabel.centerYAnchor.constraint(equalTo: container.centerYAnchor, constant: -18),
            retryButton.centerXAnchor.constraint(equalTo: container.centerXAnchor),
            retryButton.topAnchor.constraint(equalTo: statusLabel.bottomAnchor, constant: 16),
        ])
        window.contentView = container
        window.makeKeyAndOrderFront(nil)
        NSApp.mainMenu = makeMenu()
    }

    private func makeMenu() -> NSMenu {
        let menu = NSMenu()
        let appMenuItem = NSMenuItem()
        menu.addItem(appMenuItem)
        let appMenu = NSMenu(title: "MarkBook")
        appMenu.addItem(withTitle: "关于 MarkBook", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "退出 MarkBook", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appMenuItem.submenu = appMenu
        let viewMenuItem = NSMenuItem()
        menu.addItem(viewMenuItem)
        let viewMenu = NSMenu(title: "视图")
        viewMenu.addItem(withTitle: "重新加载", action: #selector(reloadPage), keyEquivalent: "r")
        viewMenuItem.submenu = viewMenu
        return menu
    }

    private func startServer() {
        guard serverProcess?.isRunning != true else { return }
        guard let resourceURL = Bundle.main.resourceURL else {
            log("Missing bundle resource URL")
            showFailure("无法定位应用资源。请重新构建或安装 MarkBook。")
            return
        }
        let runtimeURL = resourceURL.appendingPathComponent("MarkBook")
        log("Runtime: \(runtimeURL.path)")
        guard
              FileManager.default.isExecutableFile(atPath: runtimeURL.appendingPathComponent("node").path),
              FileManager.default.fileExists(atPath: runtimeURL.appendingPathComponent("server/index.js").path) else {
            log("Missing runtime executable or server bundle")
            showFailure("应用资源不完整。请重新构建或安装 MarkBook。")
            return
        }
        let process = Process()
        process.executableURL = runtimeURL.appendingPathComponent("node")
        process.arguments = [runtimeURL.appendingPathComponent("server/index.js").path]
        process.currentDirectoryURL = runtimeURL
        var environment = ProcessInfo.processInfo.environment
        environment["CV_NO_OPEN"] = "1"
        environment["CV_PORT"] = String(port)
        environment["CV_ROOT"] = defaultLibraryRoot().path
        environment["PATH"] = runtimeURL.path + ":" + (environment["PATH"] ?? "/usr/bin:/bin")
        process.environment = environment
        process.standardOutput = FileHandle.standardOutput
        process.standardError = FileHandle.standardError
        process.terminationHandler = { [weak self] task in
            DispatchQueue.main.async {
                guard self?.serverProcess === task else { return }
                self?.log("Server exited: \(task.terminationStatus)")
                self?.showFailure("本地服务已停止（退出码 \(task.terminationStatus)）。")
            }
        }
        do {
            try process.run()
            serverProcess = process
            log("Server started on port \(port), pid \(process.processIdentifier)")
        } catch {
            log("Server launch error: \(error.localizedDescription)")
            showFailure("无法启动本地服务：\(error.localizedDescription)")
        }
    }

    private func waitForServer() {
        statusLabel.stringValue = "正在启动 MarkBook…"
        statusLabel.isHidden = false
        retryButton.isHidden = true
        retryTimer?.invalidate()
        var attempts = 0
        retryTimer = Timer.scheduledTimer(withTimeInterval: 0.4, repeats: true) { [weak self] timer in
            guard let self else { timer.invalidate(); return }
            attempts += 1
            self.probeServer { ready in
                guard ready else {
                    if attempts >= 30 {
                        timer.invalidate()
                        self.showFailure("无法连接本地服务。端口 \(self.port) 可能已被占用。")
                    }
                    return
                }
                timer.invalidate()
                self.retryTimer = nil
                self.statusLabel.isHidden = true
                self.webView.load(URLRequest(url: self.appURL))
            }
        }
    }

    private func probeServer(completion: @escaping (Bool) -> Void) {
        var request = URLRequest(url: appURL.appendingPathComponent("api/config"))
        request.timeoutInterval = 0.3
        URLSession.shared.dataTask(with: request) { _, response, _ in
            let ready = (response as? HTTPURLResponse)?.statusCode == 200
            DispatchQueue.main.async { completion(ready) }
        }.resume()
    }

    private var appURL: URL { URL(string: "http://127.0.0.1:\(port)")! }

    private func defaultLibraryRoot() -> URL {
        let documents = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first
            ?? FileManager.default.homeDirectoryForCurrentUser
        let library = documents.appendingPathComponent("MarkBook Library", isDirectory: true)
        try? FileManager.default.createDirectory(at: library, withIntermediateDirectories: true)
        return library
    }

    private func showFailure(_ message: String) {
        log("Failure: \(message)")
        statusLabel.stringValue = message
        statusLabel.isHidden = false
        retryButton.isHidden = false
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        showFailure("页面加载失败：\(error.localizedDescription)")
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        showFailure("页面加载失败：\(error.localizedDescription)")
    }

    private func log(_ message: String) {
        let directory = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Logs/MarkBook", isDirectory: true)
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let line = "[\(ISO8601DateFormatter().string(from: Date()))] \(message)\n"
        let file = directory.appendingPathComponent("native.log")
        if let data = line.data(using: .utf8) {
            if FileManager.default.fileExists(atPath: file.path), let handle = try? FileHandle(forWritingTo: file) {
                _ = try? handle.seekToEnd()
                try? handle.write(contentsOf: data)
                try? handle.close()
            } else {
                try? data.write(to: file)
            }
        }
    }
}

@main
struct MarkBookDesktop {
    static func main() {
        let app = NSApplication.shared
        let delegate = MarkBookApp()
        app.delegate = delegate
        app.setActivationPolicy(.regular)
        app.run()
    }
}

private extension Int {
    func clamped(to range: ClosedRange<Int>) -> Int { Swift.min(Swift.max(self, range.lowerBound), range.upperBound) }
}
