// The Settings window of the pulpfixer service: a small window (a sidebar of categories on the left and one page on the right)
// that the menu bar item "Settings..." and `pf service open` show. Each category is a tab: Create (the main screen: make a scratch,
// a pipe or a query, locally or in a new repo, and open it in Cursor; `create.swift`), Library (the scratch actions made here, the
// scratch, pipe and query repos, and the packages imported from the registry), and what pf already keeps: General (the hotkey and the new-repos folder), Modules,
// Permissions, Updates and Service.
//
// Rules (the same as the rest of the service): this file holds mechanism only. Values, defaults, descriptions and validation come
// from pf (`pf suite config --json`, `pf service status --json`); a change is a pf command run without a shell, never a write to
// a config file from here. The app has no Dock icon and keeps none while this window is open.

import AppKit

// MARK: - Small views

/// A button that runs a closure.
final class ActionButton: NSButton {
    private var handler: (() -> Void)?

    convenience init(_ title: String, _ handler: @escaping () -> Void) {
        self.init(frame: .zero)
        self.title = title
        self.handler = handler
        bezelStyle = .rounded
        target = self
        action = #selector(fire)
    }

    @objc private func fire() { handler?() }
}

/// A small icon button. `symbol` is an SF Symbol name.
final class IconButton: NSButton {
    private var handler: (() -> Void)?

    convenience init(symbol: String, help: String, _ handler: @escaping () -> Void) {
        self.init(frame: .zero)
        self.handler = handler
        bezelStyle = .rounded
        image = NSImage(systemSymbolName: symbol, accessibilityDescription: help)
        imagePosition = .imageOnly
        toolTip = help
        target = self
        action = #selector(fire)
    }

    @objc private func fire() { handler?() }
}

/// The list icon. Its menu is the lines it was given (`pf <command>`, with the summary as the tooltip).
final class ListButton: NSButton {
    private var lines: [(title: String, detail: String)] = []

    convenience init(_ lines: [(title: String, detail: String)]) {
        self.init(frame: .zero)
        self.lines = lines
        bezelStyle = .rounded
        image = NSImage(systemSymbolName: "list.bullet", accessibilityDescription: "List commands")
        imagePosition = .imageOnly
        toolTip = "List commands"
        target = self
        action = #selector(showList)
    }

    @objc private func showList() {
        let menu = NSMenu()
        if lines.isEmpty {
            let item = NSMenuItem(title: "No pf commands", action: nil, keyEquivalent: "")
            item.isEnabled = false
            menu.addItem(item)
        } else {
            for line in lines {
                let item = NSMenuItem(title: line.title, action: #selector(keepList), keyEquivalent: "")
                item.target = self
                item.toolTip = line.detail
                menu.addItem(item)
            }
        }
        menu.popUp(positioning: nil, at: NSPoint(x: 0, y: bounds.height + 4), in: self)
    }

    /// Choosing a line only closes the menu: the list is there to read.
    @objc private func keepList() {}
}

/// A segmented control that runs a closure with the chosen segment.
final class SegmentControl: NSSegmentedControl {
    private var handler: ((Int) -> Void)?

    convenience init(_ labels: [String], selected: Int, _ handler: @escaping (Int) -> Void) {
        self.init(frame: .zero)
        segmentCount = labels.count
        for (index, label) in labels.enumerated() { setLabel(label, forSegment: index) }
        trackingMode = .selectOne
        selectedSegment = selected
        self.handler = handler
        target = self
        action = #selector(fire)
    }

    @objc private func fire() { handler?(selectedSegment) }
}

/// A pop-up list that runs a closure with the chosen title.
final class PopUpControl: NSPopUpButton {
    private var handler: ((String) -> Void)?

    convenience init(_ titles: [String], selected: String, _ handler: @escaping (String) -> Void) {
        self.init(frame: .zero, pullsDown: false)
        addItems(withTitles: titles)
        selectItem(withTitle: selected)
        self.handler = handler
        target = self
        action = #selector(fire)
    }

    @objc private func fire() { if let title = titleOfSelectedItem { handler?(title) } }
}

/// A check box that runs a closure with its new state.
final class CheckControl: NSButton {
    private var handler: ((Bool) -> Void)?

