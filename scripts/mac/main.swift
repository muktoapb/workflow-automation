// Native Mac shell: an AppKit window with a WKWebView. Opening the app starts
// the local server (or attaches to a running one); quitting stops it.
// Build: scripts/install-mac-app.sh (needs only Command Line Tools).
import AppKit
import WebKit
import UserNotifications

let PORT = 4517
let APP_URL = URL(string: "http://localhost:\(PORT)/")!

final class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
  var window: NSWindow!
  var webView: WKWebView!
  var server: Process?
  var logHandle: FileHandle?

  // Values written into Info.plist by the installer: apps opened from Finder
  // get an empty PATH and could not find node or claude otherwise.
  func plist(_ key: String) -> String { (Bundle.main.object(forInfoDictionaryKey: key) as? String) ?? "" }

  func applicationDidFinishLaunching(_ note: Notification) {
    buildMenu()
    buildWindow()
    UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in }
    requestFolderAccess()
    DispatchQueue.global().async {
      if !self.serverUp() { self.startServer() }
      for _ in 0..<120 { // wait up to 60 s
        if self.serverUp() { DispatchQueue.main.async { self.loadApp() }; return }
        Thread.sleep(forTimeInterval: 0.5)
      }
      DispatchQueue.main.async { self.showError("The server did not start. See ~/Library/Logs/MuktoOS.log") }
    }
  }

  // macOS asks once per folder before an app, and everything it starts (the server, the AI tools), may read
  // Documents, Desktop or Downloads. Ask for all three now, when the app opens, rather than in the middle of a chat.
  // No app can skip the question; once allowed, macOS remembers it until the app itself changes.
  func requestFolderAccess() {
    DispatchQueue.global(qos: .utility).async {
      for dir in [FileManager.SearchPathDirectory.documentDirectory, .desktopDirectory, .downloadsDirectory] {
        if let url = FileManager.default.urls(for: dir, in: .userDomainMask).first {
          _ = try? FileManager.default.contentsOfDirectory(atPath: url.path)
        }
      }
    }
  }

  // Closing the window keeps MuktoOS (and commands running in its Terminal) alive in the Dock, like other
  // Mac apps; Quit (⌘Q) stops everything. Clicking the Dock icon shows the window again.
  func applicationShouldTerminateAfterLastWindowClosed(_ app: NSApplication) -> Bool { false }

  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    if !flag { window.makeKeyAndOrderFront(nil) }
    // The server may have stopped while the window was closed: start it again and reload.
    DispatchQueue.global().async {
      if self.serverUp() { return }
      if !(self.server?.isRunning ?? false) { self.startServer() } // ours may still be starting: then just wait
      for _ in 0..<120 {
        if self.serverUp() { DispatchQueue.main.async { self.loadApp() }; return }
        Thread.sleep(forTimeInterval: 0.5)
      }
    }
    return true
  }

  func applicationWillTerminate(_ note: Notification) { stopServer() }

  // MARK: server

  func serverUp() -> Bool {
    var req = URLRequest(url: APP_URL.appendingPathComponent("api/config"))
    req.timeoutInterval = 1
    let sem = DispatchSemaphore(value: 0)
    var ok = false
    URLSession.shared.dataTask(with: req) { _, res, _ in
      ok = (res as? HTTPURLResponse)?.statusCode == 200
      sem.signal()
    }.resume()
    _ = sem.wait(timeout: .now() + 2)
    return ok
  }

  func startServer() {
    let project = plist("MuktoOSProjectPath")
    let node = plist("MuktoOSNodePath").isEmpty ? "/usr/bin/env" : plist("MuktoOSNodePath")
    let p = Process()
    p.executableURL = URL(fileURLWithPath: node)
    p.arguments = (node == "/usr/bin/env" ? ["node"] : []) + ["src/server.js"]
    p.currentDirectoryURL = URL(fileURLWithPath: project)
    var env = ProcessInfo.processInfo.environment
    env["APP_MODE"] = "1"
    env["NO_OPEN"] = "1"
    env["PORT"] = String(PORT)
    if !plist("MuktoOSPath").isEmpty { env["PATH"] = plist("MuktoOSPath") }
    p.environment = env
    let logs = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Logs/MuktoOS.log")
    if !FileManager.default.fileExists(atPath: logs.path) { FileManager.default.createFile(atPath: logs.path, contents: nil) }
    if let h = try? FileHandle(forWritingTo: logs) {
      h.seekToEndOfFile()
      p.standardOutput = h
      p.standardError = h
      logHandle = h
    }
    do { try p.run(); server = p } catch { DispatchQueue.main.async { self.showError("Could not start node: \(error.localizedDescription)") } }
  }

  // SIGTERM lets the server stop runs cleanly and save logs; SIGKILL after 8 s.
  func stopServer() {
    guard let p = server, p.isRunning else { return }
    p.terminate()
    let deadline = Date().addingTimeInterval(8)
    while p.isRunning && Date() < deadline { Thread.sleep(forTimeInterval: 0.1) }
    if p.isRunning { kill(p.processIdentifier, SIGKILL) }
  }

  func remoteEnabled() -> Bool {
    let dir = ProcessInfo.processInfo.environment["APP_CONFIG_DIR"] ?? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".muktoos").path
    guard let data = FileManager.default.contents(atPath: dir + "/config.json"),
          let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let remote = json["remote"] as? [String: Any] else { return false }
    return (remote["enabled"] as? Bool) ?? false
  }

  // MARK: window

  func buildWindow() {
    let config = WKWebViewConfiguration()
    // WKWebView has no web notifications: bridge them to UNUserNotificationCenter.
    let shim = """
    (function(){
      class N { constructor(title, opts) { window.webkit.messageHandlers.notify.postMessage({ title: String(title), body: String((opts && opts.body) || '') }); }
        static get permission() { return 'granted'; } static requestPermission() { return Promise.resolve('granted'); } }
      window.Notification = N;
    })();
    """
    config.userContentController.addUserScript(WKUserScript(source: shim, injectionTime: .atDocumentStart, forMainFrameOnly: true))
    config.userContentController.add(self, name: "notify")
    webView = WKWebView(frame: .zero, configuration: config)
    webView.navigationDelegate = self
    webView.uiDelegate = self
    webView.loadHTMLString("<body style='font:14px -apple-system;color:#71717a;display:flex;align-items:center;justify-content:center;height:90vh'>Starting…</body>", baseURL: nil)
    window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1280, height: 820),
                      styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
    window.title = "MuktoOS"
    window.isReleasedWhenClosed = false // reopened from the Dock; AppKit would free it on close otherwise
    window.contentView = webView
    window.setFrameAutosaveName("MuktoOSMain")
    window.center()
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
  }

  func loadApp() { webView.load(URLRequest(url: APP_URL)) }

  func showError(_ msg: String) {
    let a = NSAlert()
    a.messageText = "MuktoOS"
    a.informativeText = msg
    a.runModal()
  }

  // An Edit menu is required: without it Cmd-C / Cmd-V silently fail in WKWebView.
  func buildMenu() {
    let main = NSMenu()
    let appItem = NSMenuItem(); main.addItem(appItem)
    let appMenu = NSMenu()
    appMenu.addItem(withTitle: "Reload", action: #selector(reload), keyEquivalent: "r")
    appMenu.addItem(.separator())
    appMenu.addItem(withTitle: "Hide MuktoOS", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
    appMenu.addItem(withTitle: "Quit MuktoOS", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    appItem.submenu = appMenu

    let editItem = NSMenuItem(); main.addItem(editItem)
    let edit = NSMenu(title: "Edit")
    edit.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
    edit.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
    edit.addItem(.separator())
    edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
    edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
    edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
    edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
    editItem.submenu = edit

    let winItem = NSMenuItem(); main.addItem(winItem)
    let win = NSMenu(title: "Window")
    win.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
    win.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
    winItem.submenu = win
    NSApp.mainMenu = main
  }

  @objc func reload() { webView.reload() }

  // MARK: web view delegates

  // External links open in the default browser.
  func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    if let url = action.request.url, let host = url.host, host != "localhost" && host != "127.0.0.1", action.navigationType == .linkActivated {
      NSWorkspace.shared.open(url)
      decisionHandler(.cancel)
      return
    }
    decisionHandler(.allow)
  }

  func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
    if let url = action.request.url { NSWorkspace.shared.open(url) }
    return nil
  }

  // <input type="file"> (the + button in chat): WKWebView opens no file picker unless the app provides one.
  func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
    let panel = NSOpenPanel()
    panel.canChooseFiles = true
    panel.canChooseDirectories = false
    panel.allowsMultipleSelection = parameters.allowsMultipleSelection
    panel.beginSheetModal(for: window) { r in completionHandler(r == .OK ? panel.urls : nil) }
  }

  func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
    let a = NSAlert(); a.messageText = message; a.runModal(); completionHandler()
  }

  func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
    let a = NSAlert(); a.messageText = message
    a.addButton(withTitle: "OK"); a.addButton(withTitle: "Cancel")
    completionHandler(a.runModal() == .alertFirstButtonReturn)
  }

  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
    guard let body = message.body as? [String: Any] else { return }
    let content = UNMutableNotificationContent()
    content.title = body["title"] as? String ?? "MuktoOS"
    content.body = body["body"] as? String ?? ""
    UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil))
  }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
