// The core of the pulpfixer service: the background app `pf service install` compiles and starts at login.
//
// It is a menu bar app with no Dock icon whose process is called "pulpfixer". What it does is a list of
// **modules** (the window switcher is the first); `service.json` next to the app names the modules to start and
// holds their options. The core owns what modules share: the config, one global hotkey handler, the menu bar item
// and the log. A module that fails to start is shown in the menu and does not stop the others.
//
// No logic about repos lives here: pf gathers every piece of data a module shows and writes `service.json`.

import AppKit
import Carbon

// MARK: - Config

/// A hotkey as pf writes it: modifier names and a virtual key code.
struct HotkeySpec: Decodable {
    let modifiers: [String]
    let keyCode: Int
    let text: String
}

/// The switcher panel's tunables (`modules.switcher.ui`). Every field is optional: the app has the same defaults (`SwitcherUI.resolved`),
/// so pf can change a number without the app being compiled again (a new binary makes macOS forget its permissions).
struct SwitcherUI: Decodable {
    let maxPinnedOnTop: Int?
    let maxChromeTabs: Int?
    let maxRows: Int?
    let width: Int?
}

/// What `service.json` may hold for one module. A module reads the fields it knows; a field it does not know is ignored.
struct ModuleOptions: Decodable {
    let hotkey: HotkeySpec?
    /// the switcher: show the Chrome category (`pf suite enable chrome` turned it on)
    let chrome: Bool?
    /// updates: minutes between two checks of the registry (0: only when asked from the menu)
    let intervalMinutes: Int?
    /// the switcher: panel sizes and limits
    let ui: SwitcherUI?
}

struct ServiceConfig: Decodable {
    let schema: Int
    /// argv that runs pf; modules append their own arguments.
    let pf: [String]
    let cursor: String?
    /// PATH given to every command a module runs (a LaunchAgent starts with a bare one).
    let path: String
    /// Stamp of the Swift sources this app was compiled from.
    let build: String
    /// Stamp of the images and font next to the app (`resources/`); informational.
    let data: String?
    /// System Settings panes to open when a permission is missing (`automation`, `loginItems`); only `x-apple.systempreferences:` links are opened.
    let links: [String: String]?
    let modules: [String: ModuleOptions]
}

let supportedServiceSchema = 2

func log(_ message: String) {
    FileHandle.standardError.write(Data("pulpfixer: \(message)\n".utf8))
}

/// The folder the app sits in (`service.json` is next to `pulpfixer.app`).
func serviceFolder() -> URL {
    Bundle.main.bundleURL.deletingLastPathComponent()
}

/// A resource the app draws with (an image, the icon font). pf keeps them in `resources/` next to the app, not inside it, so a
/// new icon does not mean compiling the app again; the app's own `Contents/Resources` is the fallback.
func resourceURL(_ name: String, _ ext: String) -> URL? {
    let outside = serviceFolder().appendingPathComponent("resources").appendingPathComponent("\(name).\(ext)")
    if FileManager.default.fileExists(atPath: outside.path) { return outside }
    return Bundle.main.url(forResource: name, withExtension: ext)
}

func loadServiceConfig() -> (ServiceConfig?, String?) {
    let url = serviceFolder().appendingPathComponent("service.json")
    guard let data = try? Data(contentsOf: url) else { return (nil, "cannot read \(url.path)") }
    guard let cfg = try? JSONDecoder().decode(ServiceConfig.self, from: data), cfg.schema == supportedServiceSchema else {
        return (nil, "\(url.path) is not a config this build understands")
    }
    return (cfg, nil)
}

// MARK: - Permissions

/// Used when `service.json` has no link (an older one); the same panes pf writes.
let defaultSettingsLinks: [String: String] = [
    "automation": "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation",
    "loginItems": "x-apple.systempreferences:com.apple.LoginItems-Settings.extension",
]
let settingsLinkPrefix = "x-apple.systempreferences:"

/// Open a System Settings pane by its key in `links`. Only a string that starts with `x-apple.systempreferences:` is opened, whatever the
/// config holds. Returns false when there is nothing to open.
@discardableResult
func openSettings(_ config: ServiceConfig?, _ key: String) -> Bool {
    guard let text = config?.links?[key] ?? defaultSettingsLinks[key], text.hasPrefix(settingsLinkPrefix), let url = URL(string: text) else { return false }
    return NSWorkspace.shared.open(url)
}