    convenience init(_ title: String, on: Bool, _ handler: @escaping (Bool) -> Void) {
        self.init(frame: .zero)
        self.title = title
        setButtonType(.switch)
        state = on ? .on : .off
        self.handler = handler
        target = self
        action = #selector(fire)
    }

    @objc private func fire() { handler?(state == .on) }
}

/// The answers of the pf calls that run side by side (each is written once, from its own queue).
final class PfAnswers {
    private let lock = NSLock()
    private var values: [String: PfResult] = [:]

    func set(_ key: String, _ value: PfResult?) {
        lock.lock()
        defer { lock.unlock() }
        values[key] = value
    }

    func get(_ key: String) -> PfResult? {
        lock.lock()
        defer { lock.unlock() }
        return values[key]
    }
}

/// A rounded panel behind a section; its colors follow light and dark mode (`updateLayer` runs again when the appearance changes).
final class CardView: NSView {
    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.cornerRadius = 10
        layer?.borderWidth = 1
    }

    required init?(coder: NSCoder) { nil }

    override var wantsUpdateLayer: Bool { true }

    override func updateLayer() {
        effectiveAppearance.performAsCurrentDrawingAppearance {
            layer?.backgroundColor = NSColor.controlBackgroundColor.cgColor
            layer?.borderColor = NSColor.separatorColor.cgColor
        }
    }
}

/// A thin line in the separator color, with no size of its own (the caller gives its width or height).
final class LineView: NSView {
    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
    }

    required init?(coder: NSCoder) { nil }

    override var wantsUpdateLayer: Bool { true }

    override func updateLayer() {
        effectiveAppearance.performAsCurrentDrawingAppearance {
            layer?.backgroundColor = NSColor.separatorColor.cgColor
        }
    }
}

/// A view whose origin is at the top, so a scroll view starts at the top of its content.
final class FlippedView: NSView {
    override var isFlipped: Bool { true }
}

func makeLabel(_ text: String, size: CGFloat = 13, weight: NSFont.Weight = .regular, color: NSColor = .labelColor, wraps: Bool = false) -> NSTextField {
    let field = NSTextField(labelWithString: text)
    field.font = NSFont.systemFont(ofSize: size, weight: weight)
    field.textColor = color
    field.isSelectable = false
    if wraps {
        field.lineBreakMode = .byWordWrapping
        field.maximumNumberOfLines = 0
        field.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    }
    return field
}

func vertical(_ views: [NSView], spacing: CGFloat) -> NSStackView {
    let stack = NSStackView(views: views)
    stack.orientation = .vertical
    stack.alignment = .leading
    stack.spacing = spacing
    stack.translatesAutoresizingMaskIntoConstraints = false
    return stack
}

func horizontal(_ views: [NSView], spacing: CGFloat) -> NSStackView {
    let stack = NSStackView(views: views)
    stack.orientation = .horizontal
    stack.alignment = .centerY
    stack.spacing = spacing
    stack.translatesAutoresizingMaskIntoConstraints = false
    return stack
}

// MARK: - Running pf

struct PfResult {
    let status: Int32
    let stdout: Data
    let stderr: String

    /// What to show when pf failed: the text after `error` on its error line (stderr starts with pf's banner), else its last line.
    var failure: String {
        let lines = stderr.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
        if let line = lines.first(where: { $0.hasPrefix("error") }) {
            let text = line.dropFirst("error".count).trimmingCharacters(in: CharacterSet(charactersIn: ": \t"))
            if !text.isEmpty { return text }
        }
        return lines.last ?? "pf exited with status \(status)"
    }
}

/// Runs pf (argv without a shell) and keeps the exit status and what it printed. Call it off the main thread.
func runPf(_ argv: [String], path: String) -> PfResult? {
    guard let first = argv.first else { return nil }
    let p = Process()
    p.executableURL = URL(fileURLWithPath: first)
    p.arguments = Array(argv.dropFirst())
    var env = ProcessInfo.processInfo.environment
    env["PATH"] = path
    p.environment = env
    let out = Pipe()
    let err = Pipe()
    p.standardOutput = out
    p.standardError = err
    var errData = Data()
    let errDone = DispatchSemaphore(value: 0)
    err.fileHandleForReading.readabilityHandler = { handle in
        let chunk = handle.availableData
        if chunk.isEmpty {
            handle.readabilityHandler = nil
            errDone.signal()
        } else {
            errData.append(chunk)
        }
    }
    do { try p.run() } catch { return nil }
    let data = out.fileHandleForReading.readDataToEndOfFile()
    p.waitUntilExit()
    errDone.wait()
    return PfResult(status: p.terminationStatus, stdout: data, stderr: String(data: errData, encoding: .utf8) ?? "")
}

