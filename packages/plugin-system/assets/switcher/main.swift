// pf switcher: the native helper of `pf switcher`. pf compiles this file (`pf switcher install`), nothing else.
//
// A system-wide hotkey opens a floating panel over every Space. It lists the open Cursor windows (what
// `pf switcher list --json` prints), each with its project logo and tone color; type to filter, arrows
// and Enter to switch, Esc or a click elsewhere to close, Cmd+1...9 to jump.
//
// This file holds no logic about repos: pf gathers the data and writes `helper.json` next to the app.
// The only commands it runs are `pf switcher list --json` and `cursor <folder>` (or `open -a Cursor <folder>`),
// both without a shell, and the folder must be an absolute path that pf itself printed.

import AppKit
import Carbon

// MARK: - Data

struct HelperConfig: Decodable {
    struct Hotkey: Decodable {
        let modifiers: [String]
        let keyCode: Int
        let text: String
    }
    let schema: Int
    let hotkey: Hotkey
    let pf: [String]
    let cursor: String?
    let path: String
}

struct LatestAgent: Decodable {
    let title: String
    let status: String
}

struct AgentsInfo: Decodable {
    let running: Int
    let latest: LatestAgent?
}

struct WindowItem: Decodable {
    let path: String
    let name: String
    let color: String
    let logo: String?
    let active: Bool
    // added later in schema 1: an older pf leaves them out
    let agents: AgentsInfo?
    /// false: only in Cursor's history, choosing it opens a new window
    let open: Bool?

    var isOpen: Bool { open ?? true }
}

struct WindowList: Decodable {
    let schema: Int
    let windows: [WindowItem]
}

let supportedHelperSchema = 1
let supportedListSchema = 1

func log(_ message: String) {
    FileHandle.standardError.write(Data("pf-switcher: \(message)\n".utf8))
}

func loadConfig() -> HelperConfig? {
    // helper.json sits next to PfSwitcher.app
    let url = Bundle.main.bundleURL.deletingLastPathComponent().appendingPathComponent("helper.json")
    guard let data = try? Data(contentsOf: url) else {
        log("cannot read \(url.path)")
        return nil
    }
    guard let cfg = try? JSONDecoder().decode(HelperConfig.self, from: data), cfg.schema == supportedHelperSchema else {
        log("\(url.path) is not a helper config this build understands (reinstall: pf switcher install)")
        return nil
    }
    return cfg
}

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

// MARK: - Row

/// Draws the selection and the left bar in the project's tone color.
final class TintRowView: NSTableRowView {
    var tint: NSColor = .systemGray

    override var isEmphasized: Bool {
        get { true }
        set {}
    }

    override func drawBackground(in dirtyRect: NSRect) {
        let bar = NSRect(x: 12, y: 11, width: 3, height: max(0, bounds.height - 22))
        tint.withAlphaComponent(0.9).setFill()
        NSBezierPath(roundedRect: bar, xRadius: 1.5, yRadius: 1.5).fill()
    }

    override func drawSelection(in dirtyRect: NSRect) {
        let r = bounds.insetBy(dx: 6, dy: 3)
        let path = NSBezierPath(roundedRect: r, xRadius: 9, yRadius: 9)
        tint.withAlphaComponent(0.26).setFill()
        path.fill()
        tint.withAlphaComponent(0.85).setStroke()
        path.lineWidth = 1.5
        path.stroke()
    }
}

/// The logo, or a tinted square with the project's first letter when there is none.
func logoImage(for item: WindowItem, size: CGFloat) -> NSImage {
    if let logo = item.logo, logo.hasPrefix("/"), let img = NSImage(contentsOfFile: logo) { return img }
    let tint = color(hex: item.color)
    let letter = String(item.name.first ?? "?").uppercased()
    return NSImage(size: NSSize(width: size, height: size), flipped: false) { rect in
        tint.setFill()
        NSBezierPath(roundedRect: rect, xRadius: 8, yRadius: 8).fill()
        let attrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: size * 0.5, weight: .semibold),
            .foregroundColor: NSColor.white,
        ]
        let text = NSAttributedString(string: letter, attributes: attrs)
        let ts = text.size()
        text.draw(at: NSPoint(x: rect.midX - ts.width / 2, y: rect.midY - ts.height / 2))
        return true
    }
}

