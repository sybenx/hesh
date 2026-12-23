import XCTest
#if SWIFT_PACKAGE
@testable import CorduroyCore
#else
@testable import Corduroy
#endif

/// Contract 0.5.2: the track uploads as it goes over any network; only full-size photos and videos
/// wait for Wi-Fi unless the rider's toggle says cell is fine.
final class UploadRulesTests: XCTestCase {
    func testOnlyFullSizePhotosAndVideosWaitForWiFi() {
        for kind in UploadRules.Kind.allCases where kind != .original {
            XCTAssertTrue(UploadRules.mayUseCell(kind, cellToggle: false), "\(kind) goes over any network")
            XCTAssertTrue(UploadRules.mayUseCell(kind, cellToggle: true))
        }
        XCTAssertFalse(UploadRules.mayUseCell(.original, cellToggle: false))
        XCTAssertTrue(UploadRules.mayUseCell(.original, cellToggle: true))
    }

    func testTrackBatchesUseAnyNetwork() {
        let api = APIClient(base: URL(string: "https://ski.example.invalid")!, token: "tok")
        let r = api.batchRequest(id: "b1")
        XCTAssertTrue(r.allowsCellularAccess)
        XCTAssertTrue(r.allowsExpensiveNetworkAccess, "cell and hotspots too")
        XCTAssertEqual(r.value(forHTTPHeaderField: "X-Batch-Id"), "b1")
        XCTAssertEqual(r.value(forHTTPHeaderField: "Content-Encoding"), "gzip")
        XCTAssertEqual(r.url?.path, "/api/points/batch")
    }

    func testFullSizePiecesFollowTheToggle() {
        let api = APIClient(base: URL(string: "https://ski.example.invalid")!, token: "tok")
        let preview = api.mediaChunkRequest(id: "m", variant: .preview, offset: 0,
                                            allowCell: UploadRules.mayUseCell(.preview, cellToggle: false))
        XCTAssertTrue(preview.allowsCellularAccess)
        let original = api.mediaChunkRequest(id: "m", variant: .original, offset: 0,
                                             allowCell: UploadRules.mayUseCell(.original, cellToggle: false))
        XCTAssertFalse(original.allowsCellularAccess)
        XCTAssertFalse(original.allowsExpensiveNetworkAccess)
    }

    /// Contract 0.8.5: a rough-fix START's waiting ping goes first and alone; the riding state event
    /// and pings wait for its answer, and a failed one is dropped, never sent after them.
    func testRoughStartWaitingPingGoesFirstAndAlone() {
        let riding = LivePing(t: 1, batt: 80, state: .riding, resortId: TestResort.resortID,
                              fix: Point(t: 1, lat: 30, lon: -140))
        let paused = LivePing(t: 2, batt: 80, state: .paused, resortId: TestResort.resortID)
        var g = PingGate()
        XCTAssertTrue(g.mayPing(riding), "with no waiting ping out, everything goes at once")
        XCTAssertTrue(g.mayUpload(batches: true))

        XCTAssertTrue(g.lead(), "the waiting ping goes")
        XCTAssertFalse(g.mayUpload(batches: false), "the riding state event waits for its answer")
        XCTAssertFalse(g.mayPing(riding), "and so does the riding ping")
        XCTAssertFalse(g.mayPing(paused))
        XCTAssertFalse(g.lead(), "a second waiting ping meanwhile is dropped, not sent late")
        XCTAssertFalse(g.mayUpload(batches: true))

        let next = g.answered()  // answered or failed: either way the waiting ping is done with
        XCTAssertTrue(next.upload, "the upload with the riding state event goes first")
        XCTAssertTrue(next.batches)
        XCTAssertEqual(next.pings, [riding, paused], "then the pings, in order")
        XCTAssertFalse(g.holding)
        XCTAssertTrue(g.mayPing(riding), "after the answer, pings go straight out again")
        XCTAssertTrue(g.mayUpload(batches: false))
        let none = g.answered()
        XCTAssertFalse(none.upload)
        XCTAssertTrue(none.pings.isEmpty)
    }