/// errAEEventWouldRequireUserConsent: macOS has not asked this app yet.
let chromeNotDetermined: OSStatus = -1744
/// The target app is not running, so the permission cannot be read.
let chromeNotRunning: OSStatus = -600

/// One fixed Chrome event. Nothing is interpolated: the consent dialog is the system's, and the grant is recorded for
/// this process (`com.pulpfixer.service`), not for `node` or Terminal.
let chromeAutomationProbe = "tell application id \"com.google.Chrome\" to get name"

/// `lsregister`, so `tccutil` can resolve this app's bundle id (it does not live in `/Applications`).
let lsregisterPath = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"

/// The one-shot flag pf writes when a rebuild replaced the helper (`~/.pf/service/automation-ask`).
func automationAskURL() -> URL {
    serviceFolder().appendingPathComponent("automation-ask")
}

/// Whether this app may send Apple events to the app with this bundle id. `ask` false never prompts: `noErr` yes,
/// -1743 the user said no (or a stale grant no longer matches), -1744 not asked yet, -600 the app is not running.
func automationStatus(bundleId: String, ask: Bool = false) -> OSStatus {
    let target = NSAppleEventDescriptor(bundleIdentifier: bundleId)
    guard let desc = target.aeDesc else { return chromeNotRunning }
    return AEDeterminePermissionToAutomateTarget(desc, 0x2A2A2A2A, 0x2A2A2A2A, ask)
}

private var automationAskBusy = false

/// Register this app, then forget the Automation grants macOS holds for it. Returns whether `tccutil` succeeded.
@discardableResult
func resetAppleEventsGrant() -> Bool {
    _ = run([lsregisterPath, "-f", Bundle.main.bundleURL.path], path: "/usr/bin:/bin")
    return run(["/usr/bin/tccutil", "reset", "AppleEvents", "com.pulpfixer.service"], path: "/usr/bin:/bin") != nil
}

func removeAutomationAsk() {
    try? FileManager.default.removeItem(at: automationAskURL())
}

/// One check after a rebuild. No flag: do nothing, so a Don't Allow on an ordinary launch is left alone. Chrome not
/// running: keep the flag for the next time the Chrome category is opened. The grant still matches: delete the flag,
/// no dialog. Denied or not yet asked: reset the stale row (Settings can still show it as on) and ask once from this
/// process. The flag is deleted after that single attempt.
func repairChromeAutomationIfAsked() {
    let flag = automationAskURL()
    guard FileManager.default.fileExists(atPath: flag.path), !automationAskBusy else { return }
    let status = automationStatus(bundleId: chromeBundleId, ask: false)
    if status == chromeNotRunning { return }
    if status == noErr {
        removeAutomationAsk()
        return
    }
    guard status == chromeNotPermitted || status == chromeNotDetermined else { return }
    automationAskBusy = true
    defer { automationAskBusy = false }
    let resetOk = resetAppleEventsGrant()
    if !resetOk { log("could not reset the Automation entry for Chrome") }
    NSApp.activate(ignoringOtherApps: true)
    let asked = automationStatus(bundleId: chromeBundleId, ask: true)
    // a wildcard ask sometimes returns without a dialog; one real event from this process presents it
    if asked == chromeNotDetermined || (!resetOk && asked == chromeNotPermitted) {
        _ = run(["/usr/bin/osascript", "-e", chromeAutomationProbe], path: "/usr/bin:/bin")
    }
    removeAutomationAsk()
    log("chrome automation ask finished (\(asked))")
}

// MARK: - Shared helpers

func color(hex: String) -> NSColor {
    var s = hex
    if s.hasPrefix("#") { s.removeFirst() }
    guard s.count == 6, let v = UInt32(s, radix: 16) else { return NSColor.systemGray }
    return NSColor(
        srgbRed: CGFloat((v >> 16) & 0xff) / 255,
        green: CGFloat((v >> 8) & 0xff) / 255,
        blue: CGFloat(v & 0xff) / 255,
        alpha: 1)
}

func shortPath(_ p: String) -> String {
    let home = NSHomeDirectory()
    if p == home { return "~" }
    return p.hasPrefix(home + "/") ? "~" + p.dropFirst(home.count) : p
}

