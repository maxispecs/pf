// The window switcher module of the pulpfixer service: a floating panel over every Space that lists the open
// Cursor windows (what `pf switcher list --json` prints), each with its project logo and tone color, plus the
// folders from Cursor's history, which it opens in a new window.
//
// Up to four categories, shown as small pills under the search field: Active (the open windows, the default each time
// the panel opens), Recent (folders from Cursor's history with no window, last used first), Notes (notes of the
// Obsidian vaults the suite set up: pinned in pf, in Obsidian's Bookmarks, or last open; absent without a vault) and
// Chrome (the Google Chrome windows, one row each; absent unless `pf suite enable chrome` turned it on, and a search
// then also finds Chrome tabs by title or site and switches to that tab). A Chrome tab can be pinned (Cmd+P): pf keeps
// its page, and the pinned tabs lead Active and Chrome; Enter brings one up, or opens its page again when it is gone.
// Left and right arrows switch between them while the search field is empty. Pinned Chrome tabs also lead the Active
// list before anything is typed (pinned notes stay in Notes), and a search finds any note of those vaults by name, so it
// can be pinned (Cmd+P).
//
// Type to filter (the search covers all categories), up/down arrows and Enter to switch, Esc or a click elsewhere to
// close, Cmd+1...9 to jump, Cmd+P on a note or a Chrome tab to pin or unpin it (Insert too, on a note), Delete (nothing typed) or Cmd+Delete on
// an open window in Active to close that Cursor window (`pf switcher close <folder>`: the pulpfixer extension in that window closes it).
// No logic about repos or vaults lives here: pf gathers the data and keeps the order. The only commands this
// module runs are `pf switcher list --json`, `pf switcher notes --json`, `pf switcher notes find --json <text>`, `cursor <folder>` (or `open -a Cursor <folder>`),
// `pf switcher record <folder>`, `pf switcher close <folder>`, `pf switcher notes pin|unpin <absolute note path>`, `open <obsidian://open link>` and,
// with the Chrome category on, `pf chrome windows --json`, `pf chrome focus <window id> [--tab <tab id>]`,
// `pf chrome focus --pin <pin id>` and `pf chrome pin <window id> <tab id>` / `pf chrome unpin <pin id>`, all
// without a shell. A folder or note path must be an absolute path that pf itself printed, a link must be one pf built,
// and a Chrome id must be the digits (a pin id the hex) pf printed. Chrome itself is only ever asked by `pf chrome` (AppleScript).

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
    // added later in schema 1: an older pf leaves them out. How the logo sits in its square (`bgTone.logoFit`
    // "contain" | "height", `bgTone.logoAlign` "left" | "center" | "right"), the same as the Repo Identity card.
    let logoFit: String?
    let logoAlign: String?
    // added later in schema 1: an older pf leaves them out. The repo's codicon (`bgTone.icon`) and its code point in
    // the codicon font this app ships, drawn where the logo would be while the repo has no logo image.
    let icon: String?
    let iconGlyph: Int?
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

/// One note of `pf switcher notes --json`: pf built `url` (an `obsidian://open` link), the panel opens nothing else.
struct NoteItem: Decodable {
    let vault: String
    let vaultId: String
    let path: String
    let title: String
    let folder: String
    /// "pin" (pinned in pf), "bookmark" (in Obsidian's Bookmarks) or "recent" (last open)
    let source: String
    let pinned: Bool
    let bookmarked: Bool
    let group: String?
    let url: String
}

struct NoteVault: Decodable {
    let id: String
    let name: String
    let path: String
}

struct NoteList: Decodable {
    let schema: Int
    let vaults: [NoteVault]
    let notes: [NoteItem]
}

let supportedNotesSchema = 1

/// One tab of `pf chrome windows --json`. pf keeps the site only, never the full URL; an incognito tab has no title.
struct ChromeTab: Decodable {
    let id: String
    let title: String
    let host: String
    /// the id of the pin this tab is (`pf chrome pin`), absent or null when it is not pinned
    let pinned: String?
    /// the site's icon: a PNG pf copied out of Chrome's favicon cache (absent from an older pf, for incognito, or when Chrome has none)
    let icon: String?
}

/// Where a pinned tab is open now.
struct ChromePinOpen: Decodable {
    let window: String
    let tab: String
}

/// A pinned tab of `pf chrome windows --json`: title and site only, pf keeps the URL.
struct ChromePin: Decodable {
    let id: String
    let title: String
    let host: String
    /// nil when Chrome has no tab for it: Enter opens the page again
    let open: ChromePinOpen?
    let icon: String?
}

struct ChromeWindow: Decodable {
    let id: String
    /// 1 = the frontmost Chrome window
    let index: Int
    let incognito: Bool
    let tabCount: Int
    let activeTab: ChromeTab?
    let tabs: [ChromeTab]
}

struct ChromeList: Decodable {
    let schema: Int
    let running: Bool
    let windows: [ChromeWindow]
    /// absent from an older pf
    let pins: [ChromePin]?
}

let supportedChromeSchema = 1
let chromeBundleId = "com.google.Chrome"
/// errAEEventNotPermitted: the user turned Automation off for this app
let chromeNotPermitted: OSStatus = -1743

/// A Chrome id is the digits pf printed: nothing else is ever put on a command line.
func isChromeId(_ s: String) -> Bool {
    !s.isEmpty && s.count <= 15 && s.allSatisfy { $0.isASCII && $0.isNumber }
}

/// A pin id is the lowercase hex pf printed (8 to 32 characters): it can never read as an option.
func isPinId(_ s: String) -> Bool {
    s.count >= 8 && s.count <= 32 && s.allSatisfy { $0.isASCII && ($0.isNumber || ("a"..."f").contains($0)) }
}

let chromeBlue = NSColor(srgbRed: 0.26, green: 0.52, blue: 0.96, alpha: 1)

/// The Chrome app's own icon, found by its bundle id; a globe when Chrome cannot be found.
let chromeIcon: NSImage = {
    if let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.google.Chrome") {
        return NSWorkspace.shared.icon(forFile: url.path)
    }
    if #available(macOS 11.0, *), let globe = NSImage(systemSymbolName: "globe", accessibilityDescription: nil) { return globe }
    return NSImage(size: NSSize(width: 32, height: 32))
}()

var faviconTiles: [String: NSImage] = [:]

