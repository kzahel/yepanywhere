import AppIntents
import XCTest

/// Captures App Store screenshots against the fictional marketing workspace
/// served by `run.mjs screenshots`. Ordinary test runs skip it: their
/// fixture has no `store` login.
final class StoreScreenshotTests: XCTestCase {
  override func setUp() { continueAfterFailure = false }

  private func capture(_ name: String) {
    // The whole screen, status bar included, at the device's native size.
    let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
    attachment.name = "store-" + name; attachment.lifetime = .keepAlways; add(attachment)
  }

  private func settle(_ seconds: TimeInterval = 1.5) {
    _ = XCTWaiter.wait(for: [XCTestExpectation(description: "settle")], timeout: seconds)
  }

  private func link(_ app: XCUIApplication, _ text: String) -> XCUIElement {
    app.links.matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch
  }

  private func text(_ app: XCUIApplication, _ text: String) -> XCUIElement {
    app.webViews.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch
  }

  private func open(_ app: XCUIApplication, project: String, session: String, showing: String) {
    let projects = link(app, "Projects")
    if !link(app, project).exists, projects.exists { projects.tap() }
    let projectLink = link(app, project)
    XCTAssertTrue(projectLink.waitForExistence(timeout: 15), app.debugDescription)
    projectLink.tap()
    let sessionLink = link(app, session)
    XCTAssertTrue(sessionLink.waitForExistence(timeout: 15), app.debugDescription)
    sessionLink.tap()
    XCTAssertTrue(text(app, showing).waitForExistence(timeout: 15), app.debugDescription)
    settle()
  }

  @MainActor
  func testStoreScreenshots() throws {
    let fixture = try XCTUnwrap(
      Bundle(for: Self.self).url(forResource: "fixture", withExtension: "json"))
    let data = try JSONSerialization.jsonObject(with: Data(contentsOf: fixture)) as! [String: Any]
    guard let store = data["store"] as? [String: String] else {
      throw XCTSkip("Store screenshots run only from run.mjs screenshots")
    }
    let app = XCUIApplication()
    app.launchArguments = ["-qa-store-screenshots", "-qa-reset-hosts"]
    app.launch()
    // Names order the listing; run.mjs copies each capture to <name>.png.
    let advanced = app.buttons["host-advanced"]
    XCTAssertTrue(advanced.waitForExistence(timeout: 15))
    settle()
    capture("06-connect")
    advanced.tap(); app.buttons["Direct"].tap()
    let endpoint = app.textFields["host-url"]; endpoint.tap()
    endpoint.typeText(store["endpoint"]!)
    let username = app.textFields["host-username"]; username.tap()
    username.typeText(store["username"]!)
    let password = app.secureTextFields["host-password"]; password.tap()
    password.typeText(store["password"]!)
    app.buttons["host-sign-in"].tap()
    XCTAssertTrue(app.webViews.firstMatch.waitForExistence(timeout: 20), app.debugDescription)
    for label in ["Skip all", "Remind me later", "Not now"] {
      let button = app.buttons[label]
      if button.waitForExistence(timeout: 2) { button.tap() }
    }
    XCTAssertTrue(link(app, "acme-api").waitForExistence(timeout: 15), app.debugDescription)

    open(app, project: "acme-api", session: "Add rate limiting", showing: "Rate limiting is live")
    capture("01-conversation")
    let tabs = app.buttons["host-tabs"]
    tabs.tap(); app.buttons["tab-new"].tap()
    open(app, project: "northstar-web", session: "Migrate settings", showing: "now uses")
    capture("02-code")
    tabs.tap(); app.buttons["tab-new"].tap()
    open(app, project: "mobile-kit", session: "offline cache", showing: "configured per screen")
    tabs.tap()
    XCTAssertTrue(app.buttons["tab-new"].waitForExistence(timeout: 5))
    settle()
    capture("03-tabs")
    app.buttons["Close"].firstMatch.tap(); settle()

    let sidebar = app.buttons["Open sidebar"].firstMatch
    XCTAssertTrue(sidebar.waitForExistence(timeout: 5), app.debugDescription)
    sidebar.tap()
    let inbox = link(app, "Inbox")
    XCTAssertTrue(inbox.waitForExistence(timeout: 5), app.debugDescription)
    settle()
    capture("04-sidebar")
    inbox.tap()
    XCTAssertTrue(text(app, "Recent Activity").waitForExistence(timeout: 10), app.debugDescription)
    settle(3)
    capture("05-inbox")
  }
}
