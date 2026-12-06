import Foundation

struct HostTab: Identifiable, Codable {
  var id = UUID().uuidString
  let profileID: String
  var path: String
  var selected = Date()
  /// The document title last published on `path`, saved when the tab stops
  /// being displayed so the Tabs sheet can name inactive tabs. Cleared when the
  /// route changes; bounded by displayTitle to keep the catalog item small.
  var title: String?

  static let limit = 32
  static let limitMessage = "Close a tab before opening another (maximum \(limit))."

  /// Generic shell titles name no particular page.
  static let genericTitles: Set<String> = ["", "Projects", "Yep Anywhere", "Yep Anywhere - Remote"]

  /// Drops the web client's trailing machine-readable composer beacon (see
  /// client lib/composerBeacon.ts and Android NativeTabs.displayTitle).
  static func displayTitle(_ raw: String) -> String {
    var title = raw
    if let beacon = title.range(
      of:
        #" (?:[↥◷✓!] )?\[YA1 f=\d+ r=\d+ a=\d+ s=(?:idle|sending|queued|delivered|error)\](?: w=[01])?$"#,
      options: .regularExpression)
    {
      title.removeSubrange(beacon)
    }
    return String(title.trimmingCharacters(in: .whitespacesAndNewlines).prefix(160))
  }

  static func savedPath(_ value: String) -> String {
    let path = String(value.prefix { $0 != "?" && $0 != "#" })
    guard path.hasPrefix("/"), !path.hasPrefix("//"), !path.contains("\\"),
      !path.hasPrefix("/login"), !path.hasPrefix("/open"), path.utf8.count <= 4096,
      !path.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains)
    else { return "/projects" }
    return path
  }
}

extension HostCatalog {
  func lastTab(_ profile: String) -> HostTab? {
    tabs?.filter { $0.profileID == profile }.max { $0.selected < $1.selected }
  }
}