/// `● 2 running  ·  title` (green) while agents run, `○ title` otherwise, `○ no agents yet` for a project without chats.
func agentLine(_ agents: AgentsInfo?) -> NSAttributedString {
    let small = NSFont.systemFont(ofSize: 11.5)
    let line = NSMutableAttributedString()
    let running = agents?.running ?? 0
    if running > 0 {
        line.append(NSAttributedString(
            string: "\u{25CF} \(running) running",
            attributes: [.font: NSFont.systemFont(ofSize: 11.5, weight: .semibold), .foregroundColor: NSColor.systemGreen]))
        if let latest = agents?.latest {
            line.append(NSAttributedString(string: "  \u{00B7}  " + latest.title, attributes: [.font: small, .foregroundColor: NSColor.secondaryLabelColor]))
        }
    } else if let latest = agents?.latest {
        line.append(NSAttributedString(string: "\u{25CB} ", attributes: [.font: small, .foregroundColor: NSColor.tertiaryLabelColor]))
        line.append(NSAttributedString(string: latest.title, attributes: [.font: small, .foregroundColor: NSColor.secondaryLabelColor]))
    } else {
        line.append(NSAttributedString(string: "\u{25CB} no agents yet", attributes: [.font: small, .foregroundColor: NSColor.tertiaryLabelColor]))
    }
    return line
}

final class RowCell: NSView {
    init(item: WindowItem, index: Int) {
        super.init(frame: .zero)
        let icon = NSImageView()
        icon.image = logoImage(for: item, size: 32)
        icon.imageScaling = .scaleProportionallyUpOrDown
        icon.wantsLayer = true
        icon.layer?.cornerRadius = 8
        icon.layer?.masksToBounds = true
        icon.alphaValue = item.isOpen ? 1 : 0.7
        icon.translatesAutoresizingMaskIntoConstraints = false

        // line 1: the project, then its folder in a lighter weight
        let title = NSMutableAttributedString(
            string: item.name,
            attributes: [.font: NSFont.systemFont(ofSize: 14, weight: .semibold), .foregroundColor: NSColor.labelColor])
        title.append(NSAttributedString(
            string: "   " + shortPath(item.path),
            attributes: [.font: NSFont.systemFont(ofSize: 11), .foregroundColor: NSColor.tertiaryLabelColor]))
        let name = NSTextField(labelWithAttributedString: title)
        name.lineBreakMode = .byTruncatingTail
        name.translatesAutoresizingMaskIntoConstraints = false

        // line 2: are agents running here, and the agent added last
        let sub = NSTextField(labelWithAttributedString: agentLine(item.agents))
        sub.lineBreakMode = .byTruncatingTail
        sub.translatesAutoresizingMaskIntoConstraints = false

        // an open window shows its jump key, a folder from the history says what choosing it does
        let key = NSTextField(labelWithString: item.isOpen ? (index < 9 ? "\u{2318}\(index + 1)" : "") : "new window")
        key.font = NSFont.systemFont(ofSize: 11)
        key.textColor = .tertiaryLabelColor
        key.alignment = .right
        key.translatesAutoresizingMaskIntoConstraints = false

        for v in [icon, name, sub, key] { addSubview(v) }
        NSLayoutConstraint.activate([
            icon.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 24),
            icon.centerYAnchor.constraint(equalTo: centerYAnchor),
            icon.widthAnchor.constraint(equalToConstant: 32),
            icon.heightAnchor.constraint(equalToConstant: 32),
            key.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -18),
            key.centerYAnchor.constraint(equalTo: centerYAnchor),
            key.widthAnchor.constraint(equalToConstant: 72),
            name.leadingAnchor.constraint(equalTo: icon.trailingAnchor, constant: 12),
            name.trailingAnchor.constraint(equalTo: key.leadingAnchor, constant: -8),
            name.bottomAnchor.constraint(equalTo: centerYAnchor, constant: 1),
            sub.leadingAnchor.constraint(equalTo: name.leadingAnchor),
            sub.trailingAnchor.constraint(equalTo: name.trailingAnchor),
            sub.topAnchor.constraint(equalTo: centerYAnchor, constant: 2),
        ])
    }

    required init?(coder: NSCoder) { fatalError("not used") }
}

