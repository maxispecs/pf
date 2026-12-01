// The window switcher module of the pulpfixer service: a floating panel over every Space that lists the open
// Cursor windows (what `pf switcher list --json` prints), each with its project logo and tone color, plus the
// folders from Cursor's history, which it opens in a new window.
//
// Two categories, shown as small pills under the search field: Active (the open windows, the default each time the
// panel opens) and Recent (folders from Cursor's history with no window, last used first). Left and right arrows switch
// between them while the search field is empty.
//
// Type to filter (the search covers both categories), up/down arrows and Enter to switch, Esc or a click elsewhere to
// close, Cmd+1...9 to jump.
// No logic about repos lives here: pf gathers the data and keeps the order of last use. The only commands this
// module runs are `pf switcher list --json`, `cursor <folder>` (or `open -a Cursor <folder>`) and
// `pf switcher record <folder>`, all without a shell, and the folder must be an absolute path that pf itself printed.

import AppKit
import Carbon

// MARK: - Data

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
    var open: Bool?

    var isOpen: Bool { open ?? true }
}

struct WindowList: Decodable {
    let schema: Int
    let windows: [WindowItem]
}

let supportedListSchema = 1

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

// MARK: - Categories

enum Category {
    case active, recent

    var title: String { self == .active ? "Active" : "Recent" }
}

/// A small pill: the category name and its count, highlighted while it is the selected one.
final class PillView: NSView {
    private let label = NSTextField(labelWithString: "")