/// Runs a command without a shell and returns its stdout, or nil when it failed.
func run(_ argv: [String], path: String) -> Data? {
    guard let first = argv.first else { return nil }
    let p = Process()
    p.executableURL = URL(fileURLWithPath: first)
    p.arguments = Array(argv.dropFirst())
    var env = ProcessInfo.processInfo.environment
    env["PATH"] = path
    p.environment = env
    let out = Pipe()
    p.standardOutput = out
    p.standardError = FileHandle.nullDevice
    do { try p.run() } catch { return nil }
    let data = out.fileHandleForReading.readDataToEndOfFile()
    p.waitUntilExit()
    return p.terminationStatus == 0 ? data : nil
}

// MARK: - Modules

/// A menu entry a module offers (the window switcher: "Switch Cursor window", with its hotkey as the hint).
struct ModuleAction {
    let title: String
    let hint: String
    let run: () -> Void
}

protocol ServiceModule: AnyObject {
    /// The key in `service.json` `modules`.
    var id: String { get }
    /// What the menu calls it.
    var title: String { get }
    /// One line for the menu: `ready on option+space`, or why it could not start.
    var statusLine: String { get }
    var actions: [ModuleAction] { get }
    /// A short reason the user should look at the menu (`pf v2.16 is available`), or nil. While any module has one,
    /// the menu bar icon carries a badge and the module is listed first. A module posts `.moduleAttentionChanged`
    /// when this changes.
    var attention: String? { get }
    /// Start the module. Returns nil when it runs, else why it could not (shown in the menu).
    func start(config: ServiceConfig, options: ModuleOptions) -> String?
    func stop()
}

extension ServiceModule {
    var attention: String? { nil }
}

extension Notification.Name {
    /// Posted (on the main thread) by a module whose `attention` changed.
    static let moduleAttentionChanged = Notification.Name("com.pulpfixer.service.moduleAttentionChanged")
    /// Posted (on the main thread) after the core reloaded `service.json`; the Settings window draws again.
    static let serviceStateChanged = Notification.Name("com.pulpfixer.service.stateChanged")
}

/// Every module this build knows, by id. A new module is one class plus one line here (and one in `modules.ts`).
func knownModules() -> [String: () -> ServiceModule] {
    [
        "switcher": { SwitcherModule() },
        "updates": { UpdatesModule() },
    ]
}

// MARK: - Global hotkeys

/// One Carbon handler for every module's hotkey; a hotkey is told apart by its id.
final class HotkeyCenter {
    static let shared = HotkeyCenter()

    private var installed = false
    private var nextID: UInt32 = 1
    private var handlers: [UInt32: () -> Void] = [:]
    private var refs: [String: [EventHotKeyRef]] = [:]
    private var ids: [String: [UInt32]] = [:]

    static func carbonModifiers(_ names: [String]) -> UInt32 {
        var m: UInt32 = 0
        for n in names {
            switch n {
            case "ctrl": m |= UInt32(controlKey)
            case "option": m |= UInt32(optionKey)
            case "shift": m |= UInt32(shiftKey)
            case "cmd": m |= UInt32(cmdKey)
            default: break
            }
        }
        return m
    }

    private func installHandler() {
        guard !installed else { return }
        installed = true
        var spec = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        InstallEventHandler(GetApplicationEventTarget(), { _, event, _ in
            var hk = EventHotKeyID()
            let status = GetEventParameter(
                event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID),
                nil, MemoryLayout<EventHotKeyID>.size, nil, &hk)
            if status == noErr {
                let id = hk.id
                DispatchQueue.main.async { HotkeyCenter.shared.handlers[id]?() }
            }
            return noErr
        }, 1, &spec, nil, nil)
    }

    /// Register a hotkey for a module. Returns noErr, or the Carbon error (usually: another app owns it).
    func register(_ hotkey: HotkeySpec, owner: String, handler: @escaping () -> Void) -> OSStatus {
        installHandler()
        let id = nextID
        nextID += 1
        var ref: EventHotKeyRef?
        let hkID = EventHotKeyID(signature: OSType(0x50465356), id: id)  // 'PFSV'
        let status = RegisterEventHotKey(
            UInt32(hotkey.keyCode), HotkeyCenter.carbonModifiers(hotkey.modifiers), hkID,
            GetApplicationEventTarget(), 0, &ref)
        guard status == noErr, let registered = ref else { return status }
        handlers[id] = handler
        refs[owner, default: []].append(registered)
        ids[owner, default: []].append(id)
        return noErr
    }

    func unregister(owner: String) {
        for ref in refs[owner] ?? [] { UnregisterEventHotKey(ref) }
        for id in ids[owner] ?? [] { handlers[id] = nil }
        refs[owner] = nil
        ids[owner] = nil
    }
}