    /// 12-08: Ben's boundary `stopped` ping and the `waiting` ping after it went out at the same
    /// moment and landed the wrong way round. Pings go one at a time, in order; a failed state ping
    /// goes again before anything after it, and position updates waiting behind it collapse.
    func testStatePingsGoOneAtATimeInOrder() {
        let stopped = LivePing(t: 1, batt: 70, state: .stopped, reason: .boundary, resortId: TestResort.resortID)
        let waiting = LivePing(t: 2, batt: 70, state: .waiting)
        let waiting2 = LivePing(t: 3, batt: 69, state: .waiting)
        let waiting3 = LivePing(t: 4, batt: 69, state: .waiting)
        let riding = LivePing(t: 5, batt: 69, state: .riding, resortId: TestResort.resortID)

        var lane = PingLane()
        XCTAssertEqual(lane.add(stopped)?.ping, stopped, "the stop goes at once")
        XCTAssertNil(lane.add(waiting), "the waiting ping waits for the stop's answer")
        XCTAssertEqual(lane.sent()?.ping, waiting, "then goes")
        XCTAssertNil(lane.sent())
        XCTAssertTrue(lane.idle)

        // The stop fails (no signal at the resort edge): it stays first and goes again first.
        var l2 = PingLane()
        let first = l2.add(stopped)
        XCTAssertEqual(first?.change, true)
        XCTAssertNil(l2.add(waiting))
        XCTAssertNil(l2.failed(keep: PingLane.mayRetry(.network("offline"))), "nothing overtakes a failed stop")
        XCTAssertTrue(l2.stalled)
        XCTAssertEqual(l2.add(waiting2)?.ping, stopped, "a new ping tries the failed one again, first")
        XCTAssertNil(l2.retry(), "one at a time")
        XCTAssertNil(l2.add(waiting3))
        XCTAssertEqual(l2.queue.map(\.ping), [stopped, waiting, waiting3], "position updates collapse, state changes stay")
        XCTAssertNil(l2.failed(keep: true))
        XCTAssertEqual(l2.retry()?.ping, stopped, "back online: the stop goes again first")
        XCTAssertEqual(l2.sent()?.ping, waiting)
        XCTAssertNil(l2.add(riding))
        XCTAssertEqual(l2.sent()?.ping, waiting3)
        XCTAssertEqual(l2.sent()?.ping, riding)
        XCTAssertNil(l2.sent())
        XCTAssertTrue(l2.idle)

        // A ping the server turned down is dropped, so it can't hold up the rest.
        XCTAssertFalse(PingLane.mayRetry(.http(status: 400, code: nil, retryAfter: nil)))
        XCTAssertFalse(PingLane.mayRetry(.http(status: 401, code: nil, retryAfter: nil)))
        XCTAssertTrue(PingLane.mayRetry(.http(status: 503, code: nil, retryAfter: nil)))
        var l3 = PingLane()
        _ = l3.add(stopped)
        _ = l3.add(waiting)
        XCTAssertEqual(l3.failed(keep: false)?.ping, waiting)

        // A rough-fix START's waiting ping is sent once: a failed one is dropped, never kept.
        var l4 = PingLane()
        _ = l4.add(stopped)
        XCTAssertNil(l4.add(waiting, lead: true))
        XCTAssertEqual(l4.sent()?.lead, true)
        XCTAssertNil(l4.failed(keep: true))
        XCTAssertTrue(l4.idle)
    }

    /// The stop ping is lost on weak signal, then nothing but the drive home's positions is sent:
    /// each one tries again, so the rider's dot doesn't stay at the resort all the way home.
    func testPositionsAfterAFailedStopStillGoOut() {
        let stopped = LivePing(t: 1, batt: 70, state: .stopped, reason: .boundary, resortId: TestResort.resortID)
        let away1 = LivePing(t: 2, batt: 70, state: .stopped)
        let away2 = LivePing(t: 3, batt: 69, state: .stopped)
        var lane = PingLane()
        _ = lane.add(stopped)
        XCTAssertNil(lane.failed(keep: true))
        XCTAssertEqual(lane.add(away1)?.ping, stopped)
        XCTAssertNil(lane.failed(keep: true))
        XCTAssertEqual(lane.add(away2)?.ping, stopped)
        XCTAssertEqual(lane.sent()?.ping, away2)
        XCTAssertNil(lane.sent())
        XCTAssertTrue(lane.idle)
    }
}