    init() {
        super.init(frame: .zero)
        wantsLayer = true
        layer?.cornerRadius = 9
        label.font = NSFont.systemFont(ofSize: 11.5, weight: .medium)
        label.translatesAutoresizingMaskIntoConstraints = false
        addSubview(label)
        NSLayoutConstraint.activate([
            label.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 10),
            label.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -10),
            label.centerYAnchor.constraint(equalTo: centerYAnchor),
            heightAnchor.constraint(equalToConstant: 20),
        ])
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    func update(_ text: String, selected: Bool) {
        label.stringValue = text
        label.textColor = selected ? .labelColor : .secondaryLabelColor
        layer?.backgroundColor = selected ? NSColor.labelColor.withAlphaComponent(0.16).cgColor : NSColor.clear.cgColor
    }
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
    let config: ServiceConfig
    var all: [WindowItem] = []
    var shown: [WindowItem] = []
    var message = "Loading Cursor windows..."
    var query = ""
    var category: Category = .active
    var loading = false
    var openedFromCursor = false

    let panel: SwitcherPanel
    let field = NSTextField()
    let activePill = PillView()
    let recentPill = PillView()
    let status = NSTextField(labelWithString: "")
    let table = NSTableView()
    let scroll = NSScrollView()
    let rowHeight: CGFloat = 52
    let width: CGFloat = 580
    let headerHeight: CGFloat = 86

    init(config: ServiceConfig) {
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

        activePill.translatesAutoresizingMaskIntoConstraints = false
        recentPill.translatesAutoresizingMaskIntoConstraints = false
        let hint = NSTextField(labelWithString: "\u{2190} \u{2192}")
        hint.font = NSFont.systemFont(ofSize: 11)
        hint.textColor = .tertiaryLabelColor
        hint.translatesAutoresizingMaskIntoConstraints = false

        for v in [field, activePill, recentPill, hint, rule, scroll, status] { blur.addSubview(v) }
        NSLayoutConstraint.activate([
            field.topAnchor.constraint(equalTo: blur.topAnchor, constant: 16),
            field.leadingAnchor.constraint(equalTo: blur.leadingAnchor, constant: 24),
            field.trailingAnchor.constraint(equalTo: blur.trailingAnchor, constant: -24),
            field.heightAnchor.constraint(equalToConstant: 30),
            activePill.topAnchor.constraint(equalTo: field.bottomAnchor, constant: 6),
            activePill.leadingAnchor.constraint(equalTo: blur.leadingAnchor, constant: 18),
            recentPill.leadingAnchor.constraint(equalTo: activePill.trailingAnchor, constant: 4),
            recentPill.centerYAnchor.constraint(equalTo: activePill.centerYAnchor),
            hint.trailingAnchor.constraint(equalTo: blur.trailingAnchor, constant: -24),
            hint.centerYAnchor.constraint(equalTo: activePill.centerYAnchor),
            rule.topAnchor.constraint(equalTo: activePill.bottomAnchor, constant: 8),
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
        category = .active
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
        // with nothing typed: the selected category, Active (open windows) or Recent (history folders with no window),
        // both already in pf's order of last use. Typing searches both, open windows first, so a folder that is not
        // open yet can be opened in a new window
        shown = query.isEmpty ? all.filter { $0.isOpen == (category == .active) } : all.filter { matches($0, query) }
        updatePills()
        table.reloadData()
        var empty = ""
        if shown.isEmpty {
            if all.isEmpty { empty = message }
            else if !query.isEmpty { empty = "No window or recent folder matches" }
            else { empty = category == .active ? "No Cursor windows are open" : "No other recent folders" }
        }
        status.stringValue = empty
        status.isHidden = !shown.isEmpty
        resize()
        if !shown.isEmpty {
            // in Active the first row is the window that was active; from inside Cursor that is the one you are in
            let first = (openedFromCursor && query.isEmpty && category == .active && shown.count > 1) ? 1 : 0
            table.selectRowIndexes(IndexSet(integer: first), byExtendingSelection: false)
            table.scrollRowToVisible(first)
        }
    }

    /// Counts in the pills; while searching no category is selected, because the search covers both.
    func updatePills() {
        let open = all.filter { $0.isOpen }.count
        let recent = all.count - open
        let searching = !query.isEmpty
        activePill.update("\(Category.active.title) \(open)", selected: !searching && category == .active)
        recentPill.update("\(Category.recent.title) \(recent)", selected: !searching && category == .recent)
    }

    /// Left and right arrows: Active <-> Recent, no wrap. Only with nothing typed, so the arrows still move the caret.
    func switchCategory(_ delta: Int) -> Bool {
        guard field.stringValue.isEmpty else { return false }
        let next: Category = delta > 0 ? .recent : .active
        if next != category {
            category = next
            applyFilter()
        }
        return true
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
        // the chosen one leads at once; pf's list catches up once the pick is in its log
        var used = item
        used.open = true
        all.removeAll { $0.path == item.path }
        all.insert(used, at: 0)
        let record = config.pf + ["switcher", "record", item.path]
        let path = config.path
        DispatchQueue.global(qos: .userInitiated).async { _ = run(argv, path: path) }
        DispatchQueue.global(qos: .utility).async { _ = run(record, path: path) }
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
        case #selector(NSResponder.moveRight(_:)):
            return switchCategory(1)
        case #selector(NSResponder.moveLeft(_:)):
            return switchCategory(-1)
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


// MARK: - Module

/// The `switcher` module: owns the panel and its hotkey.
final class SwitcherModule: ServiceModule {
    let id = "switcher"
    let title = "Window switcher"
    private(set) var statusLine = "not started"
    private var switcher: Switcher?
    private var hotkeyText = ""

    var actions: [ModuleAction] {
        guard let switcher = switcher else { return [] }
        return [ModuleAction(title: "Switch Cursor window", hint: hotkeyText, run: { switcher.toggle() })]
    }

    func start(config: ServiceConfig, options: ModuleOptions) -> String? {
        guard let hotkey = options.hotkey else {
            statusLine = "no hotkey in service.json (pf service install)"
            return statusLine
        }
        let panel = Switcher(config: config)
        let registered = HotkeyCenter.shared.register(hotkey, owner: id) { panel.toggle() }
        if registered != noErr {
            statusLine = "could not register \(hotkey.text) (another app may use it: pf switcher config set <hotkey>)"
            return statusLine
        }
        switcher = panel
        hotkeyText = hotkey.text
        statusLine = "ready on \(hotkey.text)"
        return nil
    }

    func stop() {
        HotkeyCenter.shared.unregister(owner: id)
        switcher = nil
        statusLine = "stopped"
    }
}
