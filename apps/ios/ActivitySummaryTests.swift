import XCTest

final class ActivitySummaryTests: XCTestCase {
    func testBothWorkAndDecisionsKeepTheActivityOpen() {
        XCTAssertTrue(ActivitySummary(updated: 0, working: 1, waiting: 0).hasActivity)
        XCTAssertTrue(ActivitySummary(updated: 0, working: 0, waiting: 1).hasActivity)
        XCTAssertFalse(ActivitySummary(updated: 0, working: 0, waiting: 0).hasActivity)
    }

    func testPublishChangesImmediatelyAndRefreshUnchangedCountsOncePerMinute() {
        let first = ActivitySummary(updated: 0, working: 1, waiting: 0)
        XCTAssertTrue(first.shouldRefresh(nil))
        XCTAssertFalse(ActivitySummary(updated: 59_999, working: 1, waiting: 0).shouldRefresh(first))
        XCTAssertTrue(ActivitySummary(updated: 60_000, working: 1, waiting: 0).shouldRefresh(first))
        XCTAssertTrue(ActivitySummary(updated: 1, working: 1, waiting: 1).shouldRefresh(first))
        XCTAssertTrue(ActivitySummary(updated: 1, working: 0, waiting: 0).shouldRefresh(first))
    }

    func testMachineAlertIsolationAndDeduplication() {
        let id = UUID()
        func overview(_ host: String, _ status: String, requests: [String] = []) -> MachineOverview {
            MachineOverview(machineId: host, rows: [.init(id: id, title: "Test", status: status)],
                            working: 0, waiting: 0, requests: requests)
        }
        let old = overview("A", "working")
        XCTAssertNil(overview("B", "ready").change(from: old))
        XCTAssertEqual(overview("A", "ready").change(from: old), "ready")
        let pending = overview("A", "Needs you")
        XCTAssertEqual(pending.change(from: old), "approval")
        XCTAssertNil(pending.change(from: pending))
        XCTAssertEqual(overview("A", "working", requests: ["new"]).change(from: old), "approval")
    }

    func testExpiryAndLockScreenPayload() throws {
        let summary = ActivitySummary(updated: 1_000, working: 2, waiting: 1)
        XCTAssertTrue(summary.isFresh(at: Date(timeIntervalSince1970: 900)))
        XCTAssertFalse(summary.isFresh(at: Date(timeIntervalSince1970: 901)))
        let data = try JSONEncoder().encode(summary)
        let payload = try JSONDecoder().decode([String: Double].self, from: data)
        XCTAssertEqual(payload, ["updated": 1_000, "working": 2, "waiting": 1])
    }
}
