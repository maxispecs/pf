// The Create and Library screens of the Settings window.
//
// Create is the main screen: pick what to make (a scratch, a pipe, a query or an anonymization project), where (locally, as a
// scratch action under ~/.pf/actions, or in a new repo), a layout (simple, or multi-level: toolsets or a saga of stages) and a
// name, and pf makes it (`pf sdk create`); the app then opens the new folder in Cursor.
// Library lists what exists: the scratch actions made on this machine, the scratch, pipe and query repos, and the packages imported
// from the registry (`pf sdk library --json`). Adding a folder runs `pf sdk library add`.
//
// Mechanism only, like the rest of the service: what can be made, where each choice lands, the databases a query repo starts
// from, the names that are valid and every file written come from pf (`pf sdk list --json`, `pf sdk create`, `pf sdk library`);
// the app runs pf without a shell, draws its answer and opens a folder it was told about. A value that pf would read as a flag
// is refused before it is passed, and only an absolute path pf printed is opened.

import AppKit

// MARK: - What pf says

/// One thing in a list of choices: its id (what pf takes on the command line), a label and a hint.
struct CreateOption {
    let id: String
    let label: String
    let hint: String
}

/// One combination of `what`, `place` and `layout` as `pf sdk list --json` describes it.
struct CreateChoice {
    let what: String
    let place: String
    /// `simple` or `multi` (an older pf has no layouts: everything is `simple`).
    let layout: String
    let label: String
    let summary: String
    /// Where it lands, with `<name>` in it.
    let lands: String
    /// Extra inputs besides the name and summary (`driver`).
    let options: [String]
}

struct LibraryScratch {
    let name: String
    let scope: String
    let kind: String
    let summary: String
    let shortcuts: [String]
    let dir: String
    let entry: String?
}

struct LibraryImported {
    let name: String
    let package: String
    let version: String
    let kind: String
    let dir: String
    let loaded: Bool
    let error: String?
}

struct LibraryCommand {
    let name: String
    let summary: String
}

/// A scratch, pipe or query repo, from `made` in `pf sdk library --json`.
struct LibraryRepo {
    let name: String
    let dir: String
    /// `scratch`, `pipe` or `query`.
    let kind: String
    let package: String?
    let commands: [LibraryCommand]
}

/// What the Create and Library screens know and have typed. The text fields keep their drafts in the window's `drafts`.
final class CreateModel {
    var whats: [CreateOption] = []
    var places: [CreateOption] = []
    var layouts: [CreateOption] = []
    var drivers: [String] = []
    var choices: [CreateChoice] = []
    /// Why pf's list of choices could not be used (an older pf has no `create` section).
    var choicesFailure: String?

    var what = "scratch"
    var place = "local"
    var layout = "simple"
    var driver = "sqlite"
    var openInCursor = true

    var creating = false
    /// The last failure, shown in red under the button.
    var failure: String?
    /// The last thing created on this screen. Not `made`: that name is the library's repo list.
    var lastMade: (name: String, dir: String, entry: String?)?
    var createButton: NSButton?

    var scratches: [LibraryScratch] = []
    var problems: [(dir: String, error: String)] = []
    var imported: [LibraryImported] = []
    /// Scratch, pipe and query repos only.
    var made: [LibraryRepo] = []
    var libraryFailure: String?
    var libraryLoaded = false
    var adding = false
    /// Why the last Add to library failed.
    var addFailure: String?

    var choice: CreateChoice? { choices.first { $0.what == what && $0.place == place && $0.layout == layout } }

    /// The layouts pf offers for the current what and place, in pf's order (one entry means no choice to show).
    var layoutsHere: [CreateOption] {
        let offered = Set(choices.filter { $0.what == what && $0.place == place }.map { $0.layout })
        return layouts.filter { offered.contains($0.id) }
    }

    /// Keep the layout one that exists for the current what and place (after either changed).
    func settleLayout() {
        let here = layoutsHere
        if !here.contains(where: { $0.id == layout }) { layout = here.first?.id ?? "simple" }
    }

    private func object(_ result: PfResult?) -> [String: Any]? {
        guard let result = result, result.status == 0 else { return nil }
        return (try? JSONSerialization.jsonObject(with: result.stdout)) as? [String: Any]
    }

