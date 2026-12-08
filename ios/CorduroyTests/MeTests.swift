import XCTest
#if SWIFT_PACKAGE
@testable import CorduroyCore
#else
@testable import Corduroy
#endif

/// `GET /api/me`: who a token is, read after joining on the map.
final class MeTests: XCTestCase {
    func testMeDecodes() throws {
        let json = """
        {"rider":{"id":"r1","name":"Ann","color":"#e6194b","avatar_url":null,"media_public":true},
         "device_id":"d1","platform":"ios",
         "group":{"id":"g1","name":"Family","riders":[{"id":"r1","name":"Ann","color":"#e6194b","avatar_url":null,"media_public":true}]}}
        """
        let me = try JSONDecoder().decode(Me.self, from: Data(json.utf8))
        XCTAssertEqual(me.rider.name, "Ann")
        XCTAssertEqual(me.group.riders.count, 1)
        XCTAssertTrue(me.rider.mediaPublic)
        XCTAssertNil(me.group.palette, "an older server sends no palette")
        let current = ##"{"id":"g1","name":"Family","palette":["#e6194b","#3cb44b"],"riders":[]}"##
        let g = try JSONDecoder().decode(GroupInfo.self, from: Data(current.utf8))
        XCTAssertEqual(g.palette, ["#e6194b", "#3cb44b"])
    }
}
