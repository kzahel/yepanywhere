import AppIntents
import SwiftUI
import WebKit

@main
struct YepAnywhereApp: App {
  @UIApplicationDelegateAdaptor(PushAppDelegate.self) private var appDelegate
  @StateObject private var hosts: HostModel
  @Environment(\.scenePhase) private var phase
  init() {
    #if DEBUG
      // Store screenshots share the acceptance catalog without its metric overlays.
      let arguments = ProcessInfo.processInfo.arguments
      let qa =
        arguments.contains("-qa-input-metrics") || arguments.contains("-qa-store-screenshots")
      let store = HostStore(
        service: qa ? "com.yepanywhere.ios.acceptance" : "com.yepanywhere.ios.hosts.v1")
      if qa && arguments.contains("-qa-reset-hosts") {
        try? store.delete("hosts-state.v1")
      }
      _hosts = StateObject(wrappedValue: HostModel(store: store))
    #else
      _hosts = StateObject(wrappedValue: HostModel())
    #endif
  }
  var body: some Scene {
    WindowGroup {
      HostScreen(hosts: hosts).task { hosts.start() }.onReceive(
        NotificationCenter.default.publisher(
          for: UIApplication.protectedDataDidBecomeAvailableNotification)
      ) { _ in hosts.foreground() }.onChange(of: phase) { _, phase in
        if phase == .background {
          hosts.background()
        } else if phase == .active {
          hosts.foreground()
        }
      }
    }
  }
}
private struct WebScreen: UIViewRepresentable {
  let view: WKWebView
  func makeUIView(context: Context) -> WKWebView { view }
  func updateUIView(_ uiView: WKWebView, context: Context) {}
}
private struct HostScreen: View {
  @ObservedObject var hosts: HostModel
  @State private var sheet: ShellDestination?
  @State private var managementPath: [String] = []
  var body: some View {
    Group {
      if let web = hosts.webView {
        VStack(spacing: 0) {
          toolbar
          if let error = hosts.error {
            ErrorBanner(message: error) { hosts.error = nil }.padding(.horizontal, 12)
              .padding(.bottom, 8)
          }
          ShellDivider()
          WebScreen(view: web).id(ObjectIdentifier(web)).ignoresSafeArea(.container, edges: .bottom)
        }.background(Palette.surface)
      } else {
        management
      }
    }
    .tint(Palette.primary)
    .sheet(item: $sheet) { destination in
      ShellSheet(hosts: hosts, destination: destination) { sheet = nil }
    }
    .onChange(of: hosts.catalog.profiles.map(\.id)) { _, ids in
      managementPath.removeAll { !ids.contains($0) }
    }
    // Details belong to one management visit: leaving for a tab or the sign-in
    // form starts the next visit at Hosts unless a host is explicitly requested.
    .onChange(of: hosts.webView != nil || showsLogin) { _, left in
      if left { managementPath = [] }
    }
    .onChange(of: hosts.detailsRequest) { _, id in
      guard let id, !showsLogin, hosts.webView == nil else { return }
      managementPath = [id]; hosts.detailsRequest = nil
    }
  }
  private var showsLogin: Bool {
    hosts.reauthenticate != nil || hosts.adding || hosts.catalog.profiles.isEmpty
  }
  private var toolbar: some View {
    let label = hosts.activeProfile?.label ?? "Switch host"
    let count = hosts.catalog.tabs?.count ?? 0
    return HStack(spacing: 8) {
      Button {
        sheet = .hosts
      } label: {
        HStack(spacing: 6) {
          Image(systemName: "desktopcomputer").font(.system(size: 15))
          Text(label).font(.subheadline.weight(.medium)).lineLimit(1)
          Image(systemName: "chevron.down").font(.system(size: 11, weight: .semibold))
        }
        .foregroundStyle(Palette.primary)
        .padding(.horizontal, 8).frame(minHeight: 44).contentShape(Rectangle())
      }
      .accessibilityIdentifier("host-switcher")
      .accessibilityLabel(label)
      .accessibilityHint("Switch host")
      Spacer(minLength: 8)
      Button {
        sheet = .tabs
      } label: {
        HStack(spacing: 6) {
          Image(systemName: "square.on.square").font(.system(size: 14))
          Text(String(count)).font(.subheadline.weight(.medium)).monospacedDigit()
        }
        .foregroundStyle(Palette.primary)
        .padding(.horizontal, 12).frame(minHeight: 36)
        .overlay(RoundedRectangle(cornerRadius: 10).stroke(Palette.outlineVariant))
        .frame(minHeight: 44).contentShape(Rectangle())
      }
      .accessibilityIdentifier("host-tabs")
      .accessibilityLabel(count == 1 ? "1 tab" : "\(count) tabs")
    }.padding(.horizontal, 8).frame(minHeight: 48)
  }
  // Split into typed parts: as one modifier chain, Xcode 26.3's type checker
  // gave up on this view within its time limit.
  private var management: some View {
    NavigationStack(path: $managementPath) {
      managementRoot
        .navigationDestination(for: String.self, destination: hostDetails)
        .navigationBarTitleDisplayMode(.inline)
        .toolbarBackground(Palette.surface, for: .navigationBar)
        .toolbarBackground(.visible, for: .navigationBar)
        .modifier(ForgetAnywayDialog(hosts: hosts))
        .toolbar { managementToolbar }
    }
  }
  @ViewBuilder private var managementRoot: some View {
    if showsLogin {
      ScrollView {
        LoginForm(hosts: hosts, profile: hosts.reauthenticate).id(
          hosts.reauthenticate?.id ?? "new"
        )
        .frame(maxWidth: 520).padding(22).frame(maxWidth: .infinity)
      }
      .background(Palette.surface)
      .navigationTitle(loginTitle)
    } else {
      HostList(hosts: hosts)
    }
  }
  private var loginTitle: String {
    if hosts.reauthenticate != nil { return "Sign in again" }
    return hosts.adding && !hosts.catalog.profiles.isEmpty ? "Add host" : "Connect to your host"
  }
  @ViewBuilder private func hostDetails(_ id: String) -> some View {
    if let profile = hosts.catalog.profiles.first(where: { $0.id == id }) {
      HostDetails(hosts: hosts, profile: profile)
    }
  }
  @ToolbarContentBuilder private var managementToolbar: some ToolbarContent {
    if cancellable {
      ToolbarItem(placement: .topBarTrailing) { Button("Cancel", action: cancel) }
    } else if let profile = backProfile {
      ToolbarItem(placement: .topBarLeading) { backButton(profile) }
    }
  }
  private var cancellable: Bool { hosts.busy || hosts.adding || hosts.reauthenticate != nil }
  private func cancel() {
    if hosts.busy { hosts.manageHosts(); return }
    hosts.adding = false
    hosts.reauthenticate = nil
    hosts.error = nil
  }
  // Hosts returns to the selected host's last tab, as Android's Back does.
  private var backProfile: HostProfile? {
    guard managementPath.isEmpty, hosts.catalogAvailable, let profile = hosts.activeProfile,
      profile.forgetting != true
    else { return nil }
    return profile
  }
  private func backButton(_ profile: HostProfile) -> some View {
    Button {
      hosts.open(profile)
    } label: {
      Image(systemName: "chevron.left").font(.system(size: 17, weight: .medium))
    }
    .accessibilityLabel("Back to " + profile.label).accessibilityIdentifier("hosts-back")
  }
}
private struct ForgetAnywayDialog: ViewModifier {
  @ObservedObject var hosts: HostModel
  func body(content: Content) -> some View {
    content.confirmationDialog(
      "Server revocation could not be confirmed",
      isPresented: Binding(
        get: { hosts.forgetAnyway != nil }, set: { if !$0 { hosts.forgetAnyway = nil } }
      )
    ) {
      if let profile = hosts.forgetAnyway {
        Button("Forget anyway", role: .destructive) { hosts.forget(profile, anyway: true) }
      }
      Button("Cancel", role: .cancel) { hosts.forgetAnyway = nil }
    } message: {
      Text(
        "This removes local keys and drafts. The server may still list this installation; revoke it from Security settings on another device."
      )
    }
  }
}
private struct LoginForm: View {
  @ObservedObject var hosts: HostModel
  let profile: HostProfile?
  @State private var endpoint = "wss://relay.yepanywhere.com/ws"
  @State private var relay = true
  @State private var advanced = false
  @State private var username = ""
  @State private var password = ""
  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      HStack(spacing: 8) {
        ZStack {
          RoundedRectangle(cornerRadius: 8).fill(Palette.brand)
          Path { path in
            path.move(to: CGPoint(x: 11, y: 14)); path.addLine(to: CGPoint(x: 16, y: 20))
            path.addLine(to: CGPoint(x: 25, y: 11))
            path.move(to: CGPoint(x: 16, y: 20)); path.addLine(to: CGPoint(x: 16, y: 27))
          }.stroke(.white, style: StrokeStyle(lineWidth: 3.2, lineCap: .round, lineJoin: .round))
        }.frame(width: 36, height: 36).accessibilityHidden(true)
        Text("yepanywhere").font(.system(.title2, design: .serif).weight(.semibold))
      }
      Text(
        profile == nil
          ? "Use the credentials from Settings → Remote Access on your host."
          : "Sign in again to connect to your saved host."
      )
      .foregroundStyle(Palette.onSurfaceVariant)
      if let error = hosts.error {
        Text(error).foregroundStyle(Palette.error).accessibilityIdentifier("host-error")
      }
      if let profile {
        Text(profile.label)
        Text(profile.username).foregroundStyle(Palette.onSurfaceVariant)
      } else {
        TextField(relay ? "Server name" : "Username", text: $username).textContentType(.username)
          .textInputAutocapitalization(.never).autocorrectionDisabled()
          .accessibilityIdentifier("host-username").modifier(ConnectionField())
      }
      SecureField("Password", text: $password).textContentType(.password)
        .accessibilityIdentifier("host-password").modifier(ConnectionField())
      if profile == nil {
        Button {
          advanced.toggle()
        } label: {
          HStack {
            Text("Connection options")
            Image(systemName: advanced ? "chevron.up" : "chevron.down").font(.caption)
          }.frame(maxWidth: .infinity, minHeight: 44)
        }.accessibilityIdentifier("host-advanced")
        if advanced {
          Picker("Connection", selection: $relay) {
            Text("Relay").tag(true)
            Text("Direct").tag(false)
          }.pickerStyle(.segmented).onChange(of: relay) { _, relay in
            endpoint = relay ? "wss://relay.yepanywhere.com/ws" : ""
          }
          TextField(relay ? "Relay WebSocket URL" : "Server URL", text: $endpoint)
            .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
            .accessibilityIdentifier("host-url").modifier(ConnectionField())
        }
      }
      Button(action: connect) {
        if hosts.busy {
          ProgressView().frame(maxWidth: .infinity)
        } else {
          Text("Connect host").fontWeight(.semibold).frame(maxWidth: .infinity)
        }
      }.buttonStyle(ShellButtonStyle()).accessibilityIdentifier("host-sign-in")
      Link("Privacy policy", destination: URL(string: "https://yepanywhere.com/privacy")!)
        .frame(minHeight: 44)
    }.disabled(hosts.busy || !hosts.catalogAvailable)
  }
  private func connect() {
    let entered = username.trimmingCharacters(in: .whitespacesAndNewlines)
    guard profile != nil || !entered.isEmpty, !password.isEmpty else {
      hosts.error = "Enter your server credentials."; return
    }
    guard let url = normalizedEndpoint() else { hosts.error = "Enter a valid server URL."; return }
    let secret = password; password = ""
    let user = profile?.username ?? (relay ? entered.lowercased() : entered)
    hosts.login(
      label: profile?.label ?? user, endpoint: url, target: relay ? user : nil,
      username: user, password: secret)
  }
  private func normalizedEndpoint() -> String? {
    if let profile { return profile.endpoint }
    guard var url = URLComponents(string: endpoint.trimmingCharacters(in: .whitespacesAndNewlines)),
      let scheme = url.scheme,
      ["http", "https", "ws", "wss"].contains(scheme), url.host != nil, url.user == nil,
      url.password == nil, url.fragment == nil
    else { return nil }
    if scheme == "http" || scheme == "https" {
      url.scheme = scheme == "https" ? "wss" : "ws"
      if url.path.isEmpty || url.path == "/" { url.path = relay ? "/ws" : "/api/ws" }
    }
    return url.string
  }
}

private struct ConnectionField: ViewModifier {
  func body(content: Content) -> some View {
    content.padding(.horizontal, 14).frame(minHeight: 52)
      .background(Palette.surfaceLowest, in: RoundedRectangle(cornerRadius: 8))
      .overlay(RoundedRectangle(cornerRadius: 8).stroke(Palette.outline))
  }
}