/// A site's icon on a light rounded tile, the size of the other rows' icons. Only a PNG pf kept under
/// `chrome/icons/` is drawn (the path comes from pf's JSON); nil for anything else, and the row keeps the Chrome icon.
func faviconTile(_ path: String?) -> NSImage? {
    guard let path = path, path.hasPrefix("/"), path.hasSuffix(".png"), path.contains("/chrome/icons/") else { return nil }
    if let cached = faviconTiles[path] { return cached }
    guard let icon = NSImage(contentsOfFile: path), icon.size.width > 0, icon.size.height > 0 else { return nil }
    let size: CGFloat = 32
    let tile = NSImage(size: NSSize(width: size, height: size), flipped: false) { rect in
        NSColor(white: 1, alpha: 0.92).setFill()
        NSBezierPath(roundedRect: rect, xRadius: 8, yRadius: 8).fill()
        let side: CGFloat = 20
        NSGraphicsContext.current?.imageInterpolation = .high
        icon.draw(in: NSRect(x: (size - side) / 2, y: (size - side) / 2, width: side, height: side), from: .zero, operation: .sourceOver, fraction: 1)
        return true
    }
    if faviconTiles.count > 300 { faviconTiles.removeAll() }
    faviconTiles[path] = tile
    return tile
}

/// What a row of the panel stands for.
enum Row {
    case window(WindowItem)
    case note(NoteItem)
    case chrome(ChromeWindow)
    case tab(ChromeWindow, ChromeTab)
    /// a pinned Chrome tab (Enter brings it up, or opens its page again)
    case pin(ChromePin)

    /// Stable across refreshes, to keep the selection.
    var id: String {
        switch self {
        case .window(let w): return "w:" + w.path
        case .note(let n): return "n:" + n.url
        case .chrome(let w): return "c:" + w.id
        case .tab(let w, let t): return "t:" + w.id + ":" + t.id
        case .pin(let p): return "p:" + p.id
        }
    }

    var tint: NSColor {
        switch self {
        case .window(let w): return color(hex: w.color)
        case .note(let n): return vaultColor(n.vault)
        case .chrome(let w), .tab(let w, _): return w.incognito ? NSColor.systemGray : chromeBlue
        case .pin: return chromeBlue
        }
    }
}

