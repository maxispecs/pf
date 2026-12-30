// pulpfixer: the background service of pf. `pf service install` compiles every Swift file in this folder.
// The core is service.swift, the modules are the other files (switcher.swift: the window switcher).

import AppKit

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = ServiceApp()
app.delegate = delegate
app.run()