// MARK: - Panel

final class SwitcherPanel: NSPanel {
    var onCommandDigit: ((Int) -> Bool)?
    var onResignKey: (() -> Void)?

    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        if event.modifierFlags.intersection(.deviceIndependentFlagsMask) == .command,
           let ch = event.charactersIgnoringModifiers, let n = Int(ch), n >= 1, n <= 9,
           onCommandDigit?(n - 1) == true {
            return true
        }
        return super.performKeyEquivalent(with: event)
    }

    override func resignKey() {
        super.resignKey()
        onResignKey?()
    }
}

final class Switcher: NSObject, NSTextFieldDelegate, NSTableViewDataSource, NSTableViewDelegate {
    let config: HelperConfig
    var all: [WindowItem] = []
    var shown: [WindowItem] = []
    var message = "Loading Cursor windows..."
    var query = ""
    var loading = false
    var openedFromCursor = false

    let panel: SwitcherPanel
    let field = NSTextField()
    let status = NSTextField(labelWithString: "")
    let table = NSTableView()
    let scroll = NSScrollView()
    let rowHeight: CGFloat = 52
    let width: CGFloat = 580
    let headerHeight: CGFloat = 62

    init(config: HelperConfig) {
        self.config = config
        panel = SwitcherPanel(
            contentRect: NSRect(x: 0, y: 0, width: width, height: headerHeight + rowHeight),
            styleMask: [.borderless], backing: .buffered, defer: false)
        super.init()
        build()
    }

    func build() {
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.isReleasedWhenClosed = false
        panel.hidesOnDeactivate = false
        panel.onCommandDigit = { [weak self] i in self?.choose(i) ?? false }
        panel.onResignKey = { [weak self] in self?.hide(restoreFocus: false) }

        let blur = NSVisualEffectView()
        blur.material = .hudWindow
        blur.blendingMode = .behindWindow
        blur.state = .active
        blur.wantsLayer = true
        blur.layer?.cornerRadius = 16
        blur.layer?.masksToBounds = true
        panel.contentView = blur

        field.isBordered = false
        field.drawsBackground = false
        field.focusRingType = .none
        field.font = NSFont.systemFont(ofSize: 21, weight: .light)
        field.placeholderString = "Switch Cursor window or open a recent folder..."
        field.delegate = self
        field.translatesAutoresizingMaskIntoConstraints = false

        status.font = NSFont.systemFont(ofSize: 12)
        status.textColor = .secondaryLabelColor
        status.alignment = .center
        status.translatesAutoresizingMaskIntoConstraints = false

        let col = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("row"))
        col.resizingMask = .autoresizingMask
        table.addTableColumn(col)
        table.headerView = nil
        table.rowHeight = rowHeight
        table.intercellSpacing = .zero
        table.backgroundColor = .clear
        table.selectionHighlightStyle = .regular
        table.focusRingType = .none
        table.dataSource = self
        table.delegate = self
        table.target = self
        table.action = #selector(rowClicked)

        scroll.documentView = table
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = false
        scroll.translatesAutoresizingMaskIntoConstraints = false

        let rule = NSBox()
        rule.boxType = .separator
        rule.translatesAutoresizingMaskIntoConstraints = false

