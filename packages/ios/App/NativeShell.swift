import SwiftUI
import UserNotifications

/// Native counterparts of the web client's light and dark tokens, matching the
/// Android shell palette so native chrome blends with the bundled UI.
enum Palette {
  private static func dynamic(_ light: UInt32, _ dark: UInt32) -> Color {
    func color(_ hex: UInt32) -> UIColor {
      UIColor(
        red: CGFloat((hex >> 16) & 0xFF) / 255, green: CGFloat((hex >> 8) & 0xFF) / 255,
        blue: CGFloat(hex & 0xFF) / 255, alpha: 1)
    }
    return Color(uiColor: UIColor { $0.userInterfaceStyle == .dark ? color(dark) : color(light) })
  }
  static let brand = Color(red: 0.016, green: 0.47, blue: 0.34)
  static let primary = dynamic(0x047857, 0x7DD39A)
  static let onPrimary = dynamic(0xFFFFFF, 0x122C20)
  static let primaryContainer = dynamic(0xE6F3EE, 0x264439)
  static let surface = dynamic(0xF8F8F6, 0x2F2F2F)
  static let surfaceLowest = dynamic(0xFFFFFF, 0x292929)
  static let secondaryContainer = dynamic(0xF2F1ED, 0x363636)
  static let onSurface = dynamic(0x2D2A26, 0xE0E0E0)
  static let onSurfaceVariant = dynamic(0x716E68, 0xB3B3B3)
  static let outline = dynamic(0x8D8980, 0x898989)
  static let outlineVariant = dynamic(0xE3E1DA, 0x4A4A4A)
  static let error = dynamic(0xCF222E, 0xFF9C94)
}

struct ShellButtonStyle: ButtonStyle {
  enum Kind { case primary, secondary, destructive }
  var kind: Kind = .primary
  func makeBody(configuration: Configuration) -> some View {
    ShellButtonBody(configuration: configuration, kind: kind)
  }
}

private struct ShellButtonBody: View {
  let configuration: ButtonStyleConfiguration
  let kind: ShellButtonStyle.Kind
  @Environment(\.isEnabled) private var enabled
  var body: some View {
    let shape = RoundedRectangle(cornerRadius: 12)
    configuration.label
      .font(.body.weight(kind == .primary ? .semibold : .medium))
      .foregroundStyle(
        kind == .primary
          ? Palette.onPrimary : kind == .destructive ? Palette.error : Palette.primary
      )
      .padding(.horizontal, 12)
      .frame(maxWidth: .infinity, minHeight: 48)
      .background(kind == .primary ? Palette.primary : Palette.surfaceLowest, in: shape)
      .overlay {
        if kind != .primary {
          shape.stroke(kind == .destructive ? Palette.error : Palette.outlineVariant)
        }
      }
      .contentShape(shape)
      .opacity(enabled ? (configuration.isPressed ? 0.75 : 1) : 0.5)
  }
}

/// A bordered group of rows separated by hairlines, like Android's shell cards.
struct ShellCard<Content: View>: View {
  @ViewBuilder let content: Content
  var body: some View {
    let shape = RoundedRectangle(cornerRadius: 12)
    VStack(spacing: 0) { content }
      .background(Palette.surfaceLowest, in: shape)
      .clipShape(shape)
      .overlay(shape.stroke(Palette.outlineVariant))
  }
}

struct ShellDivider: View {
  var body: some View { Rectangle().fill(Palette.outlineVariant).frame(height: 1) }
}

struct RowMark: View {
  let symbol: String
  var body: some View {
    let shape = RoundedRectangle(cornerRadius: 8)
    Image(systemName: symbol).font(.system(size: 15)).foregroundStyle(Palette.onSurface)
      .frame(width: 34, height: 34)
      .background(Palette.secondaryContainer, in: shape)
      .overlay(shape.stroke(Palette.outlineVariant))
      .accessibilityHidden(true)
  }
}

struct ErrorBanner: View {
  let message: String
  let dismiss: () -> Void
  var body: some View {
    HStack(alignment: .firstTextBaseline, spacing: 8) {
      Text(message).font(.callout).foregroundStyle(Palette.error)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityIdentifier("host-error")
      Button("Dismiss", action: dismiss).font(.callout.weight(.medium)).frame(minHeight: 44)
    }
    .padding(.horizontal, 12)
    .background(Palette.surfaceLowest, in: RoundedRectangle(cornerRadius: 12))
    .overlay(RoundedRectangle(cornerRadius: 12).stroke(Palette.error.opacity(0.6)))
  }
}