    private func options(_ list: Any?) -> [CreateOption] {
        ((list as? [[String: Any]]) ?? []).compactMap { row in
            guard let id = row["id"] as? String, let label = row["label"] as? String else { return nil }
            return CreateOption(id: id, label: label, hint: row["hint"] as? String ?? "")
        }
    }

    func loadedChoices(_ result: PfResult?) {
        guard let obj = object(result) else {
            choicesFailure = result?.failure ?? "pf did not answer (pf sdk list)"
            return
        }
        guard let create = obj["create"] as? [String: Any] else {
            choicesFailure = "this pf cannot create from the app yet: pf update"
            return
        }
        choicesFailure = nil
        whats = options(create["whats"])
        places = options(create["wheres"])
        layouts = options(create["layouts"])
        drivers = (create["drivers"] as? [String]) ?? []
        choices = ((create["choices"] as? [[String: Any]]) ?? []).compactMap { row in
            guard let what = row["what"] as? String, let place = row["where"] as? String else { return nil }
            return CreateChoice(
                what: what, place: place, layout: row["layout"] as? String ?? "simple", label: row["label"] as? String ?? "", summary: row["summary"] as? String ?? "",
                lands: row["lands"] as? String ?? "", options: (row["options"] as? [String]) ?? [])
        }
        if !whats.contains(where: { $0.id == what }), let first = whats.first { what = first.id }
        if !places.contains(where: { $0.id == place }), let first = places.first { place = first.id }
        if !drivers.contains(driver), let first = drivers.first { driver = first }
        if layouts.isEmpty { layouts = [CreateOption(id: "simple", label: "Simple", hint: "")] }
        settleLayout()
    }

    func loadedLibrary(_ result: PfResult?) {
        guard let obj = object(result) else {
            libraryFailure = result?.failure ?? "pf did not answer (pf sdk library)"
            return
        }
        libraryFailure = nil
        libraryLoaded = true
        scratches = ((obj["scratches"] as? [[String: Any]]) ?? []).compactMap { row in
            guard let name = row["name"] as? String, let dir = row["dir"] as? String else { return nil }
            return LibraryScratch(
                name: name, scope: row["scope"] as? String ?? "global", kind: row["kind"] as? String ?? "",
                summary: row["summary"] as? String ?? "", shortcuts: (row["shortcuts"] as? [String]) ?? [],
                dir: dir, entry: row["entry"] as? String)
        }
        problems = ((obj["problems"] as? [[String: Any]]) ?? []).compactMap { row in
            guard let dir = row["dir"] as? String else { return nil }
            return (dir, row["error"] as? String ?? "")
        }
        imported = ((obj["imported"] as? [[String: Any]]) ?? []).compactMap { row in
            guard let name = row["name"] as? String, let dir = row["dir"] as? String else { return nil }
            return LibraryImported(
                name: name, package: row["package"] as? String ?? name, version: row["version"] as? String ?? "",
                kind: row["kind"] as? String ?? "plugin", dir: dir, loaded: row["loaded"] as? Bool ?? true,
                error: row["error"] as? String)
        }
        made = ((obj["made"] as? [[String: Any]]) ?? []).compactMap { row in
            guard let name = row["name"] as? String, let dir = row["dir"] as? String, let what = row["what"] as? String else { return nil }
            return LibraryRepo(name: name, dir: dir, kind: what, package: row["package"] as? String, commands: commands(row["commands"]))
        }
    }

    private func commands(_ list: Any?) -> [LibraryCommand] {
        ((list as? [[String: Any]]) ?? []).compactMap { row in
            guard let name = row["name"] as? String else { return nil }
            return LibraryCommand(name: name, summary: row["summary"] as? String ?? "")
        }
    }
}

// MARK: - Opening what was made

/// Open a folder pf told about in Cursor (a window of its own, with `entry` open when there is one); Finder reveals it.
func openInCursor(_ config: ServiceConfig?, dir: String, entry: String?) {
    // only an absolute path that pf printed; never an option
    guard dir.hasPrefix("/"), let config = config else { return }
    var argv: [String]
    if let cursor = config.cursor {
        argv = [cursor, "-n", dir]
        if let entry = entry, entry.hasPrefix(dir + "/") { argv.append(entry) }
    } else {
        argv = ["/usr/bin/open", "-a", "Cursor", dir]
    }
    let path = config.path
    DispatchQueue.global(qos: .userInitiated).async { _ = run(argv, path: path) }
}