        for v in [field, rule, scroll, status] { blur.addSubview(v) }
        NSLayoutConstraint.activate([
            field.topAnchor.constraint(equalTo: blur.topAnchor, constant: 16),
            field.leadingAnchor.constraint(equalTo: blur.leadingAnchor, constant: 24),
            field.trailingAnchor.constraint(equalTo: blur.trailingAnchor, constant: -24),
            field.heightAnchor.constraint(equalToConstant: 30),
            rule.topAnchor.constraint(equalTo: field.bottomAnchor, constant: 14),
            rule.leadingAnchor.constraint(equalTo: blur.leadingAnchor),
            rule.trailingAnchor.constraint(equalTo: blur.trailingAnchor),
            scroll.topAnchor.constraint(equalTo: rule.bottomAnchor, constant: 2),
            scroll.leadingAnchor.constraint(equalTo: blur.leadingAnchor),
            scroll.trailingAnchor.constraint(equalTo: blur.trailingAnchor),
            scroll.bottomAnchor.constraint(equalTo: blur.bottomAnchor, constant: -4),
            status.centerXAnchor.constraint(equalTo: blur.centerXAnchor),
            status.centerYAnchor.constraint(equalTo: scroll.centerYAnchor),
            status.leadingAnchor.constraint(greaterThanOrEqualTo: blur.leadingAnchor, constant: 24),
        ])
    }

    // MARK: show and hide

    func toggle() {
        if panel.isVisible { hide(restoreFocus: true) } else { show() }
    }

    func show() {
        openedFromCursor = NSWorkspace.shared.frontmostApplication?.localizedName == "Cursor"
        field.stringValue = ""
        applyFilter()
        position()
        NSApp.activate(ignoringOtherApps: true)
        panel.makeKeyAndOrderFront(nil)
        panel.makeFirstResponder(field)
        refresh()
    }

    func hide(restoreFocus: Bool) {
        guard panel.isVisible else { return }
        panel.orderOut(nil)
        if restoreFocus { NSApp.hide(nil) }
    }

    func position() {
        let mouse = NSEvent.mouseLocation
        let screen = NSScreen.screens.first { NSMouseInRect(mouse, $0.frame, false) } ?? NSScreen.main ?? NSScreen.screens[0]
        let f = screen.visibleFrame
        let size = panel.frame.size
        panel.setFrameOrigin(NSPoint(x: f.midX - size.width / 2, y: f.maxY - size.height - f.height * 0.2))
    }

    func resize() {
        let rows = max(1, min(shown.count, 8))
        let height = headerHeight + CGFloat(rows) * rowHeight + 6
        var frame = panel.frame
        frame.origin.y += frame.height - height
        frame.size = NSSize(width: width, height: height)
        panel.setFrame(frame, display: true)
    }

    // MARK: data

    func refresh() {
        guard !loading else { return }
        loading = true
        let argv = config.pf + ["switcher", "list", "--json"]
        let path = config.path
        DispatchQueue.global(qos: .userInitiated).async {
            let data = run(argv, path: path)
            let list = data.flatMap { try? JSONDecoder().decode(WindowList.self, from: $0) }
            DispatchQueue.main.async {
                self.loading = false
                if let list = list, list.schema == supportedListSchema {
                    self.all = list.windows
                    self.message = list.windows.isEmpty ? "No Cursor windows are open" : ""
                } else {
                    self.all = []
                    self.message = list == nil ? "Could not run pf switcher list (is pf on this machine?)" : "Update pf: this helper is older than pf"
                }
                self.applyFilter()
            }
        }
    }

    func matches(_ item: WindowItem, _ query: String) -> Bool {
        if query.isEmpty { return true }
        let q = query.lowercased()
        let name = item.name.lowercased()
        if name.contains(q) || item.path.lowercased().contains(q) { return true }
        // letters in order: "pfm" finds "pulpfixer-monorepo"
        var it = name.makeIterator()
        for ch in q {
            var found = false
            while let n = it.next() { if n == ch { found = true; break } }
            if !found { return false }
        }
        return true
    }

    func applyFilter() {
        query = field.stringValue.trimmingCharacters(in: .whitespaces)
        // with nothing typed: the open windows. Typing also searches the folders from Cursor's history,
        // open windows first, so one that is not open yet can be opened in a new window
        shown = query.isEmpty ? all.filter { $0.isOpen } : all.filter { matches($0, query) }
        table.reloadData()
        status.stringValue = shown.isEmpty ? (all.isEmpty ? message : (query.isEmpty ? "No Cursor windows are open" : "No window or recent folder matches")) : ""
        status.isHidden = !shown.isEmpty
        resize()
        if !shown.isEmpty {
            // the first row is the window that was active; from inside Cursor that is the one you are in
            let first = (openedFromCursor && query.isEmpty && shown.count > 1) ? 1 : 0
            table.selectRowIndexes(IndexSet(integer: first), byExtendingSelection: false)
            table.scrollRowToVisible(first)
        }
    }

    // MARK: choosing

    func move(_ delta: Int) {
        guard !shown.isEmpty else { return }
        let next = max(0, min(shown.count - 1, table.selectedRow + delta))
        table.selectRowIndexes(IndexSet(integer: next), byExtendingSelection: false)
        table.scrollRowToVisible(next)
    }

    @discardableResult
    func choose(_ index: Int) -> Bool {
        guard index >= 0, index < shown.count else { return false }
        open(shown[index])
        return true
    }

    @objc func rowClicked() {
        if table.clickedRow >= 0 { choose(table.clickedRow) }
    }

    func open(_ item: WindowItem) {
        // only an absolute path that pf printed; never an option
        guard item.path.hasPrefix("/") else { return }
        panel.orderOut(nil)
        // an open window is focused by `cursor <folder>`; a folder from the history gets a window of its own (`-n`)
        let argv: [String]
        if let cursor = config.cursor {
            argv = item.isOpen ? [cursor, item.path] : [cursor, "-n", item.path]
        } else {
            argv = ["/usr/bin/open", "-a", "Cursor", item.path]
        }
        let path = config.path
        DispatchQueue.global(qos: .userInitiated).async { _ = run(argv, path: path) }
    }

    // MARK: table

    func numberOfRows(in tableView: NSTableView) -> Int { shown.count }

    func tableView(_ tableView: NSTableView, rowViewForRow row: Int) -> NSTableRowView? {
        let v = TintRowView()
        v.tint = color(hex: shown[row].color)
        return v
    }

    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
        RowCell(item: shown[row], index: row)
    }

    // MARK: field

    func controlTextDidChange(_ obj: Notification) { applyFilter() }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy selector: Selector) -> Bool {
        switch selector {
        case #selector(NSResponder.moveDown(_:)), #selector(NSResponder.insertTab(_:)):
            move(1)
        case #selector(NSResponder.moveUp(_:)), #selector(NSResponder.insertBacktab(_:)):
            move(-1)
        case #selector(NSResponder.insertNewline(_:)):
            choose(table.selectedRow)
        case #selector(NSResponder.cancelOperation(_:)):
            hide(restoreFocus: true)
        default:
            return false
        }
        return true
    }
}