extension HostProfile {
  var routeLabel: String { relayTarget == nil ? "Direct" : "Relay" }
}

/// Host summary row shared by Switch host, New tab on another host and Hosts.
struct HostRowContent: View {
  let profile: HostProfile
  let tabCount: Int?
  var attention: String?
  var selected = false
  var action: String?
  var body: some View {
    HStack(spacing: 9) {
      RowMark(symbol: "desktopcomputer")
      VStack(alignment: .leading, spacing: 2) {
        Text(profile.label).font(.subheadline.weight(.semibold)).foregroundStyle(Palette.onSurface)
          .lineLimit(1)
        Text(detail).font(.caption)
          .foregroundStyle(attention == nil ? Palette.onSurfaceVariant : Palette.error)
          .lineLimit(2)
      }
      Spacer(minLength: 8)
      if let action {
        Text(action).font(.caption.weight(.medium)).foregroundStyle(Palette.onSurfaceVariant)
      }
      Image(systemName: selected ? "checkmark" : "chevron.right")
        .font(.system(size: 13, weight: .semibold)).foregroundStyle(Palette.onSurfaceVariant)
        .accessibilityHidden(true)
    }
    .padding(.horizontal, 12).padding(.vertical, 8)
    .frame(minHeight: 60)
    .contentShape(Rectangle())
    .accessibilityElement(children: .combine)
    .accessibilityAddTraits(selected ? .isSelected : [])
  }
  private var detail: String {
    if let attention { return attention }
    guard let tabCount else { return profile.routeLabel }
    let tabs = tabCount == 0 ? "No open tabs" : tabCount == 1 ? "1 tab" : "\(tabCount) tabs"
    return "\(profile.routeLabel) · \(tabs)"
  }
}

extension HostModel {
  func tabCount(_ profile: HostProfile) -> Int {
    catalog.tabs?.filter { $0.profileID == profile.id }.count ?? 0
  }
}

enum ShellDestination: String, Identifiable {
  case tabs, hosts, otherHost
  var id: String { rawValue }
}