func revealInFinder(_ path: String) {
    guard path.hasPrefix("/") else { return }
    NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
}

// MARK: - Create

extension SettingsWindowController {
    private var nameKey: String { "create.name" }
    private var summaryKey: String { "create.summary" }

    /// What the Create button is called while it is not busy, and whether it can be pressed now.
    private func canCreate() -> Bool {
        !create.creating && !(drafts[nameKey] ?? "").trimmingCharacters(in: .whitespaces).isEmpty
    }

    func createFieldChanged() {
        create.failure = nil
        create.createButton?.isEnabled = canCreate()
    }

    func renderCreate() {
        if let why = create.choicesFailure {
            add(card("Create", [row("Could not read what pf can make", why, [ActionButton("Try again") { [weak self] in self?.loadData() }])]))
            return
        }
        guard !create.choices.isEmpty else {
            add(card("Create", [row("Reading what pf can make...", nil, [])]))
            return
        }

        let whatIndex = create.whats.firstIndex { $0.id == create.what } ?? 0
        let placeIndex = create.places.firstIndex { $0.id == create.place } ?? 0
        let whatControl = SegmentControl(create.whats.map { $0.label }, selected: whatIndex) { [weak self] index in
            guard let self = self, index < self.create.whats.count else { return }
            self.create.what = self.create.whats[index].id
            self.create.settleLayout()
            self.create.failure = nil
            self.render(force: true)
        }
        let placeControl = SegmentControl(create.places.map { $0.label }, selected: placeIndex) { [weak self] index in
            guard let self = self, index < self.create.places.count else { return }
            self.create.place = self.create.places[index].id
            self.create.settleLayout()
            self.create.failure = nil
            self.render(force: true)
        }
        whatControl.isEnabled = !create.creating
        placeControl.isEnabled = !create.creating
        var whatRows: [NSView] = [
            row("Make a", create.whats.first { $0.id == create.what }?.hint, [whatControl]),
            row("Put it", create.places.first { $0.id == create.place }?.hint, [placeControl]),
        ]
        // The layout is a choice only when pf offers more than one for this what and place.
        let layoutsHere = create.layoutsHere
        if layoutsHere.count > 1 {
            let layoutIndex = layoutsHere.firstIndex { $0.id == create.layout } ?? 0
            let layoutControl = SegmentControl(layoutsHere.map { $0.label }, selected: layoutIndex) { [weak self] index in
                guard let self = self, index < layoutsHere.count else { return }
                self.create.layout = layoutsHere[index].id
                self.create.failure = nil
                self.render(force: true)
            }
            layoutControl.isEnabled = !create.creating
            whatRows.append(row("Layout", layoutsHere.first { $0.id == create.layout }?.hint, [layoutControl]))
        }
        add(card("What to make", whatRows))

        guard let choice = create.choice else {
            add(card("Details", [row("Nothing to make here", "pf has no \(create.what) for \"\(create.place)\".", [])]))
            return
        }
        var details: [NSView] = [
            inputRow("Name", "Lowercase letters, digits and dashes. Locally it is also the command: pf <name>.", key: nameKey, placeholder: "my-\(create.what)"),
            inputRow("Summary", "One line saying what it is for (optional).", key: summaryKey, placeholder: choice.summary),
        ]
        if choice.options.contains("driver") && !create.drivers.isEmpty {
            let popup = PopUpControl(create.drivers, selected: create.driver) { [weak self] title in self?.create.driver = title }
            popup.isEnabled = !create.creating
            details.append(row("Database", "The database its first queries are written for.", [popup]))
        }
        let name = (drafts[nameKey] ?? "").trimmingCharacters(in: .whitespaces)
        details.append(row("Lands in", choice.lands.replacingOccurrences(of: "<name>", with: name.isEmpty ? "<name>" : name), []))
        add(card(choice.label, details))

        let open = CheckControl("Open in Cursor when it is made", on: create.openInCursor) { [weak self] on in self?.create.openInCursor = on }
        let button = ActionButton(create.creating ? "Creating..." : "Create") { [weak self] in self?.submitCreate() }
        button.keyEquivalent = "\r"
        button.isEnabled = canCreate()
        create.createButton = button
        var bar: [NSView] = [open, NSView(), button]
        bar[1].setContentHuggingPriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        if create.creating {
            let spinner = NSProgressIndicator()
            spinner.style = .spinning
            spinner.controlSize = .small
            spinner.startAnimation(nil)
            bar.insert(spinner, at: 2)
        }
        add(horizontal(bar, spacing: 10))
        if let why = create.failure {
            add(makeLabel(why, size: 12, color: .systemRed, wraps: true))
        }

        if let made = create.lastMade {
            let what = made.name
            add(card("Last made", [
                row(what, shortPath(made.dir), [
                    ActionButton("Open in Cursor") { [weak self] in openInCursor(self?.host.config, dir: made.dir, entry: made.entry) },
                    ActionButton("Show in Finder") { revealInFinder(made.dir) },
                ]),
            ]))
        }
    }

