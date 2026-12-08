import XCTest
#if SWIFT_PACKAGE
@testable import CorduroyCore
#else
@testable import Corduroy
#endif

/// Movement from rough fixes and the barometer (0.9.19); the same cases as Android's moveRulesDrift.
final class MoveRulesTests: XCTestCase {
    private func f(_ t: Int64, _ dLatM: Double) -> Fix {
        Fix(t: t, lat: 45.0 + dLatM / 111_000, lon: -115.0, acc: 80)
    }

    func testDrift() {
        let far = (0..<8).map { f(Int64($0) * 8_000, $0 < 4 ? 0 : 200) }
        XCTAssertNotNil(MoveRules.drift(far, windowMs: 60_000, sigmas: 2, floorM: 30, maxAccM: 100))
        let near = (0..<8).map { f(Int64($0) * 8_000, $0 < 4 ? 0 : 40) }
        XCTAssertNil(MoveRules.drift(near, windowMs: 60_000, sigmas: 2, floorM: 30, maxAccM: 100), "noise")
        XCTAssertNil(MoveRules.drift(Array(far.prefix(3)), windowMs: 60_000, sigmas: 2, floorM: 30, maxAccM: 100), "too few")
    }

    func testPressureTrailAndSteadyMotion() {
        var trail = MoveRules.PressureTrail()
        for i in 0...70 { trail.add(Int64(i) * 1000, 750 - Double(i) * 0.01) }
        XCTAssertEqual(trail.change(60_000) ?? 0, 0.6, accuracy: 0.05)
        var short = MoveRules.PressureTrail()
        short.add(0, 750); short.add(10_000, 749)
        XCTAssertNil(short.change(60_000), "not a full window yet")
        XCTAssertTrue(MoveRules.steadyMotion([0, 50_000, 100_000], now: 110_000, n: 3, withinMs: 120_000))
        XCTAssertFalse(MoveRules.steadyMotion([0, 50_000, 100_000], now: 130_000, n: 3, withinMs: 120_000))
    }
}
