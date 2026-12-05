import XCTest

/// The "You" screen, driven like a rider would: a taken name gets a plain answer, a free one
/// sticks, a color, the photos switch, and removing the picture. Run by Tools/sim_you_test.py,
/// which starts the mock server (with another rider already in the group) and checks what it got.
final class AccountUITests: XCTestCase {
    private var server: String {
        ProcessInfo.processInfo.environment["CORDUROY_SERVER"] ?? "http://127.0.0.1:8796"
    }

    func testEditYourself() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-CorduroyTestServer", server, "-CorduroyTestJoin", "TEST|You Rider|#e53935",
                               "-CorduroyTestSkipSetup", "YES", "-CorduroyTestQuiet", "YES", "-CorduroyTestAvatar", "YES"]
        app.launch()

        XCTAssertTrue(app.buttons["start-stop"].waitForExistence(timeout: 20), "the main screen with Start skiing")
        XCTAssertTrue(app.buttons["maps"].exists, "Open the map")
        let you = app.buttons["you"]
        XCTAssertTrue(you.waitForExistence(timeout: 10))
        // The test picture goes up right after joining; give it a moment.
        sleep(3)
        you.tap()

        let name = app.textFields["name"]
        XCTAssertTrue(name.waitForExistence(timeout: 10))
        let picture = app.buttons["pick-picture"]
        XCTAssertTrue(waitForValue(picture, "Picture", timeout: 15), "the picture sent after joining")
        XCTAssertTrue(app.buttons["copy-code"].exists, "the group code with Copy")

        replace(name, with: "Taken Name")
        app.buttons["save-name"].tap()
        XCTAssertTrue(app.staticTexts["Someone in your group already has that name."].waitForExistence(timeout: 10))

        replace(name, with: "Renamed Rider")
        app.buttons["save-name"].tap()
        XCTAssertTrue(waitUntilGone(app.buttons["save-name"], timeout: 10), "saved: nothing left to save")
        XCTAssertFalse(app.staticTexts["Someone in your group already has that name."].exists)

        let taken = app.buttons["color-#8e24aa"]
        XCTAssertTrue(taken.waitForExistence(timeout: 5))
        XCTAssertFalse(taken.isEnabled, "another rider's color is greyed out")
        app.buttons["color-#43a047"].tap()
        sleep(2)

        let photos = app.switches["media-public"]
        XCTAssertTrue(photos.waitForExistence(timeout: 5))
        XCTAssertEqual(photos.value as? String, "1")
        let knob = photos.switches.firstMatch
        if knob.exists && knob.isHittable { knob.tap() } else { photos.coordinate(withNormalizedOffset: CGVector(dx: 0.93, dy: 0.5)).tap() }
        if !waitForValue(photos, "0", timeout: 3) { print(photos.debugDescription) }
        XCTAssertTrue(waitForValue(photos, "0", timeout: 10), "photos for the group only")

        picture.tap()
        // iOS shows the dialog's button twice in the tree (the sheet and its row): either will do.
        let remove = app.buttons["Remove picture"].firstMatch
        XCTAssertTrue(remove.waitForExistence(timeout: 5), "the picture menu")
        remove.tap()
        XCTAssertTrue(waitForValue(picture, "No picture", timeout: 10), "picture removed")

        app.buttons["done"].tap()
        XCTAssertTrue(app.buttons["start-stop"].waitForExistence(timeout: 10))
        XCTAssertTrue(waitForLabel(app.buttons["you"], "You: Renamed Rider", timeout: 5), "the main screen has the new name")
        app.terminate()
    }

    /// "Open the map" hands the web map to Safari (signed in through the link's #token).
    func testOpenTheMap() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-CorduroyTestQuiet", "YES"]
        app.launch()
        let maps = app.buttons["maps"]
        XCTAssertTrue(maps.waitForExistence(timeout: 20))
        XCTAssertEqual(maps.label, "Open the map")
        maps.tap()
        let safari = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
        XCTAssertTrue(safari.wait(for: .runningForeground, timeout: 20), "Safari opened the map")
    }

    private func waitForLabel(_ e: XCUIElement, _ label: String, timeout: TimeInterval) -> Bool {
        let p = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label == %@", label), object: e)
        return XCTWaiter().wait(for: [p], timeout: timeout) == .completed
    }

    private func replace(_ field: XCUIElement, with text: String) {
        field.tap()
        let current = (field.value as? String) ?? ""
        field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: current.count + 2))
        field.typeText(text)
    }

    private func waitUntilGone(_ e: XCUIElement, timeout: TimeInterval) -> Bool {
        let gone = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: e)
        return XCTWaiter().wait(for: [gone], timeout: timeout) == .completed
    }

    private func waitForValue(_ e: XCUIElement, _ value: String, timeout: TimeInterval) -> Bool {
        let p = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", value), object: e)
        return XCTWaiter().wait(for: [p], timeout: timeout) == .completed
    }
}