// MARK: - Hotkey and main

func carbonModifiers(_ names: [String]) -> UInt32 {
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

final class AppDelegate: NSObject, NSApplicationDelegate {
    var switcher: Switcher?
    var hotKeyRef: EventHotKeyRef?

    func applicationDidFinishLaunching(_ notification: Notification) {
        guard let config = loadConfig() else { exit(0) }  // exit 0: launchd must not restart it in a loop
        let switcher = Switcher(config: config)
        self.switcher = switcher
        SwitcherHost.shared = switcher

        var spec = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        InstallEventHandler(GetApplicationEventTarget(), { _, _, _ in
            DispatchQueue.main.async { SwitcherHost.shared?.toggle() }
            return noErr
        }, 1, &spec, nil, nil)

        let id = EventHotKeyID(signature: OSType(0x50465357), id: 1)  // 'PFSW'
        let status = RegisterEventHotKey(
            UInt32(config.hotkey.keyCode), carbonModifiers(config.hotkey.modifiers), id,
            GetApplicationEventTarget(), 0, &hotKeyRef)
        if status != noErr {
            log("could not register \(config.hotkey.text) (error \(status)); another app may use it: pf switcher config set <hotkey>")
            exit(0)
        }
        log("ready on \(config.hotkey.text)")
    }
}

enum SwitcherHost {
    static var shared: Switcher?
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = AppDelegate()
app.delegate = delegate
app.run()