/// The Tabs and Switch host sheets. Navigation between Tabs and New tab on
/// another host stays inside one presentation.
struct ShellSheet: View {
  @ObservedObject var hosts: HostModel
  @State var destination: ShellDestination
  let dismiss: () -> Void
  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 0) {
        header
        if let error = hosts.error {
          ErrorBanner(message: error) { hosts.error = nil }.padding(.bottom, 12)
        }
        switch destination {
        case .tabs: tabs
        case .hosts: switchHost
        case .otherHost: otherHost
        }
      }.padding(.horizontal, 16).padding(.top, 8).padding(.bottom, 12)
    }
    .presentationDetents([.medium, .large])
    .presentationDragIndicator(.visible)
    .presentationBackground(Palette.surfaceLowest)
  }
  private var title: String {
    switch destination {
    case .tabs: "Tabs"
    case .hosts: "Switch host"
    case .otherHost: "New tab on another host"
    }
  }
  private var header: some View {
    HStack(spacing: 4) {
      if destination == .otherHost {
        Button {
          destination = .tabs
        } label: {
          Image(systemName: "chevron.left").font(.system(size: 17, weight: .medium))
            .frame(width: 44, height: 44).contentShape(Rectangle())
        }.accessibilityLabel("Back").foregroundStyle(Palette.onSurface)
      }
      Text(title).font(.title3).lineLimit(2).frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityAddTraits(.isHeader)
      Button(action: dismiss) {
        Image(systemName: "xmark").font(.system(size: 16, weight: .medium))
          .frame(width: 44, height: 44).contentShape(Rectangle())
      }.accessibilityLabel("Close").foregroundStyle(Palette.onSurface)
    }.padding(.bottom, 8)
  }
  private var tabs: some View {
    let all = hosts.catalog.tabs ?? []
    return VStack(spacing: 8) {
      if all.isEmpty {
        Text("No open tabs").foregroundStyle(Palette.onSurfaceVariant)
          .frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 10)
      } else {
        ShellCard {
          ForEach(Array(all.enumerated()), id: \.element.id) { index, tab in
            if index > 0 { ShellDivider() }
            tabRow(tab)
          }
        }
      }
      if let active = hosts.activeProfile {
        Button {
          if hosts.canOpenTab() { dismiss(); hosts.newTab(active) }
        } label: {
          Label("New tab on \(active.label)", systemImage: "plus").lineLimit(1)
        }.buttonStyle(ShellButtonStyle()).accessibilityIdentifier("tab-new").padding(.top, 4)
      }
      Button {
        destination = .otherHost
      } label: {
        HStack(spacing: 6) {
          Text("New tab on another host")
          Image(systemName: "chevron.right").font(.caption.weight(.semibold))
        }
      }.buttonStyle(ShellButtonStyle(kind: .secondary)).accessibilityIdentifier("tab-new-other")
    }.disabled(hosts.busy)
  }
  private func tabRow(_ tab: HostTab) -> some View {
    let current = tab.id == hosts.activeTab?.id
    let host =
      hosts.catalog.profiles.first { $0.id == tab.profileID }?.label ?? "Unavailable host"
    let path = HostTab.savedPath(tab.path)
    let title = hosts.tabTitle(tab)
    return HStack(spacing: 0) {
      Button {
        dismiss(); hosts.selectTab(tab)
      } label: {
        HStack(spacing: 10) {
          RowMark(symbol: path == "/projects" ? "folder" : "square.on.square")
          VStack(alignment: .leading, spacing: 2) {
            Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(Palette.onSurface)
              .lineLimit(1)
            Text(current ? "\(host) · Current" : host).font(.caption)
              .foregroundStyle(Palette.onSurfaceVariant).lineLimit(1)
          }
          Spacer(minLength: 0)
        }
        .padding(.leading, 12).padding(.vertical, 7)
        .frame(minHeight: 60).contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Switch to tab: \(title), \(host), \(path)")
      .accessibilityAddTraits(current ? .isSelected : [])
      Button {
        hosts.closeTab(tab)
        if hosts.catalog.tabs?.isEmpty == true { dismiss() }
      } label: {
        Image(systemName: "xmark").font(.system(size: 15, weight: .medium))
          .foregroundStyle(Palette.onSurfaceVariant)
          .frame(width: 44, height: 44).contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Close \(title) on \(host)")
      .padding(.trailing, 4)
    }.background(current ? Palette.primaryContainer : Palette.surfaceLowest)
  }
  private var switchHost: some View {
    let profiles = hosts.catalog.profiles.filter { $0.forgetting != true }
    let active = hosts.webView == nil ? nil : hosts.activeProfile?.id
    return VStack(spacing: 8) {
      if profiles.isEmpty {
        Text("Add a host to get started.").foregroundStyle(Palette.onSurfaceVariant)
          .frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 10)
      } else {
        ShellCard {
          ForEach(Array(profiles.enumerated()), id: \.element.id) { index, profile in
            if index > 0 { ShellDivider() }
            let current = profile.id == active
            let count = hosts.tabCount(profile)
            let attention = hosts.attention(profile)
            Button {
              if current {
                dismiss()
              } else if hosts.canOpenTab(profile) {
                dismiss(); hosts.open(profile)
              }
            } label: {
              HostRowContent(
                profile: profile, tabCount: count, attention: attention, selected: current,
                action: attention != nil
                  ? nil : current ? "Current" : count > 0 ? "Resume tab" : "Open Projects")
            }.buttonStyle(.plain)
          }
        }
      }
      Button("Manage hosts") {
        dismiss(); hosts.manageHosts()
      }.buttonStyle(ShellButtonStyle(kind: .secondary))
    }.disabled(hosts.busy)
  }
  private var otherHost: some View {
    let active = hosts.activeProfile?.id
    let profiles = hosts.catalog.profiles.filter { $0.forgetting != true && $0.id != active }
    return VStack(spacing: 8) {
      if profiles.isEmpty {
        Text("Add a host to open a tab somewhere else.").foregroundStyle(Palette.onSurfaceVariant)
          .frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 10)
      } else {
        ShellCard {
          ForEach(Array(profiles.enumerated()), id: \.element.id) { index, profile in
            if index > 0 { ShellDivider() }
            Button {
              if hosts.canOpenTab() { dismiss(); hosts.newTab(profile) }
            } label: {
              HostRowContent(profile: profile, tabCount: nil, attention: hosts.attention(profile))
            }.buttonStyle(.plain)
          }
        }
      }
      Button {
        dismiss(); hosts.manageHosts(); hosts.adding = true
      } label: {
        HStack(spacing: 6) {
          Text("Add host")
          Image(systemName: "plus").font(.caption.weight(.semibold))
        }
      }.buttonStyle(ShellButtonStyle(kind: .secondary))
    }.disabled(hosts.busy)
  }
}

