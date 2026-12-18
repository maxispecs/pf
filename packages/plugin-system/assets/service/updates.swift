// The `updates` module: checks now and then whether the registry has a newer pf, and tells the menu bar.
//
// It asks pf (`pf update --status --json`, which does the registry lookup and compares versions); the module holds
// no version logic and never installs anything itself. While a newer pf exists the core puts a badge on the menu bar
// icon (`attention`), lists this module first and offers "Update pf": that opens a Terminal window running
// `pf update` (the script `update.command` next to `service.json`, written by pf), so the update asks its usual
// questions, shows its output, and survives the service being rebuilt and restarted by it.

import AppKit

final class UpdatesModule: ServiceModule {
    let id = "updates"
    let title = "Updates"

    private var config: ServiceConfig?
    private var interval: TimeInterval = 0
    private var firstCheck: Timer?
    private var periodic: Timer?
    private var followUp: Timer?
    private var followUps = 0
    private var wakeObserver: NSObjectProtocol?

    private var checking = false
    private var current: String?
    private var latest: String?
    private var available = false
    private var checkedAt: Date?
    private var failure: String?

    /// First check a little after start (not in the login rush), then every `intervalMinutes`.
    private let firstCheckDelay: TimeInterval = 30
    /// While an update is running in Terminal: look at pf's cached answer this often, for at most `maxFollowUps` times.
    private let followUpEvery: TimeInterval = 20
    private let maxFollowUps = 30

    var attention: String? {
        guard available, let latest = latest else { return nil }
        return "pf v\(latest) is available"
    }

    var statusLine: String {
        if available, let latest = latest {
            return "pf v\(latest) is available" + (current.map { " (you have v\($0))" } ?? "")
        }
        if let why = failure { return "could not check: \(why)" }
        if let at = checkedAt, let current = current {
            let f = DateFormatter()
            f.dateStyle = .none
            f.timeStyle = .short
            return "pf v\(current) is current (checked \(f.string(from: at)))"
        }
        return checking ? "checking..." : (config == nil ? "not started" : "first check soon")
    }

    var actions: [ModuleAction] {
        var list: [ModuleAction] = []
        if available, let latest = latest {
            list.append(ModuleAction(title: "Update pf to v\(latest)...", hint: "opens Terminal", run: { [weak self] in self?.openUpdate() }))
        }
        list.append(ModuleAction(title: checking ? "Checking for updates..." : "Check for updates now", hint: "", run: { [weak self] in self?.check(cached: false) }))
        return list
    }

    func start(config: ServiceConfig, options: ModuleOptions) -> String? {
        self.config = config
        let minutes = options.intervalMinutes ?? 360
        // 0 means "only when asked"; anything else is at least 15 minutes, so a bad config cannot hammer the registry
        interval = minutes > 0 ? TimeInterval(max(minutes, 15)) * 60 : 0

        firstCheck = Timer.scheduledTimer(withTimeInterval: firstCheckDelay, repeats: false) { [weak self] _ in self?.check(cached: false) }
        if interval > 0 {
            let t = Timer.scheduledTimer(withTimeInterval: interval, repeats: true) { [weak self] _ in self?.check(cached: false) }
            t.tolerance = interval / 10
            periodic = t
        }
        // a Mac that slept through the schedule checks soon after it wakes (the network needs a moment)
        wakeObserver = NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { [weak self] _ in
            guard let self = self, self.interval > 0 else { return }
            if let at = self.checkedAt, Date().timeIntervalSince(at) < self.interval { return }
            DispatchQueue.main.asyncAfter(deadline: .now() + 20) { [weak self] in self?.check(cached: false) }
        }
        return nil
    }

    func stop() {
        firstCheck?.invalidate()
        periodic?.invalidate()
        followUp?.invalidate()
        firstCheck = nil
        periodic = nil
        followUp = nil
        if let o = wakeObserver { NSWorkspace.shared.notificationCenter.removeObserver(o) }
        wakeObserver = nil
        config = nil
    }

    // MARK: checking

    /// Ask pf. `cached` reads pf's last answer without the network (used while an update runs); otherwise the registry is asked.
    /// `--check` is there so an older pf, which does not know `--status`, only reports and never updates anything.
    private func check(cached: Bool) {
        guard let config = config, !checking else { return }
        checking = true
        var argv = config.pf + ["update", "--check", "--status", "--json"]
        if cached { argv.append("--cached") }
        DispatchQueue.global(qos: .utility).async { [weak self] in
            let data = run(argv, path: config.path)
            DispatchQueue.main.async { self?.finish(data) }
        }
    }

    private func finish(_ data: Data?) {
        checking = false
        guard config != nil else { return }
        guard let data = data,
              let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              (obj["schema"] as? Int) == 1 else {
            failure = "pf gave no answer (pf update)"
            log("updates: \(failure!)")
            changed()
            return
        }
        current = obj["current"] as? String
        if let ms = obj["checkedAt"] as? Double { checkedAt = Date(timeIntervalSince1970: ms / 1000) }
        if let why = obj["error"] as? String, !why.isEmpty {
            // an unreachable registry says nothing about updates: keep what was known
            failure = why
            log("updates: could not reach the registry: \(why)")
            changed()
            return
        }
        failure = nil
        let was = available
        latest = obj["latest"] as? String
        available = (obj["available"] as? Bool) ?? false
        if available != was { log("updates: " + (available ? "pf v\(latest ?? "?") is available" : "pf is current")) }
        if !available { followUp?.invalidate(); followUp = nil }
        changed()
    }

    private func changed() {
        NotificationCenter.default.post(name: .moduleAttentionChanged, object: nil)
    }

    // MARK: updating

    /// Open Terminal on the script pf wrote. Terminal runs it as a normal window, so nothing the update does to this
    /// app (it is rebuilt and restarted when pf ships a newer one) can cut it short.
    private func openUpdate() {
        guard let config = config else { return }
        let script = serviceFolder().appendingPathComponent("update.command")
        guard FileManager.default.isExecutableFile(atPath: script.path) else {
            failure = "update.command is missing (pf service install)"
            log("updates: \(failure!)")
            changed()
            return
        }
        guard run(["/usr/bin/open", "-a", "Terminal", script.path], path: config.path) != nil else {
            failure = "could not open Terminal"
            log("updates: \(failure!)")
            changed()
            return
        }
        // once the update has finished, the new pf says it is current: clear the badge without waiting for the next check
        followUp?.invalidate()
        followUps = 0
        followUp = Timer.scheduledTimer(withTimeInterval: followUpEvery, repeats: true) { [weak self] t in
            guard let self = self else { t.invalidate(); return }
            self.followUps += 1
            if self.followUps > self.maxFollowUps || !self.available {
                t.invalidate()
                self.followUp = nil
                return
            }
            self.check(cached: true)
        }
    }
}