// MARK: - The window

/// One setting as `pf suite config --json` describes it.
struct PfSetting {
    let key: String
    let description: String
    let value: String
    let resolved: String
    let def: String
    let source: String
}

/// The categories of the window: one tab in the sidebar and one page each. A new category is one case here, a `render` line and its rows.
enum SettingsPage: CaseIterable {
    case create, library, general, modules, permissions, updates, service

    var title: String {
        switch self {
        case .create: return "Create"
        case .library: return "Library"
        case .general: return "General"
        case .modules: return "Modules"
        case .permissions: return "Permissions"
        case .updates: return "Updates"
        case .service: return "Service"
        }
    }

    var symbol: String {
        switch self {
        case .create: return "plus.square.on.square"
        case .library: return "tray.full"
        case .general: return "gearshape"
        case .modules: return "square.grid.2x2"
        case .permissions: return "lock.shield"
        case .updates: return "arrow.triangle.2.circlepath"
        case .service: return "menubar.rectangle"
        }
    }

    /// One line under the page title.
    var summary: String {
        switch self {
        case .create: return "Start a scratch, a pipe or a query, locally or in a new repo, and open it in Cursor."
        case .library: return "The scratch actions you made, the scratch, pipe and query repos, and the packages imported from the registry."
        case .general: return "How pulpfixer behaves and where it puts things."
        case .modules: return "What the service does in the background."
        case .permissions: return "What macOS has to allow for pulpfixer to work."
        case .updates: return "Whether a newer pf is available."
        case .service: return "The menu bar app itself."
        }
    }
}

final class SettingsWindowController: NSObject, NSWindowDelegate, NSTextFieldDelegate {
    unowned let host: ServiceApp
    var window: NSWindow?
    private let stack = NSStackView()
    private var page: SettingsPage = .create
    private var scroll: NSScrollView?
    private var sidebarButtons: [SettingsPage: NSButton] = [:]

    /// What pf said last (nil until the first answer arrives).
    var settings: [String: PfSetting] = [:]

    /// The Create and Library screens (create.swift).
    let create = CreateModel()
    private var signing: String?
    private var running: Bool?
    private var loadFailure: String?
    private var loading = false

    /// What the user typed and has not saved, per setting key; messages and busy marks likewise.
    var drafts: [String: String] = [:]
    private var messages: [String: String] = [:]
    private var busy: Set<String> = []
    private var saveButtons: [String: NSButton] = [:]
    private var needsRender = false

    /// The settings shown in General, as sections in this order: a section title, then its settings with the names the window gives them.
    private let general: [(section: String, key: String, title: String)] = [
        ("Window switcher", "switcherHotkey", "Hotkey"),
        ("Repositories", "reposDir", "Folder for new repos"),
    ]

    init(host: ServiceApp) {
        self.host = host
        super.init()
        NotificationCenter.default.addObserver(self, selector: #selector(stateChanged), name: .moduleAttentionChanged, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(stateChanged), name: .serviceStateChanged, object: nil)
    }

    // MARK: showing

    /// Show the window; `page` picks a category (the menu bar's "Create..."), else the last one stays.
    func show(page target: SettingsPage? = nil) {
        if let target = target { page = target }
        if window == nil { buildWindow() }
        guard let window = window else { return }
        // a fresh look every time the window opens; the drawn page is replaced when pf answers
        render(force: true)
        loadData()
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
    }

    private func buildWindow() {
        let win = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 780, height: 600),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered, defer: false)
        win.title = "pulpfixer"
        win.isReleasedWhenClosed = false
        win.minSize = NSSize(width: 620, height: 420)
        win.delegate = self
        // centered the first time, then where the user left it
        let saved = UserDefaults.standard.string(forKey: "NSWindow Frame PulpfixerSettings") != nil

        let root = NSView()
        win.contentView = root

