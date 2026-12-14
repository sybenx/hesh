import XCTest
#if canImport(CorduroyCore)
@testable import CorduroyCore
#else
@testable import Corduroy
#endif

final class PhoneHealthTests: XCTestCase {
    func testOneLocationProblemAtATimeThenTheRest() {
        XCTAssertEqual(PhoneHealth.problems(.init()), [])
        XCTAssertEqual(PhoneHealth.problems(.init(always: false)), ["only_while_open"])
        XCTAssertEqual(PhoneHealth.problems(.init(precise: false, always: false)), ["approximate_location"])
        XCTAssertEqual(PhoneHealth.problems(.init(allowed: false, always: false)), ["no_permission"])
        XCTAssertEqual(PhoneHealth.problems(.init(locationOn: false, always: false, keepRunning: false, notifications: false, autoTrack: false)),
                       ["location_off", "background_limited", "notifications_off", "auto_off"])
    }

    func testSentOnAChangeOrEveryHalfHour() {
        let a = PhoneHealth.Report(t: 1_000, appVersion: "0.1.0", problems: [], worksUntil: 9)
        XCTAssertTrue(PhoneHealth.due(sent: nil, next: a))
        var b = a
        b.t = 60_000
        XCTAssertFalse(PhoneHealth.due(sent: a, next: b))
        b.worksUntil = 10
        XCTAssertTrue(PhoneHealth.due(sent: a, next: b))
        var c = a
        c.t = a.t + PhoneHealth.everyMs
        XCTAssertTrue(PhoneHealth.due(sent: a, next: c))
    }

    func testTheContractsNames() throws {
        let data = try JSONEncoder().encode(PhoneHealth.Report(t: 5, appVersion: "0.1.0", problems: ["auto_off"], worksUntil: nil))
        let o = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual(Set(o.keys), ["t", "app_version", "problems"])
    }

    func testLogKeepsItsNewestWholeLines() {
        XCTAssertEqual(String(decoding: PhoneHealth.logBody(header: "H\n", log: "a\nb\n", maxBytes: 100), as: UTF8.self), "H\na\nb\n")
        XCTAssertEqual(String(decoding: PhoneHealth.logBody(header: "H\n", log: "aaaa\nbbbb\ncc\n", maxBytes: 11), as: UTF8.self), "H\nbbbb\ncc\n")
    }
}