/// Native host management list. Selecting a row opens its details.
struct HostList: View {
  @ObservedObject var hosts: HostModel
  @State private var removal: HostProfile?
  var body: some View {
    ScrollView {
      VStack(spacing: 12) {
        if let error = hosts.error {
          ErrorBanner(message: error) { hosts.error = nil }
        }
        if hosts.busy {
          ProgressView("Connecting…").frame(maxWidth: .infinity, minHeight: 44)
        }
        ShellCard {
          ForEach(Array(hosts.catalog.profiles.enumerated()), id: \.element.id) { index, profile in
            if index > 0 { ShellDivider() }
            NavigationLink(value: profile.id) {
              HostRowContent(
                profile: profile, tabCount: hosts.tabCount(profile),
                attention: hosts.attention(profile))
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("host-row-" + profile.id)
            .contextMenu {
              Button(removalLabel(profile), systemImage: "trash", role: .destructive) {
                confirmRemoval(profile, hosts: hosts, pending: $removal)
              }
            }
            .accessibilityAction(named: removalLabel(profile)) {
              confirmRemoval(profile, hosts: hosts, pending: $removal)
            }
          }
        }
        Button {
          hosts.adding = true
        } label: {
          Label("Add host", systemImage: "plus")
        }.buttonStyle(ShellButtonStyle()).accessibilityIdentifier("host-add")
      }
      .disabled(hosts.busy || !hosts.catalogAvailable)
      .padding(16)
    }
    .background(Palette.surface)
    .navigationTitle("Hosts")
    .removalConfirmation($removal, hosts: hosts)
  }
}

/// Saved address and state for one host, with its open, notification and
/// removal actions.
struct HostDetails: View {
  @ObservedObject var hosts: HostModel
  let profile: HostProfile
  @State private var removal: HostProfile?
  @State private var permission: UNAuthorizationStatus?
  var body: some View {
    let pushEnabled = hosts.pushEnabled(profile)
    let attention = hosts.attention(profile)
    let revoked = hosts.isRevoked(profile)
    let signIn = !revoked && attention == "Sign-in required"
    let blocked = permission == .denied
    ScrollView {
      VStack(alignment: .leading, spacing: 12) {
        if let error = hosts.error {
          ErrorBanner(message: error) { hosts.error = nil }
        }
        ShellCard {
          row("Connection", profile.routeLabel)
          ShellDivider()
          row("Address", profile.endpoint)
          ShellDivider()
          row("Open tabs", String(hosts.tabCount(profile)))
          ShellDivider()
          row(
            "Status", attention ?? (hosts.busy ? "Connecting" : "Idle"),
            color: attention == nil ? Palette.onSurfaceVariant : Palette.error)
        }
        if signIn {
          Button("Sign in again") {
            hosts.error = nil; hosts.reauthenticate = profile
          }.buttonStyle(ShellButtonStyle()).accessibilityIdentifier("host-reauthenticate")
        } else if profile.forgetting != true && !revoked {
          Button("Open full app") {
            if hosts.canOpenTab(profile) { hosts.open(profile) }
          }.buttonStyle(ShellButtonStyle()).accessibilityIdentifier("host-open")
        }
        if hosts.notifications.configured && profile.forgetting != true && !revoked {
          Text("Notifications").font(.subheadline.weight(.semibold)).padding(.top, 4)
            .accessibilityAddTraits(.isHeader)
          Text(
            blocked
              ? "iOS is blocking notifications from Yep Anywhere. Allow them in Settings to turn them on for this server."
              : pushEnabled
                ? "Notifications are on for this server." : "Notifications are off for this server."
          ).font(.caption).foregroundStyle(Palette.onSurfaceVariant)
            .fixedSize(horizontal: false, vertical: true)
          ViewThatFits(in: .horizontal) {
            HStack(spacing: 16) { pushActions(enabled: pushEnabled, blocked: blocked) }
            VStack(alignment: .leading, spacing: 0) {
              pushActions(enabled: pushEnabled, blocked: blocked)
            }
          }.font(.subheadline.weight(.medium))
        }
        Button(removalLabel(profile), role: .destructive) {
          confirmRemoval(profile, hosts: hosts, pending: $removal)
        }.buttonStyle(ShellButtonStyle(kind: .destructive)).accessibilityIdentifier("host-remove")
          // Anchored here so the iOS 26 popover presentation points at Remove.
          .removalConfirmation($removal, hosts: hosts)
      }
      .disabled(hosts.busy || !hosts.catalogAvailable)
      .padding(16)
    }
    .background(Palette.surface)
    .navigationTitle(profile.label)
    .task(id: hosts.busy) {
      permission = await UNUserNotificationCenter.current().notificationSettings()
        .authorizationStatus
    }
    .onReceive(
      NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)
    ) { _ in
      Task {
        permission = await UNUserNotificationCenter.current().notificationSettings()
          .authorizationStatus
      }
    }
  }
  /// Enrollment and the OS permission are separate; a blocked device can only
  /// be fixed in Settings, so offer that instead of an Enable that cannot work.
  @ViewBuilder private func pushActions(enabled: Bool, blocked: Bool) -> some View {
    if blocked && !enabled {
      Button("Open notification settings") {
        if let url = URL(string: UIApplication.openNotificationSettingsURLString) {
          UIApplication.shared.open(url)
        }
      }.frame(minHeight: 44)
    } else {
      Button(enabled ? "Disable notifications" : "Enable notifications") {
        hosts.push(profile, action: enabled ? .disable : .enable)
      }.frame(minHeight: 44).accessibilityIdentifier("host-push-" + profile.id)
      if enabled && !blocked {
        Button("Send test") { hosts.push(profile, action: .test) }.frame(minHeight: 44)
      }
      if enabled && blocked {
        Button("Open notification settings") {
          if let url = URL(string: UIApplication.openNotificationSettingsURLString) {
            UIApplication.shared.open(url)
          }
        }.frame(minHeight: 44)
      }
    }
  }
  private func row(_ label: String, _ value: String, color: Color = Palette.onSurfaceVariant)
    -> some View
  {
    HStack(alignment: .firstTextBaseline, spacing: 12) {
      Text(label).font(.subheadline.weight(.medium))
      Text(value).font(.subheadline).foregroundStyle(color).multilineTextAlignment(.trailing)
        .frame(maxWidth: .infinity, alignment: .trailing).textSelection(.enabled)
    }
    .padding(.horizontal, 12).padding(.vertical, 8).frame(minHeight: 46)
    .accessibilityElement(children: .combine)
  }
}

private func removalLabel(_ profile: HostProfile) -> String {
  profile.forgetting == true ? "Retry removal" : "Remove host"
}

/// Removal starts server revocation, so it is confirmed first; retrying an
/// already revoked, partially removed host only finishes local cleanup.
@MainActor private func confirmRemoval(
  _ profile: HostProfile, hosts: HostModel, pending: Binding<HostProfile?>
) {
  if profile.forgetting == true { hosts.forget(profile) } else { pending.wrappedValue = profile }
}

extension View {
  fileprivate func removalConfirmation(_ pending: Binding<HostProfile?>, hosts: HostModel)
    -> some View
  {
    confirmationDialog(
      "Remove this host?",
      isPresented: Binding(
        get: { pending.wrappedValue != nil }, set: { if !$0 { pending.wrappedValue = nil } }),
      titleVisibility: .visible, presenting: pending.wrappedValue
    ) { profile in
      Button("Remove host", role: .destructive) { hosts.forget(profile) }
      Button("Cancel", role: .cancel) {}
    } message: { _ in
      Text(
        "Yep Anywhere will first unregister this device from the server, revoking its saved sessions and push access, and then erase the local profile and protected keys."
      )
    }
  }
}
