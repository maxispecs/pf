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

/// What `service.json` may hold for one module. A module reads the fields it knows; a field it does not know is ignored.
struct ModuleOptions: Decodable {
    let hotkey: HotkeySpec?
    /// the switcher: show the Chrome category (`pf suite enable chrome` turned it on)
    let chrome: Bool?
    /// updates: minutes between two checks of the registry (0: only when asked from the menu)
    let intervalMinutes: Int?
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

func loadServiceConfig() -> (ServiceConfig?, String?) {
    let url = serviceFolder().appendingPathComponent("service.json")
    guard let data = try? Data(contentsOf: url) else { return (nil, "cannot read \(url.path)") }
    guard let cfg = try? JSONDecoder().decode(ServiceConfig.self, from: data), cfg.schema == supportedServiceSchema else {
        return (nil, "\(url.path) is not a config this build understands")
    }
    return (cfg, nil)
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
    private var config: ServiceConfig?
    private var problem: String?
    private var modules: [ServiceModule] = []
    private var failed: [(id: String, why: String)] = []
    private let statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)

    func applicationDidFinishLaunching(_ notification: Notification) {
        let loaded = loadServiceConfig()
        config = loaded.0
        problem = loaded.1
        if let why = problem { log(why + " (reinstall: pf service install)") }
        NotificationCenter.default.addObserver(self, selector: #selector(attentionChanged), name: .moduleAttentionChanged, object: nil)
        if let config = config { startModules(config) }
        buildStatusItem()
        log("ready: " + (modules.isEmpty ? "no module running" : modules.map { "\($0.id) \($0.statusLine)" }.joined(separator: "; ")))
    }

    private func startModules(_ config: ServiceConfig) {
        let known = knownModules()
        for (id, options) in config.modules.sorted(by: { $0.key < $1.key }) {
            guard let make = known[id] else {
                log("unknown module \"\(id)\": this build does not have it (pf update rebuilds the service)")
                failed.append((id, "not in this build: pf update"))
                continue
            }
            let module = make()
            if let why = module.start(config: config, options: options) {
                log("\(id): \(why)")
                failed.append((id, why))
            } else {
                modules.append(module)
            }
        }
    }

    // MARK: menu bar

    /// The logo as a template image (`menubar.png` 18 px and `menubar@2x.png` 36 px in Contents/Resources, both 18 pt
    /// tall), so macOS tints it for light, dark and highlighted bars. Nil when the files are missing: the caller then
    /// falls back to a system symbol.
    private func menuBarIcon() -> NSImage? {
        let points = NSSize(width: 18, height: 18)
        let img = NSImage(size: points)
        for name in ["menubar", "menubar@2x"] {
            guard let url = Bundle.main.url(forResource: name, withExtension: "png"),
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

    private func buildStatusItem() {
        refreshIcon()
        let menu = NSMenu()
        menu.delegate = self
        statusItem.menu = menu
    }

    /// The menu is rebuilt each time it opens, so a module's line is always current.
    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        let head = NSMenuItem(title: "pulpfixer", action: nil, keyEquivalent: "")
        head.isEnabled = false
        menu.addItem(head)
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

    /// launchd restarts a process that exits with an error (KeepAlive), which also reloads `service.json`.
    @objc private func restart() {
        for m in modules { m.stop() }
        exit(1)
    }

    /// Exit 0: launchd leaves it stopped until the next login or `pf service restart`.
    @objc private func quit() {
        for m in modules { m.stop() }
        NSApp.terminate(nil)
    }
}