/// A color per vault that stays the same between runs (Swift's own hashing is randomized).
func vaultColor(_ name: String) -> NSColor {
    var h: UInt32 = 5381
    for u in name.unicodeScalars { h = (h &* 33) &+ u.value }
    return NSColor(hue: CGFloat(h % 360) / 360, saturation: 0.45, brightness: 0.78, alpha: 1)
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

/// The codicon font of the pulpfixer extension, shipped in this app's Resources (`codicon.ttf`, made by
/// `scripts/codicons.mjs`). Read from `resources/` next to the app (`resourceURL`); nil when it is missing, and the row keeps its letter.
///
/// Only a success is kept: a lazy global would keep a failure (the file briefly missing while `pf update` rewrote `resources/`,
/// a font manager hiccup) until the app restarted, so every row would show its letter. A failure is asked again after a few seconds.
var codiconDescriptorCache: CTFontDescriptor?
var codiconDescriptorFailedAt: Date?

var codiconDescriptor: CTFontDescriptor? {
    if let cached = codiconDescriptorCache { return cached }
    if let failed = codiconDescriptorFailedAt, Date().timeIntervalSince(failed) < 3 { return nil }
    guard let url = resourceURL("codicon", "ttf"),
          let list = CTFontManagerCreateFontDescriptorsFromURL(url as CFURL) as? [CTFontDescriptor],
          let first = list.first else {
        codiconDescriptorFailedAt = Date()
        return nil
    }
    codiconDescriptorCache = first
    codiconDescriptorFailedAt = nil
    return first
}

/// The codicon with this code point as text in the font, or nil (no font, or a code point that is not a character).
func codiconText(_ glyph: Int?, size: CGFloat, color: NSColor) -> NSAttributedString? {
    guard let glyph = glyph, glyph > 0, glyph <= 0xFFFF, let descriptor = codiconDescriptor,
          let scalar = UnicodeScalar(UInt32(glyph)) else { return nil }
    let font = CTFontCreateWithFontDescriptor(descriptor, size, nil) as NSFont
    return NSAttributedString(string: String(Character(scalar)), attributes: [.font: font, .foregroundColor: color])
}

/// Decoded logos by file path with the file's modification time, and the last logo that decoded for each folder. A copy
/// pf is replacing, or one that cannot be decoded for a moment, then shows the folder's previous logo instead of a letter;
/// a folder whose list entry has no logo at all (pf says it has none) is not given an old one.
var logoImages: [String: (mtime: Date?, image: NSImage)] = [:]
var lastLogoByFolder: [String: NSImage] = [:]

func loadedLogo(for item: WindowItem) -> NSImage? {
    guard let logo = item.logo, logo.hasPrefix("/") else {
        lastLogoByFolder[item.path] = nil
        return nil
    }
    let mtime = (try? FileManager.default.attributesOfItem(atPath: logo))?[.modificationDate] as? Date
    if let hit = logoImages[logo], hit.mtime == mtime { return hit.image }
    if let img = NSImage(contentsOfFile: logo), img.size.width > 0, img.size.height > 0 {
        if logoImages.count > 400 { logoImages.removeAll() }
        logoImages[logo] = (mtime, img)
        lastLogoByFolder[item.path] = img
        return img
    }
    return logoImages[logo]?.image ?? lastLogoByFolder[item.path]
}

/// The logo drawn in a square the way the Repo Identity card does: the square stays a square. "contain" (the default)
/// fits the whole image inside it; "height" makes the image as tall as the square and keeps its shape, so a wide logo
/// is cropped (both sides when centered, the side away from the alignment otherwise). `align` places it horizontally.
func placedLogo(_ img: NSImage, fit: String?, align: String?, size: CGFloat) -> NSImage {
    let iw = img.size.width, ih = img.size.height
    let scale = fit == "height" ? size / ih : min(size / iw, size / ih)
    let w = iw * scale, h = ih * scale
    let x: CGFloat
    switch align {
    case "left": x = 0
    case "right": x = size - w
    default: x = (size - w) / 2
    }
    let dest = NSRect(x: x, y: (size - h) / 2, width: w, height: h)
    // a plain contain-and-center logo is the image itself: no redraw needed
    if fit != "height" && align != "left" && align != "right" { return img }
    return NSImage(size: NSSize(width: size, height: size), flipped: false) { _ in
        img.draw(in: dest, from: .zero, operation: .sourceOver, fraction: 1)
        return true
    }
}

/// The logo; else the repo's codicon in white on a square in its tint color; else that square with the project's first letter.
func logoImage(for item: WindowItem, size: CGFloat) -> NSImage {
    if let img = loadedLogo(for: item) { return placedLogo(img, fit: item.logoFit, align: item.logoAlign, size: size) }
    let tint = color(hex: item.color)
    let letter = String(item.name.first ?? "?").uppercased()
    let glyph = codiconText(item.iconGlyph, size: size * 0.62, color: .white)
    return NSImage(size: NSSize(width: size, height: size), flipped: false) { rect in
        tint.setFill()
        NSBezierPath(roundedRect: rect, xRadius: 8, yRadius: 8).fill()
        if let glyph = glyph {
            let ts = glyph.size()
            glyph.draw(at: NSPoint(x: rect.midX - ts.width / 2, y: rect.midY - ts.height / 2))
            return true
        }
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

/// A note: a tinted note icon (the vault's color), the title with its vault and folder, and how it got here.
final class NoteCell: NSView {
    init(item: NoteItem, index: Int) {
        super.init(frame: .zero)
        let tint = vaultColor(item.vault)

        let badge = NSView()
        badge.wantsLayer = true
        badge.layer?.cornerRadius = 8
        badge.layer?.backgroundColor = tint.cgColor
        badge.translatesAutoresizingMaskIntoConstraints = false
        let glyph = NSImageView()
        glyph.translatesAutoresizingMaskIntoConstraints = false
        var symbol: NSImage?
        if #available(macOS 11.0, *) { symbol = NSImage(systemSymbolName: "doc.text", accessibilityDescription: nil) }
        if let symbol = symbol {
            glyph.image = symbol
            glyph.contentTintColor = .white
            glyph.imageScaling = .scaleProportionallyUpOrDown
        }
        badge.addSubview(glyph)

        let place = item.folder.isEmpty ? item.vault : item.vault + " \u{00B7} " + item.folder
        let title = NSMutableAttributedString(
            string: item.title,
            attributes: [.font: NSFont.systemFont(ofSize: 14, weight: .semibold), .foregroundColor: NSColor.labelColor])
        title.append(NSAttributedString(
            string: "   " + place,
            attributes: [.font: NSFont.systemFont(ofSize: 11), .foregroundColor: NSColor.tertiaryLabelColor]))
        let name = NSTextField(labelWithAttributedString: title)
        name.lineBreakMode = .byTruncatingTail
        name.translatesAutoresizingMaskIntoConstraints = false

        // line 2: pinned in pf, in Obsidian's Bookmarks (and the group), or just opened last
        let small = NSFont.systemFont(ofSize: 11.5)
        let how = NSMutableAttributedString()
        if item.pinned {
            how.append(NSAttributedString(string: "\u{2605} pinned", attributes: [.font: NSFont.systemFont(ofSize: 11.5, weight: .semibold), .foregroundColor: NSColor.systemOrange]))
        } else if item.bookmarked {
            how.append(NSAttributedString(string: "\u{25C6} bookmark", attributes: [.font: small, .foregroundColor: NSColor.secondaryLabelColor]))
        } else if item.source == "found" {
            how.append(NSAttributedString(string: "\u{25C7} note in vault", attributes: [.font: small, .foregroundColor: NSColor.secondaryLabelColor]))
        } else {
            how.append(NSAttributedString(string: "\u{25CB} recently opened", attributes: [.font: small, .foregroundColor: NSColor.tertiaryLabelColor]))
        }
        if let group = item.group {
            how.append(NSAttributedString(string: "  \u{00B7}  " + group, attributes: [.font: small, .foregroundColor: NSColor.secondaryLabelColor]))
        }
        how.append(NSAttributedString(
            string: item.pinned ? "  \u{00B7}  \u{2318}P unpins" : "  \u{00B7}  \u{2318}P pins",
            attributes: [.font: small, .foregroundColor: NSColor.tertiaryLabelColor]))
        let sub = NSTextField(labelWithAttributedString: how)
        sub.lineBreakMode = .byTruncatingTail
        sub.translatesAutoresizingMaskIntoConstraints = false

        let key = NSTextField(labelWithString: index < 9 ? "\u{2318}\(index + 1)" : "")
        key.font = NSFont.systemFont(ofSize: 11)
        key.textColor = .tertiaryLabelColor
        key.alignment = .right
        key.translatesAutoresizingMaskIntoConstraints = false

        for v in [badge, name, sub, key] { addSubview(v) }
        NSLayoutConstraint.activate([
            badge.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 24),
            badge.centerYAnchor.constraint(equalTo: centerYAnchor),
            badge.widthAnchor.constraint(equalToConstant: 32),
            badge.heightAnchor.constraint(equalToConstant: 32),
            glyph.centerXAnchor.constraint(equalTo: badge.centerXAnchor),
            glyph.centerYAnchor.constraint(equalTo: badge.centerYAnchor),
            glyph.widthAnchor.constraint(equalToConstant: 18),
            glyph.heightAnchor.constraint(equalToConstant: 18),
            key.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -18),
            key.centerYAnchor.constraint(equalTo: centerYAnchor),
            key.widthAnchor.constraint(equalToConstant: 72),
            name.leadingAnchor.constraint(equalTo: badge.trailingAnchor, constant: 12),
            name.trailingAnchor.constraint(equalTo: key.leadingAnchor, constant: -8),
            name.bottomAnchor.constraint(equalTo: centerYAnchor, constant: 1),
            sub.leadingAnchor.constraint(equalTo: name.leadingAnchor),
            sub.trailingAnchor.constraint(equalTo: name.trailingAnchor),
            sub.topAnchor.constraint(equalTo: centerYAnchor, constant: 2),
        ])
    }

    required init?(coder: NSCoder) { fatalError("not used") }
}

/// A Chrome window (its visible tab and how many tabs it has), one tab found by a search, or a pinned tab. A pinned
/// tab says so, and `⌘P` pins or unpins the one the row stands for.
final class ChromeCell: NSView {
    private static let small = NSFont.systemFont(ofSize: 11)

    private static func pinned() -> NSAttributedString {
        NSAttributedString(string: "\u{2605} pinned", attributes: [.font: NSFont.systemFont(ofSize: 11, weight: .semibold), .foregroundColor: NSColor.systemOrange])
    }

    private static func hint(_ text: String) -> NSAttributedString {
        NSAttributedString(string: "  \u{00B7}  " + text, attributes: [.font: small, .foregroundColor: NSColor.tertiaryLabelColor])
    }

    private static func note(_ text: String, _ color: NSColor) -> NSAttributedString {
        NSAttributedString(string: text, attributes: [.font: small, .foregroundColor: color])
    }

    convenience init(window: ChromeWindow, tab: ChromeTab?, index: Int) {
        // a window shows its visible tab, a search result shows the tab that matched
        let shownTab = tab ?? window.activeTab
        var heading = shownTab?.title ?? ""
        if window.incognito { heading = "Incognito window" }
        else if heading.isEmpty { heading = "Untitled" }
        let host = window.incognito ? "" : (shownTab?.host ?? "")

        let tabs = window.tabCount == 1 ? "1 tab" : "\(window.tabCount) tabs"
        let how = NSMutableAttributedString()
        let isPinned = shownTab?.pinned != nil
        if isPinned { how.append(ChromeCell.pinned()) }
        if let tab = tab {
            let active = window.activeTab?.id == tab.id
            if isPinned { how.append(ChromeCell.hint("window \(window.index) of Chrome")) }
            else {
                how.append(ChromeCell.note(active ? "\u{25CF} visible tab" : "\u{25CB} tab", active ? NSColor.systemBlue : NSColor.secondaryLabelColor))
                how.append(ChromeCell.hint("window \(window.index) of Chrome"))
            }
            how.append(ChromeCell.hint(tabs))
        } else {
            if isPinned { how.append(ChromeCell.hint("Chrome window \(window.index)")) }
            else {
                how.append(ChromeCell.note(window.incognito ? "\u{25CF} incognito" : "\u{25CB} Chrome window \(window.index)", window.incognito ? NSColor.secondaryLabelColor : NSColor.tertiaryLabelColor))
            }
            how.append(NSAttributedString(string: "  \u{00B7}  \(tabs)", attributes: [.font: ChromeCell.small, .foregroundColor: NSColor.secondaryLabelColor]))
        }
        // only a tab that is not incognito can be pinned
        if !window.incognito, shownTab != nil { how.append(ChromeCell.hint(isPinned ? "\u{2318}P unpins" : "\u{2318}P pins")) }
        self.init(heading: heading, host: host, dim: window.incognito, how: how, index: index, icon: window.incognito ? nil : shownTab?.icon)
    }

    /// A pinned tab: where it is open now, or that Enter opens its page again.
    convenience init(pin: ChromePin, index: Int) {
        let heading = pin.title.isEmpty ? (pin.host.isEmpty ? "Untitled" : pin.host) : pin.title
        let how = NSMutableAttributedString()
        how.append(ChromeCell.pinned())
        if pin.open != nil { how.append(ChromeCell.hint("open in Chrome")) }
        else { how.append(ChromeCell.hint("not open: opens the page again")) }
        how.append(ChromeCell.hint("\u{2318}P unpins"))
        self.init(heading: heading, host: pin.title.isEmpty ? "" : pin.host, dim: false, how: how, index: index, icon: pin.icon)
    }

    init(heading: String, host: String, dim: Bool, how: NSAttributedString, index: Int, icon iconPath: String? = nil) {
        super.init(frame: .zero)
        let icon = NSImageView()
        // the site's own icon when pf has one, else the Chrome app icon
        icon.image = faviconTile(iconPath) ?? chromeIcon
        icon.imageScaling = .scaleProportionallyUpOrDown
        icon.alphaValue = dim ? 0.55 : 1
        icon.translatesAutoresizingMaskIntoConstraints = false

        let title = NSMutableAttributedString(
            string: heading,
            attributes: [.font: NSFont.systemFont(ofSize: 13, weight: .semibold), .foregroundColor: NSColor.labelColor])
        if !host.isEmpty {
            title.append(NSAttributedString(
                string: "   " + host,
                attributes: [.font: NSFont.systemFont(ofSize: 10.5), .foregroundColor: NSColor.tertiaryLabelColor]))
        }
        let name = NSTextField(labelWithAttributedString: title)
        name.lineBreakMode = .byTruncatingTail
        name.maximumNumberOfLines = 1
        name.translatesAutoresizingMaskIntoConstraints = false

        let sub = NSTextField(labelWithAttributedString: how)
        sub.lineBreakMode = .byTruncatingTail
        sub.maximumNumberOfLines = 1
        sub.translatesAutoresizingMaskIntoConstraints = false

        let key = NSTextField(labelWithString: index < 9 ? "\u{2318}\(index + 1)" : "")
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
    case active, recent, notes, chrome

    var title: String {
        switch self {
        case .active: return "Active"
        case .recent: return "Recent"
        case .notes: return "Notes"
        case .chrome: return "Chrome"
        }
    }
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
    var onCommandPin: (() -> Bool)?
    /// Insert (the Help key on a Mac keyboard, key code 114): pin or unpin the selected note
    var onInsertPin: (() -> Bool)?
    var onCommandDelete: (() -> Bool)?
    var onResignKey: (() -> Void)?

    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        // Command-Delete closes the selected window even with a search typed (a plain Delete then edits the text)
        if event.modifierFlags.intersection(.deviceIndependentFlagsMask) == .command,
           event.keyCode == 51 || event.keyCode == 117,
           onCommandDelete?() == true {
            return true
        }
        if event.modifierFlags.intersection(.deviceIndependentFlagsMask) == .command,
           let ch = event.charactersIgnoringModifiers, let n = Int(ch), n >= 1, n <= 9,
           onCommandDigit?(n - 1) == true {
            return true
        }
        if event.modifierFlags.intersection(.deviceIndependentFlagsMask) == .command,
           event.charactersIgnoringModifiers?.lowercased() == "p",
           onCommandPin?() == true {
            return true
        }
        // Insert on its own (no command, option, control or shift): pins or unpins a note row
        if event.keyCode == 114,
           event.modifierFlags.intersection([.command, .option, .control, .shift]).isEmpty,
           onInsertPin?() == true {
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
    /// the notes of the vaults the suite set up (empty without any: the Notes category is then hidden)
    var notes: [NoteItem] = []
    var noteVaults: [NoteVault] = []
    var shown: [Row] = []
    /// the Chrome windows (`pf chrome windows --json`); only asked for when `pf suite enable chrome` turned the category on
    let chromeEnabled: Bool
    var chromeWindows: [ChromeWindow] = []
    /// the pinned tabs (`pf chrome pin`), oldest first; they lead Active and the Chrome category
    var chromePins: [ChromePin] = []
    var loadingChrome = false
    /// what the Chrome category says while it has no rows (loading, Chrome not running, or why Chrome could not be read)
    var chromeMessage = "Loading Chrome windows..."
    let maxChromeTabs: Int
    var message = "Loading Cursor windows..."
    var query = ""
    var category: Category = .active
    var loading = false
    var loadingNotes = false
    /// A list pf answered with while the panel was already showing windows. It is kept, not drawn: rows that move under the
    /// eyes a second after the panel opened are worse than a list one use behind. It becomes `all` when the panel is hidden
    /// (or opened again), so the next open starts from it.
    var pendingWindows: [WindowItem]?
    /// asks pf for the order again, quietly, a moment after Cursor was left or entered or a pick was recorded
    var quietWork: DispatchWorkItem?
    var appObservers: [NSObjectProtocol] = []
    var openedFromCursor = false
    /// pinned Chrome tabs shown above the windows in Active (pinned notes only show in Notes)
    let maxPinnedOnTop: Int
    /// rows shown before the list scrolls, and the panel's width (`modules.switcher.ui`, clamped)
    let maxRows: Int
    /// notes of the vaults that matched `foundQuery` (`pf switcher notes find`): any note can be pinned from the search
    var foundNotes: [NoteItem] = []
    var foundQuery = ""
    var findWork: DispatchWorkItem?
    /// something was typed since the panel opened: then Delete only edits the text, even once the field is empty again
    var typedSinceOpen = false

    let panel: SwitcherPanel
    let field = NSTextField()
    let activePill = PillView()
    let recentPill = PillView()
    let notesPill = PillView()
    let chromePill = PillView()
    let status = NSTextField(labelWithString: "")
    let table = NSTableView()
    let scroll = NSScrollView()
    let rowHeight: CGFloat = 52
    let width: CGFloat
    /// Chrome could not be read because the user refused (or has not allowed) Automation: the panel then offers the link to the pane
    var chromeDenied = false
    /// what Enter or a click does when the list is empty and the status line has a way out (the permission link)
    var statusAction: (title: String, run: () -> Void)?
    let statusLink = NSButton()
    let headerHeight: CGFloat = 86

    init(config: ServiceConfig, chrome: Bool, ui: SwitcherUI?) {
        self.config = config
        self.chromeEnabled = chrome
        // the same defaults as pf's `SWITCHER_UI`; a value outside a sane range is ignored
        func pick(_ v: Int?, _ fallback: Int, _ range: ClosedRange<Int>) -> Int { v.map { range.contains($0) ? $0 : fallback } ?? fallback }
        maxPinnedOnTop = pick(ui?.maxPinnedOnTop, 5, 0...20)
        maxChromeTabs = pick(ui?.maxChromeTabs, 40, 5...200)
        maxRows = pick(ui?.maxRows, 8, 3...16)
        width = CGFloat(pick(ui?.width, 580, 400...1000))
        panel = SwitcherPanel(
            contentRect: NSRect(x: 0, y: 0, width: width, height: headerHeight + rowHeight),
            styleMask: [.borderless], backing: .buffered, defer: false)
        super.init()
        build()
        // Keep the cache fresh while the panel is closed, so that opening it shows the right order at once and the
        // refresh that follows has nothing to change. The extension logs a window's focus a moment after it happens.
        let center = NSWorkspace.shared.notificationCenter
        for name in [NSWorkspace.didActivateApplicationNotification, NSWorkspace.didDeactivateApplicationNotification] {
            appObservers.append(center.addObserver(forName: name, object: nil, queue: .main) { [weak self] note in
                let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
                if app?.localizedName == "Cursor" { self?.refreshQuietly(after: 1.0) }
            })
        }
    }

    deinit {
        for o in appObservers { NSWorkspace.shared.notificationCenter.removeObserver(o) }
        quietWork?.cancel()
    }

    /// Refresh the window list in the background. While the panel is hidden the result is applied at once (nothing to
    /// see); while it is open `refresh` keeps it back.
    func refreshQuietly(after delay: TimeInterval) {
        quietWork?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self = self, !self.panel.isVisible else { return }
            self.refresh(windowsOnly: true)
        }
        quietWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }

    /// Take the list that was held back while the panel was open.
    func adoptPendingWindows() {
        if let p = pendingWindows {
            all = p
            pendingWindows = nil
        }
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
        panel.onCommandPin = { [weak self] in self?.togglePin() ?? false }
        panel.onInsertPin = { [weak self] in self?.toggleSelectedNotePin() ?? false }
        panel.onCommandDelete = { [weak self] in self?.closeSelected() ?? false }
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
        field.placeholderString = placeholder()
        field.delegate = self
        field.translatesAutoresizingMaskIntoConstraints = false

        status.font = NSFont.systemFont(ofSize: 12)
        status.textColor = .secondaryLabelColor
        status.alignment = .center
        status.translatesAutoresizingMaskIntoConstraints = false

        // a link-looking button under the status line (the permission pane); hidden unless `statusAction` is set
        statusLink.isBordered = false
        statusLink.setButtonType(.momentaryChange)
        statusLink.target = self
        statusLink.action = #selector(statusLinkClicked)
        statusLink.isHidden = true
        statusLink.translatesAutoresizingMaskIntoConstraints = false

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
        notesPill.translatesAutoresizingMaskIntoConstraints = false
        notesPill.isHidden = true
        chromePill.translatesAutoresizingMaskIntoConstraints = false
        chromePill.isHidden = !chromeEnabled
        // a stack, so a category that is absent leaves no gap
        let pills = NSStackView(views: [activePill, recentPill, notesPill, chromePill])
        pills.orientation = .horizontal
        pills.spacing = 4
        pills.translatesAutoresizingMaskIntoConstraints = false
        let hint = NSTextField(labelWithString: "\u{2190} \u{2192}")
        hint.font = NSFont.systemFont(ofSize: 11)
        hint.textColor = .tertiaryLabelColor
        hint.translatesAutoresizingMaskIntoConstraints = false

        for v in [field, pills, hint, rule, scroll, status, statusLink] { blur.addSubview(v) }
        NSLayoutConstraint.activate([
            field.topAnchor.constraint(equalTo: blur.topAnchor, constant: 16),
            field.leadingAnchor.constraint(equalTo: blur.leadingAnchor, constant: 24),
            field.trailingAnchor.constraint(equalTo: blur.trailingAnchor, constant: -24),
            field.heightAnchor.constraint(equalToConstant: 30),
            pills.topAnchor.constraint(equalTo: field.bottomAnchor, constant: 6),
            pills.leadingAnchor.constraint(equalTo: blur.leadingAnchor, constant: 18),
            hint.trailingAnchor.constraint(equalTo: blur.trailingAnchor, constant: -24),
            hint.centerYAnchor.constraint(equalTo: pills.centerYAnchor),
            rule.topAnchor.constraint(equalTo: pills.bottomAnchor, constant: 8),
            rule.leadingAnchor.constraint(equalTo: blur.leadingAnchor),
            rule.trailingAnchor.constraint(equalTo: blur.trailingAnchor),
            scroll.topAnchor.constraint(equalTo: rule.bottomAnchor, constant: 2),
            scroll.leadingAnchor.constraint(equalTo: blur.leadingAnchor),
            scroll.trailingAnchor.constraint(equalTo: blur.trailingAnchor),
            scroll.bottomAnchor.constraint(equalTo: blur.bottomAnchor, constant: -4),
            status.centerXAnchor.constraint(equalTo: blur.centerXAnchor),
            status.centerYAnchor.constraint(equalTo: scroll.centerYAnchor, constant: -12),
            statusLink.centerXAnchor.constraint(equalTo: blur.centerXAnchor),
            statusLink.topAnchor.constraint(equalTo: status.bottomAnchor, constant: 4),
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
        typedSinceOpen = false
        category = .active
        findWork?.cancel()
        foundNotes = []
        foundQuery = ""
        quietWork?.cancel()
        adoptPendingWindows()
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
        adoptPendingWindows()
    }

    func position() {
        let mouse = NSEvent.mouseLocation
        let screen = NSScreen.screens.first { NSMouseInRect(mouse, $0.frame, false) } ?? NSScreen.main ?? NSScreen.screens[0]
        let f = screen.visibleFrame
        let size = panel.frame.size
        panel.setFrameOrigin(NSPoint(x: f.midX - size.width / 2, y: f.maxY - size.height - f.height * 0.2))
    }

    func resize() {
        // an empty list that offers a link needs room for the line and the link
        let rows = max(shown.isEmpty && statusAction != nil ? 2 : 1, min(shown.count, maxRows))
        let height = headerHeight + CGFloat(rows) * rowHeight + 6
        var frame = panel.frame
        frame.origin.y += frame.height - height
        frame.size = NSSize(width: width, height: height)
        panel.setFrame(frame, display: true)
    }

    // MARK: data

    func refresh(windowsOnly: Bool = false) {
        guard !loading else { return }
        loading = true
        let argv = config.pf + ["switcher", "list", "--json"]
        let path = config.path
        DispatchQueue.global(qos: .userInitiated).async {
            let data = run(argv, path: path)
            let list = data.flatMap { try? JSONDecoder().decode(WindowList.self, from: $0) }
            DispatchQueue.main.async {
                self.loading = false
                if let list = list, list.schema == supportedListSchema, self.panel.isVisible, !self.all.isEmpty {
                    // the panel already shows windows: remember the new order for the next time, draw nothing
                    self.pendingWindows = list.windows
                    return
                }
                if let list = list, list.schema == supportedListSchema {
                    self.all = list.windows
                    self.pendingWindows = nil
                    self.message = list.windows.isEmpty ? "No Cursor windows are open" : ""
                } else if list == nil && !self.all.isEmpty {
                    // a failed read (Cursor rewriting its state, pf busy) keeps the last good list, logos included, instead of
                    // blanking the panel; the next open asks again
                } else {
                    self.all = []
                    self.message = list == nil ? "Could not run pf switcher list (is pf on this machine?)" : "Update pf: this helper is older than pf"
                }
                self.applyFilter()
            }
        }
        if windowsOnly { return }
        refreshNotes()
        refreshChrome()
    }

    /// Chrome has its own command and is asked only when the category is on. A rebuild's one-shot flag is handled here
    /// when Chrome was not running at launch. A refusal (or Chrome missing) shows up as the category's message, never
    /// as an error dialog, except that one ask from the helper itself.
    func refreshChrome() {
        guard chromeEnabled, !loadingChrome else { return }
        repairChromeAutomationIfAsked()
        loadingChrome = true
        let argv = config.pf + ["chrome", "windows", "--json"]
        let path = config.path
        DispatchQueue.global(qos: .userInitiated).async {
            // -1743: the user refused Automation for this app. pf always runs: with the Chrome bridge extension loaded it needs no
            // Automation at all, so a refusal only matters when pf then fails. The panel never asks (no dialog from here); pf's own
            // AppleScript call does that the first time. A failed read plus -1743 lets the panel say so and link to the pane.
            let data = run(argv, path: path)
            let list = data.flatMap { try? JSONDecoder().decode(ChromeList.self, from: $0) }
            let deniedNow = list == nil && automationStatus(bundleId: chromeBundleId) == chromeNotPermitted
            DispatchQueue.main.async {
                self.loadingChrome = false
                self.chromeDenied = deniedNow
                if let list = list, list.schema == supportedChromeSchema {
                    self.chromeWindows = list.windows
                    self.chromePins = list.pins ?? []
                    self.chromeMessage = !list.running ? "Google Chrome is not running" : (list.windows.isEmpty ? "Google Chrome has no windows open" : "")
                } else {
                    self.chromeWindows = []
                    self.chromePins = []
                    if deniedNow {
                        self.chromeMessage = "pulpfixer is not allowed to control Google Chrome. If Settings shows pulpfixer on, run: pf service repair"
                    } else {
                        self.chromeMessage = list == nil
                            ? "Could not read Chrome: allow pulpfixer in System Settings > Privacy & Security > Automation"
                            : "Update pf: this helper is older than pf"
                    }
                }
                self.applyFilterKeepingSelection()
            }
        }
    }

    func placeholder() -> String {
        chromeEnabled ? "Switch Cursor window, open a folder, a note or a Chrome tab..." : "Switch Cursor window, open a folder or a note..."
    }

    /// Every word of the search must be in the tab's title or site (incognito tabs have neither, so they never match).
    func matches(_ tab: ChromeTab, _ query: String) -> Bool {
        let hay = (tab.title + " " + tab.host).lowercased()
        return query.lowercased().split(separator: " ").allSatisfy { hay.contains($0) }
    }

    /// The pinned tabs a search finds (every word in the title or site).
    func searchedPins() -> [Row] {
        let words = query.lowercased().split(separator: " ")
        return chromePins.filter { pin in
            let hay = (pin.title + " " + pin.host).lowercased()
            return words.allSatisfy { hay.contains($0) }
        }.map { Row.pin($0) }
    }

    /// The Chrome tabs a search finds, window by window (frontmost first), at most `maxChromeTabs`. A pinned tab is
    /// shown once, as its pin.
    func searchedTabs() -> [Row] {
        var rows: [Row] = []
        for w in chromeWindows where !w.incognito {
            for t in w.tabs where t.pinned == nil && matches(t, query) {
                rows.append(Row.tab(w, t))
                if rows.count >= maxChromeTabs { return rows }
            }
        }
        return rows
    }

    /// The notes come from their own command: an older pf does not have it, and the Notes category is then simply absent.
    func refreshNotes() {
        guard !loadingNotes else { return }
        loadingNotes = true
        let argv = config.pf + ["switcher", "notes", "--json"]
        let path = config.path
        DispatchQueue.global(qos: .userInitiated).async {
            let data = run(argv, path: path)
            let list = data.flatMap { try? JSONDecoder().decode(NoteList.self, from: $0) }
            DispatchQueue.main.async {
                self.loadingNotes = false
                if let list = list, list.schema == supportedNotesSchema {
                    self.notes = list.notes
                    self.noteVaults = list.vaults
                } else {
                    self.notes = []
                    self.noteVaults = []
                }
                self.applyFilterKeepingSelection()
                // a pin may have changed what a search shows
                self.scheduleFind(immediately: true)
            }
        }
    }

    /// The rows may have moved while something loaded: keep the selected one when it is still there.
    func applyFilterKeepingSelection() {
        let keep = table.selectedRow >= 0 && table.selectedRow < shown.count ? shown[table.selectedRow].id : nil
        applyFilter()
        if let keep = keep, let at = shown.firstIndex(where: { $0.id == keep }) {
            table.selectRowIndexes(IndexSet(integer: at), byExtendingSelection: false)
            table.scrollRowToVisible(at)
        }
    }

    /// With something typed, ask pf for the notes of the vaults that match (any note can be pinned from there). Debounced,
    /// and a result that is not for the current text is dropped.
    func scheduleFind(immediately: Bool = false) {
        findWork?.cancel()
        let q = field.stringValue.trimmingCharacters(in: .whitespaces)
        // a text that starts with a dash would read as an option
        if q.isEmpty || noteVaults.isEmpty || q.hasPrefix("-") {
            if !foundNotes.isEmpty {
                foundNotes = []
                foundQuery = ""
                if !q.isEmpty { applyFilterKeepingSelection() }
            }
            return
        }
        let argv = config.pf + ["switcher", "notes", "find", "--json", q]
        let path = config.path
        let work = DispatchWorkItem { [weak self] in
            DispatchQueue.global(qos: .userInitiated).async {
                let data = run(argv, path: path)
                let list = data.flatMap { try? JSONDecoder().decode(NoteList.self, from: $0) }
                DispatchQueue.main.async {
                    guard let self = self, self.field.stringValue.trimmingCharacters(in: .whitespaces) == q else { return }
                    self.foundQuery = q
                    self.foundNotes = (list?.schema == supportedNotesSchema) ? (list?.notes ?? []) : []
                    self.applyFilterKeepingSelection()
                }
            }
        }
        findWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + (immediately ? 0 : 0.15), execute: work)
    }

    /// What a search shows of the notes: the ones pf listed for the panel and the ones the vault search found, once each.
    func searchedNotes() -> [NoteItem] {
        var result = notes.filter { matches($0, query) }
        let have = Set(result.map { $0.url })
        // while a newer search is on its way, the older answer still counts when it fits the text
        let found = foundQuery == query ? foundNotes : foundNotes.filter { matches($0, query) }
        for n in found where !have.contains(n.url) { result.append(n) }
        return result
    }

    func matches(_ item: NoteItem, _ query: String) -> Bool {
        let q = query.lowercased()
        return item.title.lowercased().contains(q) || item.folder.lowercased().contains(q) || item.vault.lowercased().contains(q)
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
        // Notes only exist when the suite set up a vault
        if category == .notes && noteVaults.isEmpty { category = .active }
        if category == .chrome && !chromeEnabled { category = .active }
        // with nothing typed: the selected category, Active (open windows), Recent (history folders with no window) or
        // Notes (pinned first), all already in pf's order. Typing searches all of them, open windows first, so a folder
        // that is not open yet can be opened in a new window
        if query.isEmpty {
            switch category {
            case .active:
                // pinned Chrome tabs lead, before anything is typed (at most `maxPinnedOnTop`); pinned notes stay
                // in the Notes category only. The selection still starts on the windows
                let pinnedTabs = chromePins.prefix(maxPinnedOnTop).map { Row.pin($0) }
                shown = pinnedTabs + all.filter { $0.isOpen }.map { Row.window($0) }
            case .recent: shown = all.filter { !$0.isOpen }.map { Row.window($0) }
            case .notes: shown = notes.map { Row.note($0) }
            case .chrome: shown = chromePins.map { Row.pin($0) } + chromeWindows.map { Row.chrome($0) }
            }
        } else {
            shown = all.filter { matches($0, query) }.map { Row.window($0) } + searchedNotes().map { Row.note($0) } + searchedPins() + searchedTabs()
        }
        updatePills()
        table.reloadData()
        var empty = ""
        if shown.isEmpty {
            if all.isEmpty && notes.isEmpty && chromeWindows.isEmpty && category != .notes && category != .chrome { empty = message }
            else if !query.isEmpty {
                var kinds = ["window", "folder"]
                if !noteVaults.isEmpty { kinds.append("note") }
                if chromeEnabled { kinds.append("tab") }
                empty = kinds.count == 2 ? "No window or recent folder matches" : "No " + kinds.dropLast().joined(separator: ", ") + " or " + kinds[kinds.count - 1] + " matches"
            }
            else {
                switch category {
                case .active: empty = "No Cursor windows are open"
                case .recent: empty = "No other recent folders"
                case .notes: empty = "No notes yet: bookmark one in Obsidian or pin it with \u{2318}P"
                case .chrome: empty = chromeMessage
                }
            }
        }
        status.stringValue = empty
        status.isHidden = !shown.isEmpty
        // a refused permission has a way out: the link opens the pane (Enter does too)
        if shown.isEmpty && query.isEmpty && category == .chrome && chromeDenied {
            statusAction = (title: "Open Automation settings  \u{21A9}", run: { [weak self] in self?.openAutomationSettings() })
        } else {
            statusAction = nil
        }
        if let action = statusAction {
            statusLink.attributedTitle = NSAttributedString(string: action.title, attributes: [
                .font: NSFont.systemFont(ofSize: 12, weight: .medium),
                .foregroundColor: NSColor.linkColor,
                .underlineStyle: NSUnderlineStyle.single.rawValue,
            ])
            statusLink.isHidden = false
        } else {
            statusLink.isHidden = true
        }
        resize()
        if !shown.isEmpty {
            // in Active the first window is the one that was active; from inside Cursor that is the one you are in, so
            // the next one is selected. Pinned Chrome tabs above the windows are reached with the up arrow
            var first = 0
            if query.isEmpty && category == .active {
                let lead = shown.prefix {
                    switch $0 {
                    case .note, .pin: return true
                    default: return false
                    }
                }.count
                let windows = shown.count - lead
                first = windows == 0 ? 0 : lead + ((openedFromCursor && windows > 1) ? 1 : 0)
            }
            table.selectRowIndexes(IndexSet(integer: first), byExtendingSelection: false)
            table.scrollRowToVisible(first)
        }
    }

    /// The categories this machine has: Notes only with a vault the suite set up, Chrome only when the suite turned it on.
    var categories: [Category] {
        var list: [Category] = [.active, .recent]
        if !noteVaults.isEmpty { list.append(.notes) }
        if chromeEnabled { list.append(.chrome) }
        return list
    }

    /// Counts in the pills; while searching no category is selected, because the search covers all of them.
    func updatePills() {
        let open = all.filter { $0.isOpen }.count
        let recent = all.count - open
        let searching = !query.isEmpty
        activePill.update("\(Category.active.title) \(open)", selected: !searching && category == .active)
        recentPill.update("\(Category.recent.title) \(recent)", selected: !searching && category == .recent)
        notesPill.isHidden = noteVaults.isEmpty
        notesPill.update("\(Category.notes.title) \(notes.count)", selected: !searching && category == .notes)
        chromePill.isHidden = !chromeEnabled
        chromePill.update("\(Category.chrome.title) \(chromeDenied ? "!" : String(chromeWindows.count))", selected: !searching && category == .chrome)
    }

    /// Left and right arrows: Active, Recent, Notes, Chrome (those that exist), no wrap. Only with nothing typed, so the arrows still move the caret.
    func switchCategory(_ delta: Int) -> Bool {
        guard field.stringValue.isEmpty else { return false }
        let list = categories
        let at = list.firstIndex(of: category) ?? 0
        let next = list[max(0, min(list.count - 1, at + delta))]
        if next != category {
            category = next
            applyFilter()
        }
        return true
    }

    // MARK: permissions

    @objc func statusLinkClicked() { statusAction?.run() }

    /// Open Privacy & Security > Automation (the link comes from `service.json`). The panel steps aside so the pane is in front; the next
    /// time it opens it asks again, so the message is gone once the permission was given.
    func openAutomationSettings() {
        panel.orderOut(nil)
        openSettings(config, "automation")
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
        switch shown[index] {
        case .window(let w): open(w)
        case .note(let n): openNote(n)
        case .chrome(let w): openChrome(w, tab: nil)
        case .tab(let w, let t): openChrome(w, tab: t.id)
        case .pin(let p): openPin(p)
        }
        return true
    }

    /// `pf chrome focus --pin <id>`: pf finds the tab (or opens the page again). The id is the hex pf printed.
    func openPin(_ pin: ChromePin) {
        guard isPinId(pin.id) else { return }
        panel.orderOut(nil)
        let argv = config.pf + ["chrome", "focus", "--pin", pin.id]
        let path = config.path
        DispatchQueue.global(qos: .userInitiated).async { _ = run(argv, path: path) }
    }

    /// `pf chrome focus <window> [--tab <tab>]`: the ids are the digits pf printed, anything else is dropped.
    func openChrome(_ window: ChromeWindow, tab: String?) {
        guard isChromeId(window.id), tab.map(isChromeId) ?? true else { return }
        panel.orderOut(nil)
        var argv = config.pf + ["chrome", "focus", window.id]
        if let tab = tab { argv += ["--tab", tab] }
        let path = config.path
        DispatchQueue.global(qos: .userInitiated).async { _ = run(argv, path: path) }
    }

    /// pf built the link; nothing else is ever handed to `open`.
    func openNote(_ item: NoteItem) {
        guard item.url.hasPrefix("obsidian://open?") else { return }
        panel.orderOut(nil)
        let path = config.path
        DispatchQueue.global(qos: .userInitiated).async { _ = run(["/usr/bin/open", item.url], path: path) }
    }

    /// Command-P: pin the selected note or Chrome tab in pf, or take its pin away. Returns false (not handled) on a Cursor window row.
    func togglePin() -> Bool {
        guard panel.isVisible, table.selectedRow >= 0, table.selectedRow < shown.count else { return false }
        switch shown[table.selectedRow] {
        case .note(let item): return toggleNotePin(item)
        case .chrome(let w): return toggleChromePin(window: w, tab: w.activeTab)
        case .tab(let w, let t): return toggleChromePin(window: w, tab: t)
        case .pin(let p): return runChromePin(["unpin", p.id], id: p.id)
        case .window: return false
        }
    }

    /// Insert: the same as Command-P, but only on a note row. Returns false (not handled) on any other row.
    func toggleSelectedNotePin() -> Bool {
        guard panel.isVisible, table.selectedRow >= 0, table.selectedRow < shown.count,
              case .note(let item) = shown[table.selectedRow] else { return false }
        return toggleNotePin(item)
    }

    /// `pf chrome pin <window> <tab>` or `pf chrome unpin <pin>`. A row that cannot be pinned (an incognito tab) is handled and does nothing.
    func toggleChromePin(window: ChromeWindow, tab: ChromeTab?) -> Bool {
        guard let tab = tab, !window.incognito else { return true }
        if let pinned = tab.pinned { return runChromePin(["unpin", pinned], id: pinned) }
        guard isChromeId(window.id), isChromeId(tab.id) else { return true }
        return runChromePin(["pin", window.id, tab.id], id: nil)
    }

    /// Ids are the digits or hex pf printed, never free text. pf re-reads Chrome and the list is refreshed once it is done.
    func runChromePin(_ args: [String], id: String?) -> Bool {
        if let id = id, !isPinId(id) { return true }
        let argv = config.pf + ["chrome"] + args
        let path = config.path
        DispatchQueue.global(qos: .userInitiated).async {
            _ = run(argv, path: path)
            DispatchQueue.main.async { self.refreshChrome() }
        }
        return true
    }

    func toggleNotePin(_ item: NoteItem) -> Bool {
        guard let vault = noteVaults.first(where: { $0.id == item.vaultId }), vault.path.hasPrefix("/") else { return true }
        // an absolute path, so a note name can never be read as an option
        let argv = config.pf + ["switcher", "notes", item.pinned ? "unpin" : "pin", vault.path + "/" + item.path]
        let path = config.path
        DispatchQueue.global(qos: .userInitiated).async {
            _ = run(argv, path: path)
            DispatchQueue.main.async { self.refreshNotes() }
        }
        return true
    }

    /// Delete (or Command-Delete): close the selected Cursor window. `pf switcher close <folder>` leaves a note that the
    /// pulpfixer extension in that window acts on, so no Accessibility permission is needed (Cursor asks about unsaved
    /// files itself). The row moves to Recent at once, since the folder stays in Cursor's history. Returns false (not
    /// handled) on anything but an open window row.
    func closeSelected() -> Bool {
        guard panel.isVisible, table.selectedRow >= 0, table.selectedRow < shown.count,
              case .window(let w) = shown[table.selectedRow], w.isOpen,
              // only an absolute path that pf printed; never an option
              w.path.hasPrefix("/") else { return false }
        let at = table.selectedRow
        let argv = config.pf + ["switcher", "close", w.path]
        let path = config.path
        DispatchQueue.global(qos: .userInitiated).async { _ = run(argv, path: path) }
        if let i = all.firstIndex(where: { $0.path == w.path }) { all[i].open = false }
        applyFilter()
        if !shown.isEmpty {
            let next = min(at, shown.count - 1)
            table.selectRowIndexes(IndexSet(integer: next), byExtendingSelection: false)
            table.scrollRowToVisible(next)
        }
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
        // a list held back from before this pick would undo it
        pendingWindows = nil
        refreshQuietly(after: 2.0)
        let record = config.pf + ["switcher", "record", item.path]
        let path = config.path
        DispatchQueue.global(qos: .userInitiated).async { _ = run(argv, path: path) }
        DispatchQueue.global(qos: .utility).async { _ = run(record, path: path) }
    }

    // MARK: table

    func numberOfRows(in tableView: NSTableView) -> Int { shown.count }

    func tableView(_ tableView: NSTableView, rowViewForRow row: Int) -> NSTableRowView? {
        let v = TintRowView()
        v.tint = shown[row].tint
        return v
    }

    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
        switch shown[row] {
        case .window(let w): return RowCell(item: w, index: row)
        case .note(let n): return NoteCell(item: n, index: row)
        case .chrome(let w): return ChromeCell(window: w, tab: nil, index: row)
        case .tab(let w, let t): return ChromeCell(window: w, tab: t, index: row)
        case .pin(let p): return ChromeCell(pin: p, index: row)
        }
    }

    // MARK: field

    func controlTextDidChange(_ obj: Notification) {
        if !field.stringValue.isEmpty { typedSinceOpen = true }
        applyFilter()
        scheduleFind()
    }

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
            if shown.isEmpty, let action = statusAction { action.run() } else { choose(table.selectedRow) }
        case #selector(NSResponder.cancelOperation(_:)):
            hide(restoreFocus: true)
        case #selector(NSResponder.deleteBackward(_:)), #selector(NSResponder.deleteForward(_:)):
            // Delete closes the selected window in Active, while nothing was typed; otherwise it edits the text
            guard field.stringValue.isEmpty, !typedSinceOpen, category == .active else { return false }
            return closeSelected()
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
        let panel = Switcher(config: config, chrome: options.chrome ?? false, ui: options.ui)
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