    /// A title, a detail line and a text field on the right; the draft survives drawing again.
    private func inputRow(_ title: String, _ detail: String, key: String, placeholder: String) -> NSView {
        let field = NSTextField(string: drafts[key] ?? "")
        field.identifier = NSUserInterfaceItemIdentifier(key)
        field.delegate = self
        field.target = self
        field.action = #selector(createFieldCommitted(_:))
        field.placeholderString = placeholder
        field.isEnabled = !create.creating
        field.lineBreakMode = .byTruncatingTail
        field.translatesAutoresizingMaskIntoConstraints = false
        field.widthAnchor.constraint(equalToConstant: 280).isActive = true
        return row(title, detail, [field])
    }

    @objc private func createFieldCommitted(_ sender: NSTextField) {
        guard let key = sender.identifier?.rawValue else { return }
        drafts[key] = sender.stringValue
        submitCreate()
    }

    /// Ask pf to make it (`pf sdk create`), then open it. pf checks the name and says why when it cannot be used.
    func submitCreate() {
        guard let config = host.config, let choice = create.choice, !create.creating else { return }
        let name = (drafts[nameKey] ?? "").trimmingCharacters(in: .whitespaces)
        let summary = (drafts[summaryKey] ?? "").trimmingCharacters(in: .whitespaces)
        func refuse(_ why: String) {
            create.failure = why
            render(force: true)
        }
        if name.isEmpty { return refuse("Give it a name.") }
        // pf reads a leading dash as a flag
        if name.hasPrefix("-") || summary.hasPrefix("-") { return refuse("A name or summary cannot start with a dash.") }

        var argv = config.pf + ["sdk", "create", name, "--what", choice.what, "--where", choice.place]
        if choice.layout != "simple" { argv += ["--layout", choice.layout] }
        if !summary.isEmpty { argv += ["--summary", summary] }
        if choice.options.contains("driver") { argv += ["--driver", create.driver] }
        argv.append("--json")

        create.creating = true
        create.failure = nil
        render(force: true)
        let wantsCursor = create.openInCursor
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let result = runPf(argv, path: config.path)
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.create.creating = false
                if let result = result, result.status == 0,
                   let obj = (try? JSONSerialization.jsonObject(with: result.stdout)) as? [String: Any],
                   let dir = obj["dir"] as? String, dir.hasPrefix("/") {
                    let entry = obj["entry"] as? String
                    self.create.lastMade = (name, dir, entry)
                    self.create.failure = nil
                    self.drafts[self.nameKey] = nil
                    self.drafts[self.summaryKey] = nil
                    if wantsCursor { openInCursor(config, dir: dir, entry: entry) }
                    self.loadData()
                } else {
                    self.create.failure = result?.failure ?? "could not run pf"
                }
                self.render(force: true)
            }
        }
    }

    // MARK: Library

    func renderLibrary() {
        if let why = create.libraryFailure, !create.libraryLoaded {
            add(card("Library", [row("Could not read the library", why, [ActionButton("Try again") { [weak self] in self?.loadData() }])]))
            return
        }
        guard create.libraryLoaded else {
            add(card("Library", [row("Reading the library...", nil, [])]))
            return
        }

        var scratchRows: [NSView] = create.scratches.map { scratchRow($0) }
        for problem in create.problems {
            scratchRows.append(row("Skipped: " + (problem.dir as NSString).lastPathComponent, problem.error, [
                ActionButton("Show in Finder") { revealInFinder(problem.dir) },
            ]))
        }
        if scratchRows.isEmpty {
            scratchRows.append(row("No scratch actions yet", "A scratch made locally shows up here, and runs as pf <name>.", [
                ActionButton("Create one") { [weak self] in self?.select(.create) },
            ]))
        }
        add(card("Scratches", scratchRows))

        var repoRows: [NSView] = create.made.map { repoRow($0) }
        if repoRows.isEmpty {
            repoRows.append(row("No repos yet", "A scratch, pipe or query made as a new repo shows up here.", [
                ActionButton("Create one") { [weak self] in self?.select(.create) },
            ]))
        }
        let addButton = ActionButton(create.adding ? "Adding..." : "Add to library...") { [weak self] in self?.addToLibrary() }
        addButton.isEnabled = !create.adding
        repoRows.append(row("Add a repo", "A scratch, pipe or query folder. It runs pf repo there.", [addButton]))
        if let why = create.addFailure {
            repoRows.append(row("Could not add it", why, []))
        }
        add(card("Repos", repoRows))

        var importedRows: [NSView] = create.imported.map { importedRow($0) }
        if importedRows.isEmpty {
            importedRows.append(row("Nothing imported yet", "pf plugin install <name> brings in a package: pipes, queries, adapters or a plugin.", []))
        }
        add(card("Imported", importedRows))
    }

    private func kindLabel(_ kind: String) -> String {
        switch kind {
        case "script": return "Script"
        case "scratch": return "Scratch"
        case "pipe": return "Pipes"
        case "query": return "Queries"
        case "pipes": return "Pipes"
        case "queries": return "Queries"
        case "pipes+queries": return "Pipes and queries"
        case "io": return "IO adapter"
        case "database": return "Database driver"
        case "commands": return "Commands"
        default: return "Plugin"
        }
    }

    private func repoRow(_ item: LibraryRepo) -> NSView {
        var detail = kindLabel(item.kind)
        if let package = item.package, !package.isEmpty { detail += " · pf " + package }
        let cmds = item.commands.map { $0.summary.isEmpty ? "pf \($0.name)" : "pf \($0.name) · \($0.summary)" }
        if !cmds.isEmpty { detail += "\n" + cmds.joined(separator: "\n") }
        let lines = item.commands.map { (title: "pf \($0.name)", detail: $0.summary) }
        return row(item.name, detail, [
            ListButton(lines),
            IconButton(symbol: "folder", help: "Open in Cursor") { [weak self] in openInCursor(self?.host.config, dir: item.dir, entry: nil) },
            ActionButton("Show in Finder") { revealInFinder(item.dir) },
        ])
    }

    /// Pick a folder and ask pf to remember it (`pf sdk library add`). Only an absolute path is passed.
    private func addToLibrary() {
        guard let config = host.config, !create.adding else { return }
        guard let dir = pickDirectory(prompt: "Add", startingAt: nil), dir.hasPrefix("/") else { return }
        create.adding = true
        create.addFailure = nil
        render(force: true)
        let argv = config.pf + ["sdk", "library", "add", dir, "--json"]
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let result = runPf(argv, path: config.path)
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.create.adding = false
                if let result = result, result.status == 0 {
                    self.create.addFailure = nil
                    self.loadData()
                } else {
                    self.create.addFailure = result?.failure ?? "could not run pf"
                }
                self.render(force: true)
            }
        }
    }

    private func scratchRow(_ item: LibraryScratch) -> NSView {
        var detail = kindLabel(item.kind) + " · " + (item.scope == "repo" ? "this repo" : "everywhere")
        if !item.summary.isEmpty { detail += " · " + item.summary }
        detail += "\nRun it: pf " + item.name
        return row(item.name, detail, [
            ActionButton("Open in Cursor") { [weak self] in openInCursor(self?.host.config, dir: item.dir, entry: item.entry) },
            ActionButton("Show in Finder") { revealInFinder(item.dir) },
        ])
    }

    private func importedRow(_ item: LibraryImported) -> NSView {
        var detail = item.package + (item.version.isEmpty ? "" : " v" + item.version) + " · " + kindLabel(item.kind)
        if !item.loaded { detail += "\nNot loaded: " + (item.error ?? "pf could not import it") }
        return row(item.name, detail, [
            ActionButton("Open in Cursor") { [weak self] in openInCursor(self?.host.config, dir: item.dir, entry: nil) },
            ActionButton("Show in Finder") { revealInFinder(item.dir) },
        ])
    }
}