// MARK: - The app: modules and the menu bar

final class ServiceApp: NSObject, NSApplicationDelegate, NSMenuDelegate {
    // read by the Settings window (settings.swift)
    private(set) var config: ServiceConfig?
    private(set) var problem: String?
    private(set) var modules: [ServiceModule] = []
    private(set) var failed: [(id: String, why: String)] = []
    /// `modules` of `service.json` as read from the file, to tell which module's options changed on a reload.
    private var rawOptions: [String: NSDictionary] = [:]
    private let statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private lazy var settings = SettingsWindowController(host: self)

    func applicationDidFinishLaunching(_ notification: Notification) {
        let loaded = loadServiceConfig()
        config = loaded.0
        problem = loaded.1
        rawOptions = readRawModuleOptions()
        if let why = problem { log(why + " (reinstall: pf service install)") }
        NotificationCenter.default.addObserver(self, selector: #selector(attentionChanged), name: .moduleAttentionChanged, object: nil)
        if let config = config { startModules(config) }
        buildMainMenu()
        buildStatusItem()
        log("ready: " + (modules.isEmpty ? "no module running" : modules.map { "\($0.id) \($0.statusLine)" }.joined(separator: "; ")))
        // a rebuild left a flag: ask now if Chrome is running, otherwise the Chrome category asks on its next open
        repairChromeAutomationIfAsked()
    }

    /// `open pulpfixer.app` on the running app (`pf service open`) is the reopen event: show the Settings window.
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        showSettings()
        return false
    }

    private func startModules(_ config: ServiceConfig) {
        for (id, options) in config.modules.sorted(by: { $0.key < $1.key }) {
            startModule(id, options, config)
        }
    }

    private func startModule(_ id: String, _ options: ModuleOptions, _ config: ServiceConfig) {
        guard let make = knownModules()[id] else {
            log("unknown module \"\(id)\": this build does not have it (pf update rebuilds the service)")
            failed.append((id, "not in this build: pf update"))
            return
        }
        let module = make()
        if let why = module.start(config: config, options: options) {
            log("\(id): \(why)")
            failed.append((id, why))
        } else {
            modules.append(module)
        }
    }

    /// The `modules` object of `service.json` untouched, so two reads can be compared without the module knowing its options.
    private func readRawModuleOptions() -> [String: NSDictionary] {
        let url = serviceFolder().appendingPathComponent("service.json")
        guard let data = try? Data(contentsOf: url),
              let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let mods = obj["modules"] as? [String: Any] else { return [:] }
        var out: [String: NSDictionary] = [:]
        for (key, value) in mods { if let d = value as? NSDictionary { out[key] = d } }
        return out
    }

    /// Read `service.json` again without the process restarting (the Settings window changes a setting through pf with
    /// `--no-restart`): a module whose options changed or that failed is stopped and started again, the others keep running
    /// (the updates module keeps what it knows). Returns nil, or why the file could not be used.
    @discardableResult
    func reload() -> String? {
        let loaded = loadServiceConfig()
        guard let cfg = loaded.0 else {
            problem = loaded.1
            log((loaded.1 ?? "service.json unreadable") + " (reinstall: pf service install)")
            NotificationCenter.default.post(name: .serviceStateChanged, object: nil)
            return loaded.1
        }
        problem = nil
        config = cfg
        let raw = readRawModuleOptions()
        modules.removeAll { module in
            if let now = raw[module.id], let was = rawOptions[module.id], now.isEqual(was) { return false }
            module.stop()
            return true
        }
        failed.removeAll()
        for (id, options) in cfg.modules.sorted(by: { $0.key < $1.key }) where !modules.contains(where: { $0.id == id }) {
            startModule(id, options, cfg)
        }
        modules.sort { $0.id < $1.id }
        rawOptions = raw
        refreshIcon()
        log("reloaded: " + (modules.isEmpty ? "no module running" : modules.map { "\($0.id) \($0.statusLine)" }.joined(separator: "; ")))
        NotificationCenter.default.post(name: .serviceStateChanged, object: nil)
        return nil
    }

    // MARK: main menu and Settings

