import XCTest

final class DemoUITests: XCTestCase {
    // Run against a clean, unpaired simulator.
    func testDemoIsDisposable() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        let start = app.buttons["Try Demo"]
        let permission = app.webViews.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Bash")).firstMatch
        XCTAssertTrue(start.waitForExistence(timeout: 45))
        start.tap()
        XCTAssertTrue(permission.waitForExistence(timeout: 60))
        permission.tap()
        let approve = app.webViews.buttons["Approve once"]
        XCTAssertTrue(approve.waitForExistence(timeout: 10))
        approve.tap()
        XCTAssertTrue(app.webViews.staticTexts["Approval sent."].waitForExistence(timeout: 10))
        XCTAssertFalse(permission.exists)
        app.buttons["Exit Demo"].tap()
        XCTAssertTrue(start.waitForExistence(timeout: 10))
        start.tap()
        XCTAssertTrue(permission.waitForExistence(timeout: 30))
        app.buttons["Exit Demo"].tap()
        XCTAssertTrue(app.buttons["Scan QR code"].waitForExistence(timeout: 10))
    }
}
