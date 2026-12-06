# iOS Hosts screen destroys the selected document

Opening native host management on iOS (Switch host → Manage hosts, the web
client's Switch Host action, or Cancel while connecting) calls
`HostModel.manageHosts()` → `switchHost()`, which dispatches `pagehide`,
closes the bridge and drops the `WKWebView`
(`packages/ios/App/HostModel.swift`). The Hosts screen's Back button then
reopens the host and reconstructs the saved route, so document-local state
(open panels, scroll position, unsent in-memory UI state other than the
pagehide-flushed draft) is lost.

The [host-management contract](../topics/mobile-server-pairing.md#native-login-and-host-management-contract)
says the full Hosts, details and Add host screens release only the foreground
transport demand and that returning to the tab reacquires it without replacing
the document; Android does this. iOS behaved this way before the November
design-parity restyle too; it was not fixed there because it is a lifecycle
change (retaining the document while its lease is released and reacquired,
plus the bridge's stale-document checks), not a presentation change.

Cheap direction: keep `webView`/`bridge` alive while `managing` is true,
release only the `RustSource` lease, and reacquire on Back; cover it with the
existing route/draft preservation UI test.

Found 2026-12-06 while restyling the iOS shell to match the Android design
(Codex review finding).