    /// An accessory app has no main menu, and without an Edit menu a text field takes neither Cmd+V nor Cmd+C. This one is never
    /// shown in the menu bar (the app has no Dock icon), its key equivalents work while the Settings window is active.
    private func buildMainMenu() {
        let main = NSMenu()
        func submenu(_ title: String) -> NSMenu {
            let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
            let menu = NSMenu(title: title)
            item.submenu = menu
            main.addItem(item)
            return menu
        }
        let appMenu = submenu("pulpfixer")
        let create = appMenu.addItem(withTitle: "Create...", action: #selector(openCreateScreen), keyEquivalent: "n")
        create.target = self
        let prefs = appMenu.addItem(withTitle: "Settings...", action: #selector(openSettingsWindow), keyEquivalent: ",")
        prefs.target = self
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Hide pulpfixer", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(.separator())
        let quitItem = appMenu.addItem(withTitle: "Quit pulpfixer", action: #selector(quit), keyEquivalent: "q")
        quitItem.target = self

        let edit = submenu("Edit")
        edit.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        let redo = edit.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "z")
        redo.keyEquivalentModifierMask = [.command, .shift]
        edit.addItem(.separator())
        edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")

        let window = submenu("Window")
        window.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        window.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        NSApp.mainMenu = main
        NSApp.windowsMenu = window
    }

    func showSettings(page: SettingsPage? = nil) {
        settings.show(page: page)
    }

    @objc private func openSettingsWindow() {
        showSettings()
    }

    /// The Create screen: the main one, where a scratch, a pipe or a query is made and opened in Cursor.
    @objc private func openCreateScreen() {
        showSettings(page: .create)
    }

    // MARK: menu bar

    /// The logo as a template image (`menubar.png` 18 px and `menubar@2x.png` 36 px in `resources/` next to the app, both 18 pt
    /// tall), so macOS tints it for light, dark and highlighted bars. Nil when the files are missing: the caller then
    /// falls back to a system symbol.
    private func menuBarIcon() -> NSImage? {
        let points = NSSize(width: 18, height: 18)
        let img = NSImage(size: points)
        for name in ["menubar", "menubar@2x"] {
            guard let url = resourceURL(name, "png"),
                  let data = try? Data(contentsOf: url),
                  let rep = NSBitmapImageRep(data: data) else { continue }
            rep.size = points
            img.addRepresentation(rep)
        }
        if img.representations.isEmpty { return nil }
        img.isTemplate = true
        return img
    }

    /// The logo with a badge dot at its top right corner, for when a module wants attention (an update is available).
    /// It is drawn at display time in the menu bar's text color (`labelColor` follows light, dark and tinted bars),
    /// because a template image cannot carry a colored dot.
    private func badgedIcon(_ base: NSImage) -> NSImage {
        let img = NSImage(size: base.size, flipped: false) { rect in
            base.draw(in: rect)
            NSColor.labelColor.setFill()
            rect.fill(using: .sourceIn)
            let dot: CGFloat = 6
            let ring: CGFloat = 1.5
            let ctx = NSGraphicsContext.current
            // a gap around the dot so it stays readable on top of the logo
            ctx?.compositingOperation = .clear
            NSBezierPath(ovalIn: NSRect(x: rect.maxX - dot - ring, y: rect.maxY - dot - ring, width: dot + 2 * ring, height: dot + 2 * ring)).fill()
            ctx?.compositingOperation = .sourceOver
            NSColor.systemRed.setFill()
            NSBezierPath(ovalIn: NSRect(x: rect.maxX - dot, y: rect.maxY - dot, width: dot, height: dot)).fill()
            return true
        }
        img.isTemplate = false
        return img
    }

    /// The menu bar icon: the logo, with the badge while any module has something to say. Called at start and
    /// whenever a module posts `.moduleAttentionChanged`.
    private func refreshIcon() {
        guard let button = statusItem.button else { return }
        let notes = modules.compactMap { $0.attention }
        let badged = !notes.isEmpty
        if let img = menuBarIcon() {
            button.image = badged ? badgedIcon(img) : img
            button.title = ""
        } else if #available(macOS 11.0, *), let img = NSImage(systemSymbolName: "square.stack.3d.up", accessibilityDescription: "pulpfixer") {
            img.isTemplate = true
            button.image = img
            button.title = badged ? " •" : ""
        } else {
            button.title = badged ? "pf •" : "pf"
        }
        button.toolTip = badged ? "pulpfixer: " + notes.joined(separator: "; ") : "pulpfixer"
    }

    @objc private func attentionChanged() {
        refreshIcon()
    }

    /// Left click shows the Settings window, right click (or Control-click) the menu. An `NSStatusItem` that has a `menu` always
    /// opens it on a click, so the menu is kept here and attached only for the one right click that shows it.
    private let statusMenu = NSMenu()

    private func buildStatusItem() {
        refreshIcon()
        statusMenu.delegate = self
        guard let button = statusItem.button else { return }
        button.target = self
        button.action = #selector(statusItemClicked(_:))
        button.sendAction(on: [.leftMouseUp, .rightMouseUp])
    }

    @objc private func statusItemClicked(_ sender: NSStatusBarButton) {
        guard let event = NSApp.currentEvent else { return showSettings() }
        let isMenuClick = event.type == .rightMouseUp || (event.type == .leftMouseUp && event.modifierFlags.contains(.control))
        if isMenuClick {
            statusItem.menu = statusMenu
            sender.performClick(nil)
            // performClick runs the menu until it closes; without this the next left click would open the menu again
            statusItem.menu = nil
        } else {
            showSettings()
        }
    }

    /// The menu is rebuilt each time it opens, so a module's line is always current.
    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        let head = NSMenuItem(title: "pulpfixer", action: nil, keyEquivalent: "")
        head.isEnabled = false
        menu.addItem(head)
        let createItem = NSMenuItem(title: "Create scratch, pipe or query...", action: #selector(openCreateScreen), keyEquivalent: "")
        createItem.target = self
        menu.addItem(createItem)
        let settingsItem = NSMenuItem(title: "Settings...", action: #selector(openSettingsWindow), keyEquivalent: "")
        settingsItem.target = self
        menu.addItem(settingsItem)
        if let why = problem {
            let item = NSMenuItem(title: why, action: nil, keyEquivalent: "")
            item.isEnabled = false
            menu.addItem(item)
            let fix = NSMenuItem(title: "Run: pf service install", action: nil, keyEquivalent: "")
            fix.isEnabled = false
            menu.addItem(fix)
        }
        menu.addItem(.separator())
        // a module that wants attention (an update is available) comes first
        let ordered = modules.filter { $0.attention != nil } + modules.filter { $0.attention == nil }
        for module in ordered {
            let line = NSMenuItem(title: "\(module.title): \(module.statusLine)", action: nil, keyEquivalent: "")
            line.isEnabled = false
            menu.addItem(line)
            for action in module.actions {
                let item = NSMenuItem(title: action.hint.isEmpty ? "   \(action.title)" : "   \(action.title)    \(action.hint)", action: #selector(runAction(_:)), keyEquivalent: "")
                item.target = self
                item.representedObject = ActionBox(action)
                menu.addItem(item)
            }
        }
        for f in failed {
            let line = NSMenuItem(title: "\(f.id): \(f.why)", action: nil, keyEquivalent: "")
            line.isEnabled = false
            menu.addItem(line)
        }
        menu.addItem(.separator())
        // permissions the app may be missing: each opens its System Settings pane
        let perms = NSMenuItem(title: "Permissions", action: nil, keyEquivalent: "")
        perms.isEnabled = false
        menu.addItem(perms)
        if config?.modules["switcher"]?.chrome == true {
            let automation = NSMenuItem(title: "   Control Google Chrome (Automation)...", action: #selector(openAutomation), keyEquivalent: "")
            automation.target = self
            menu.addItem(automation)
        }
        let loginItems = NSMenuItem(title: "   Allow in the Background (Login Items)...", action: #selector(openLoginItems), keyEquivalent: "")
        loginItems.target = self
        menu.addItem(loginItems)
        menu.addItem(.separator())
        let restart = NSMenuItem(title: "Restart pulpfixer", action: #selector(restart), keyEquivalent: "")
        restart.target = self
        menu.addItem(restart)
        let quit = NSMenuItem(title: "Quit pulpfixer", action: #selector(quit), keyEquivalent: "")
        quit.target = self
        menu.addItem(quit)
    }

    private final class ActionBox {
        let action: ModuleAction
        init(_ action: ModuleAction) { self.action = action }
    }

    @objc private func runAction(_ sender: NSMenuItem) {
        (sender.representedObject as? ActionBox)?.action.run()
    }

    @objc private func openAutomation() { openSettings(config, "automation") }
    @objc private func openLoginItems() { openSettings(config, "loginItems") }

    /// launchd restarts a process that exits with an error (KeepAlive), which also reloads `service.json`.
    @objc func restart() {
        for m in modules { m.stop() }
        exit(1)
    }

    /// Exit 0: launchd leaves it stopped until the next login or `pf service restart`.
    @objc func quit() {
        for m in modules { m.stop() }
        NSApp.terminate(nil)
    }
}