        let sidebar = NSVisualEffectView()
        sidebar.material = .sidebar
        sidebar.blendingMode = .behindWindow
        sidebar.state = .followsWindowActiveState
        sidebar.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(sidebar)

        let items = SettingsPage.allCases.map { sidebarItem($0) }
        let list = vertical(items, spacing: 4)
        sidebar.addSubview(list)

        // not an NSBox separator: its intrinsic height of 1 would make the window shrink to nothing
        let divider = LineView()
        divider.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(divider)

        let scroll = NSScrollView()
        scroll.hasVerticalScroller = true
        scroll.drawsBackground = false
        scroll.borderType = .noBorder
        scroll.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(scroll)
        self.scroll = scroll

        let doc = FlippedView()
        doc.translatesAutoresizingMaskIntoConstraints = false
        scroll.documentView = doc

        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 18
        stack.translatesAutoresizingMaskIntoConstraints = false
        doc.addSubview(stack)

        NSLayoutConstraint.activate([
            sidebar.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            sidebar.topAnchor.constraint(equalTo: root.topAnchor),
            sidebar.bottomAnchor.constraint(equalTo: root.bottomAnchor),
            sidebar.widthAnchor.constraint(equalToConstant: 176),
            list.topAnchor.constraint(equalTo: sidebar.topAnchor, constant: 14),
            list.leadingAnchor.constraint(equalTo: sidebar.leadingAnchor, constant: 10),
            list.trailingAnchor.constraint(equalTo: sidebar.trailingAnchor, constant: -10),
            divider.leadingAnchor.constraint(equalTo: sidebar.trailingAnchor),
            divider.topAnchor.constraint(equalTo: root.topAnchor),
            divider.bottomAnchor.constraint(equalTo: root.bottomAnchor),
            divider.widthAnchor.constraint(equalToConstant: 1),
            scroll.leadingAnchor.constraint(equalTo: divider.trailingAnchor),
            scroll.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            scroll.topAnchor.constraint(equalTo: root.topAnchor),
            scroll.bottomAnchor.constraint(equalTo: root.bottomAnchor),
            doc.widthAnchor.constraint(equalTo: scroll.contentView.widthAnchor),
            doc.leadingAnchor.constraint(equalTo: scroll.contentView.leadingAnchor),
            doc.topAnchor.constraint(equalTo: scroll.contentView.topAnchor),
            stack.leadingAnchor.constraint(equalTo: doc.leadingAnchor, constant: 28),
            stack.trailingAnchor.constraint(equalTo: doc.trailingAnchor, constant: -28),
            stack.topAnchor.constraint(equalTo: doc.topAnchor, constant: 24),
            stack.bottomAnchor.constraint(equalTo: doc.bottomAnchor, constant: -28),
        ])
        // the content has no size of its own: without this the window shrinks to what its constraints need
        let size = NSSize(width: 780, height: 600)
        win.setContentSize(size)
        win.setFrameAutosaveName("PulpfixerSettings")
        if !saved { win.center() }
        window = win
    }

    private func sidebarItem(_ page: SettingsPage) -> NSView {
        let button = ActionButton(page.title) { [weak self] in self?.select(page) }
        if #available(macOS 11.0, *) {
            button.image = NSImage(systemSymbolName: page.symbol, accessibilityDescription: page.title)
            button.imagePosition = .imageLeading
        }
        button.bezelStyle = .recessed
        button.setButtonType(.pushOnPushOff)
        button.alignment = .left
        button.translatesAutoresizingMaskIntoConstraints = false
        button.widthAnchor.constraint(equalToConstant: 156).isActive = true
        sidebarButtons[page] = button
        return button
    }

    /// Show another category: the sidebar follows, the page starts at its top.
    func select(_ next: SettingsPage) {
        page = next
        render(force: true)
        // the Create and Library screens show what pf lists now
        if next == .create || next == .library { loadData() }
        if let scroll = scroll {
            scroll.contentView.scroll(to: .zero)
            scroll.reflectScrolledClipView(scroll.contentView)
        }
    }

    /// Mark the current tab (a push-on-push-off button flips itself when clicked, so every state is set again) and flag Updates when a newer pf exists.
    private func refreshSidebar() {
        for (item, button) in sidebarButtons {
            button.state = item == page ? .on : .off
            var title = "  " + item.title
            if item == .updates, host.modules.first(where: { $0.id == "updates" })?.attention != nil { title += "  \u{25CF}" }
            button.title = title
        }
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        // closing only hides the window: the service goes on in the menu bar
        sender.orderOut(nil)
        return false
    }

    // MARK: data

    /// Ask pf for the settings and the service's own state, off the main thread, then draw.
    func loadData() {
        guard let config = host.config, !loading else { return }
        loading = true
        // the four questions are independent: ask them at once, draw when the last one answered
        let answers = PfAnswers()
        let group = DispatchGroup()
        let questions: [(String, [String])] = [
            ("suite", ["suite", "config", "--json"]),
            ("status", ["service", "status", "--json"]),
            ("sdk", ["sdk", "list", "--json"]),
            ("library", ["sdk", "library", "--json"]),
        ]
        for (key, args) in questions {
            group.enter()
            DispatchQueue.global(qos: .userInitiated).async {
                answers.set(key, runPf(config.pf + args, path: config.path))
                group.leave()
            }
        }
        group.notify(queue: .main) { [weak self] in
            self?.loaded(answers.get("suite"), answers.get("status"), sdk: answers.get("sdk"), library: answers.get("library"))
        }
    }

    private func loaded(_ suite: PfResult?, _ status: PfResult?, sdk: PfResult?, library: PfResult?) {
        loading = false
        loadFailure = nil
        create.loadedChoices(sdk)
        create.loadedLibrary(library)
        if let suite = suite, suite.status == 0,
           let obj = (try? JSONSerialization.jsonObject(with: suite.stdout)) as? [String: Any],
           let rows = obj["settings"] as? [[String: Any]] {
            var found: [String: PfSetting] = [:]
            for row in rows {
                guard let key = row["key"] as? String, let value = row["value"] as? String else { continue }
                found[key] = PfSetting(
                    key: key, description: row["description"] as? String ?? "", value: value,
                    resolved: row["resolved"] as? String ?? value, def: row["default"] as? String ?? "",
                    source: row["source"] as? String ?? "")
            }
            settings = found
        } else {
            loadFailure = suite?.failure ?? "pf did not answer (pf suite config)"
        }
        if let status = status, status.status == 0,
           let obj = (try? JSONSerialization.jsonObject(with: status.stdout)) as? [String: Any] {
            signing = obj["signing"] as? String
            running = obj["running"] as? Bool
        }
        render(force: false)
    }

    @objc private func stateChanged() {
        guard window?.isVisible == true else { return }
        render(force: false)
    }

    // MARK: drawing

    /// True while a text field of the window is being edited: drawing again would throw the typed text away.
    func isEditing() -> Bool {
        guard let text = window?.firstResponder as? NSTextView else { return false }
        return text.isFieldEditor
    }

    func render(force: Bool) {
        if !force && isEditing() {
            needsRender = true
            return
        }
        needsRender = false
        for view in stack.arrangedSubviews {
            stack.removeArrangedSubview(view)
            view.removeFromSuperview()
        }
        saveButtons = [:]
        refreshSidebar()
        add(makeLabel(page.title, size: 24, weight: .bold))
        add(makeLabel(page.summary, size: 13, color: .secondaryLabelColor, wraps: true))
        if let why = host.problem {
            add(card("Configuration", [row("service.json cannot be used", why + ". Run: pf service install", [])]))
        }
        switch page {
        case .create: renderCreate()
        case .library: renderLibrary()
        case .general: renderGeneral()
        case .modules: add(card("Running modules", moduleRows()))
        case .permissions: add(card("macOS access", permissionRows()))
        case .updates: renderUpdates()
        case .service: add(card("pulpfixer service", serviceRows()))
        }
    }

    func add(_ view: NSView) {
        stack.addArrangedSubview(view)
        view.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true
    }

    /// General: one section per group of settings (`general`), or one card that says why there is nothing to show yet.
    private func renderGeneral() {
        if let why = loadFailure {
            add(card("Settings", [row("Could not read the settings", why, [ActionButton("Try again") { [weak self] in self?.loadData() }])]))
            return
        }
        if settings.isEmpty {
            add(card("Settings", [row("Reading the settings...", nil, [])]))
            return
        }
        var sections: [String] = []
        for entry in general where !sections.contains(entry.section) { sections.append(entry.section) }
        for section in sections {
            let rows = general.filter { $0.section == section }.compactMap { entry in settings[entry.key].map { fieldRow(entry.title, $0) } }
            if !rows.isEmpty { add(card(section, rows)) }
        }
    }

    private func renderUpdates() {
        if let updates = host.modules.first(where: { $0.id == "updates" }) {
            add(card("pf updates", [moduleRow(updates)]))
        } else {
            add(card("pf updates", [row("The update check is not running", nil, [])]))
        }
    }

    /// A titled section: a small heading and its rows inside a rounded panel, with a thin line between rows.
    func card(_ title: String, _ rows: [NSView]) -> NSView {
        let section = vertical([], spacing: 8)
        section.addArrangedSubview(makeLabel(title.uppercased(), size: 11, weight: .semibold, color: .secondaryLabelColor))
        let panel = CardView()
        panel.translatesAutoresizingMaskIntoConstraints = false
        let inner = vertical([], spacing: 0)
        panel.addSubview(inner)
        NSLayoutConstraint.activate([
            inner.leadingAnchor.constraint(equalTo: panel.leadingAnchor, constant: 14),
            inner.trailingAnchor.constraint(equalTo: panel.trailingAnchor, constant: -14),
            inner.topAnchor.constraint(equalTo: panel.topAnchor, constant: 4),
            inner.bottomAnchor.constraint(equalTo: panel.bottomAnchor, constant: -4),
        ])
        for (index, view) in rows.enumerated() {
            if index > 0 {
                let line = NSBox()
                line.boxType = .separator
                line.translatesAutoresizingMaskIntoConstraints = false
                inner.addArrangedSubview(line)
                line.widthAnchor.constraint(equalTo: inner.widthAnchor).isActive = true
            }
            inner.addArrangedSubview(view)
            view.widthAnchor.constraint(equalTo: inner.widthAnchor).isActive = true
        }
        section.addArrangedSubview(panel)
        panel.widthAnchor.constraint(equalTo: section.widthAnchor).isActive = true
        return section
    }

    /// A title, a detail line under it and controls on the right.
    func row(_ title: String, _ detail: String?, _ controls: [NSView]) -> NSView {
        var texts: [NSView] = [makeLabel(title, weight: .medium)]
        if let detail = detail, !detail.isEmpty {
            texts.append(makeLabel(detail, size: 12, color: .secondaryLabelColor, wraps: true))
        }
        let left = vertical(texts, spacing: 2)
        left.setContentHuggingPriority(.defaultHigh, for: .horizontal)
        // an empty view takes the spare width (the labels inside `left` hug their text), so the controls sit at the right edge
        let spacer = NSView()
        spacer.translatesAutoresizingMaskIntoConstraints = false
        spacer.setContentHuggingPriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        let right = horizontal(controls, spacing: 8)
        right.setContentHuggingPriority(.defaultHigh, for: .horizontal)
        let line = horizontal([left, spacer, right], spacing: 12)
        line.alignment = .centerY
        line.distribution = .fill
        let padded = NSView()
        padded.translatesAutoresizingMaskIntoConstraints = false
        padded.addSubview(line)
        NSLayoutConstraint.activate([
            line.leadingAnchor.constraint(equalTo: padded.leadingAnchor),
            line.trailingAnchor.constraint(equalTo: padded.trailingAnchor),
            line.topAnchor.constraint(equalTo: padded.topAnchor, constant: 10),
            line.bottomAnchor.constraint(equalTo: padded.bottomAnchor, constant: -10),
        ])
        return padded
    }

    // MARK: General

    private func fieldRow(_ title: String, _ setting: PfSetting) -> NSView {
        let key = setting.key
        let draft = drafts[key] ?? setting.value
        let isBusy = busy.contains(key)

        let field = NSTextField(string: draft)
        field.identifier = NSUserInterfaceItemIdentifier(key)
        field.delegate = self
        field.target = self
        field.action = #selector(fieldCommitted(_:))
        field.placeholderString = setting.def
        field.isEnabled = !isBusy
        field.translatesAutoresizingMaskIntoConstraints = false
        field.widthAnchor.constraint(greaterThanOrEqualToConstant: 220).isActive = true

        let save = ActionButton(isBusy ? "Saving..." : "Save") { [weak self] in self?.save(key) }
        save.isEnabled = !isBusy && draft != setting.value
        saveButtons[key] = save

        var controls: [NSView] = [field]
        if key == "reposDir" {
            controls.append(ActionButton("Choose...") { [weak self] in self?.chooseFolder(setting) })
        }
        controls.append(save)
        let canReset = !isBusy && (setting.source == "config" || draft != setting.def) && setting.source != "env"
        if canReset {
            controls.append(ActionButton("Reset") { [weak self] in self?.reset(key) })
        }

        var detail = setting.description + "  Default: " + setting.def + "."
        if setting.source == "env" { detail += " An environment variable overrides it for now." }
        let top = vertical([makeLabel(title, weight: .medium), makeLabel(detail, size: 12, color: .secondaryLabelColor, wraps: true)], spacing: 2)
        var parts: [NSView] = [top, horizontal(controls, spacing: 8)]
        if let message = messages[key] {
            parts.append(makeLabel(message, size: 12, color: .systemRed, wraps: true))
        }
        let column = vertical(parts, spacing: 8)
        let padded = NSView()
        padded.translatesAutoresizingMaskIntoConstraints = false
        padded.addSubview(column)
        NSLayoutConstraint.activate([
            column.leadingAnchor.constraint(equalTo: padded.leadingAnchor),
            column.trailingAnchor.constraint(equalTo: padded.trailingAnchor),
            column.topAnchor.constraint(equalTo: padded.topAnchor, constant: 10),
            column.bottomAnchor.constraint(equalTo: padded.bottomAnchor, constant: -10),
        ])
        top.widthAnchor.constraint(equalTo: column.widthAnchor).isActive = true
        if messages[key] != nil, let message = parts.last {
            message.widthAnchor.constraint(equalTo: column.widthAnchor).isActive = true
        }
        return padded
    }

    func controlTextDidChange(_ obj: Notification) {
        guard let field = obj.object as? NSTextField, let key = field.identifier?.rawValue else { return }
        drafts[key] = field.stringValue
        if key.hasPrefix("create.") {
            createFieldChanged()
            return
        }
        messages[key] = nil
        saveButtons[key]?.isEnabled = !busy.contains(key) && field.stringValue != (settings[key]?.value ?? "")
    }

    func controlTextDidEndEditing(_ obj: Notification) {
        // draw again once the click that ended the editing has been handled (drawing during it would replace the button under the mouse)
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { [weak self] in
            guard let self = self, self.needsRender, !self.isEditing() else { return }
            self.render(force: false)
        }
    }

    @objc private func fieldCommitted(_ sender: NSTextField) {
        guard let key = sender.identifier?.rawValue else { return }
        drafts[key] = sender.stringValue
        if sender.stringValue != (settings[key]?.value ?? "") { save(key) }
    }

    private func chooseFolder(_ setting: PfSetting) {
        guard let path = pickDirectory(prompt: "Choose", startingAt: setting.resolved) else { return }
        drafts[setting.key] = shortPath(path)
        messages[setting.key] = nil
        render(force: true)
    }

    /// A folder the user picked. Nil when they cancel. Only an absolute path is returned.
    func pickDirectory(prompt: String, startingAt: String?) -> String? {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.canCreateDirectories = true
        panel.allowsMultipleSelection = false
        panel.prompt = prompt
        if let startingAt = startingAt, startingAt.hasPrefix("/") {
            panel.directoryURL = URL(fileURLWithPath: startingAt)
        }
        guard panel.runModal() == .OK, let path = panel.url?.path, path.hasPrefix("/") else { return nil }
        return path
    }

    private func reset(_ key: String) {
        run(key, unset: true, value: "")
    }

    private func save(_ key: String) {
        let value = (drafts[key] ?? settings[key]?.value ?? "").trimmingCharacters(in: .whitespaces)
        guard !value.isEmpty else {
            messages[key] = "A value is needed (Reset goes back to the default)."
            render(force: true)
            return
        }
        // pf reads a leading dash as a flag; no setting starts with one
        guard !value.hasPrefix("-") else {
            messages[key] = "A value cannot start with a dash."
            render(force: true)
            return
        }
        run(key, unset: false, value: value)
    }

    /// Change one setting through pf, then read `service.json` again in this process (`--no-restart`: pf must not kill the app under its window).
    private func run(_ key: String, unset: Bool, value: String) {
        guard let config = host.config else { return }
        var argv: [String]
        if key == "switcherHotkey" {
            argv = config.pf + ["switcher", "config", unset ? "unset" : "set"] + (unset ? [] : [value]) + ["--no-restart"]
        } else {
            argv = config.pf + ["suite", "config", unset ? "unset" : "set", key] + (unset ? [] : [value])
        }
        busy.insert(key)
        messages[key] = nil
        render(force: true)
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let result = runPf(argv, path: config.path)
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.busy.remove(key)
                if let result = result, result.status == 0 {
                    self.drafts[key] = nil
                    self.host.reload()
                    self.loadData()
                } else {
                    self.messages[key] = result?.failure ?? "could not run pf"
                }
                self.render(force: true)
            }
        }
    }

    // MARK: Modules, Updates

    private func moduleRows() -> [NSView] {
        let others = host.modules.filter { $0.id != "updates" }
        var rows: [NSView] = others.map { moduleRow($0) }
        for f in host.failed where f.id != "updates" {
            rows.append(row(f.id, f.why, []))
        }
        if host.config?.modules["switcher"]?.chrome == true {
            rows.append(row("Chrome category", "On: the switcher lists Chrome windows and tabs.", []))
        } else if host.config?.modules["switcher"] != nil {
            rows.append(row("Chrome category", "Off. Turn it on in a terminal: pf suite enable chrome", []))
        }
        if rows.isEmpty { rows.append(row("No module is running", nil, [])) }
        return rows
    }

    private func moduleRow(_ module: ServiceModule) -> NSView {
        let buttons: [NSView] = module.actions.map { action in
            ActionButton(action.title) { [weak self] in
                action.run()
                // an action may start work that finishes later: draw its first answer, the module's own notification draws the rest
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { self?.render(force: false) }
            }
        }
        return row(module.title, module.statusLine, buttons)
    }

    // MARK: Permissions

    private func permissionRows() -> [NSView] {
        var rows: [NSView] = []
        if host.config?.modules["switcher"]?.chrome == true {
            let status = automationStatus(bundleId: chromeBundleId)
            let text: String
            switch status {
            case noErr: text = "Allowed."
            case chromeNotPermitted: text = "Refused. Open System Settings, Privacy & Security, Automation, and turn Google Chrome on for pulpfixer (if it shows on but fails: pf service repair)."
            case -600: text = "Google Chrome is not running, so the permission cannot be read."
            default: text = "Not asked yet: it is asked the first time the Chrome category is used."
            }
            rows.append(row("Control Google Chrome (Automation)", text, [
                ActionButton("Open System Settings") { [weak self] in openSettings(self?.host.config, "automation") },
            ]))
        }
        rows.append(row("Allow in the Background (Login Items)", "Lets macOS start pulpfixer at login.", [
            ActionButton("Open System Settings") { [weak self] in openSettings(self?.host.config, "loginItems") },
        ]))
        return rows
    }

    // MARK: Service

    private func serviceRows() -> [NSView] {
        var state = running == false ? "Not running as a login item (started by hand)." : "Running in the menu bar."
        switch signing {
        case "local": state += " Signed with pf's local certificate, so permissions survive updates."
        case "custom": state += " Signed with your identity."
        case "adhoc": state += " Signed ad hoc: permissions reset on every rebuild (pf service sign)."
        default: break
        }
        let log = serviceFolder().appendingPathComponent("service.log")
        var buttons: [NSView] = []
        if FileManager.default.fileExists(atPath: log.path) {
            buttons.append(ActionButton("Show log") { NSWorkspace.shared.open(log) })
        }
        buttons.append(ActionButton("Restart") { [weak self] in self?.host.restart() })
        buttons.append(ActionButton("Quit") { [weak self] in self?.host.quit() })
        var rows = [row("pulpfixer service", state, buttons)]
        if let build = host.config?.build {
            rows.append(row("Build", String(build.prefix(12)), []))
        }
        return rows
    }
}
