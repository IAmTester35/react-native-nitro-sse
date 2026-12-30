import XCTest
@testable import NitroSse

final class SseDeliveryGateTests: XCTestCase {
    private let gate = SseDeliveryGate()

    private func event(_ type: SseEventType, data: String? = nil) -> SseEvent {
        return SseEvent(
            type: type,
            data: data,
            id: nil,
            event: nil,
            message: nil,
            statusCode: nil,
            retry: nil,
            state: nil,
            reason: nil,
            retryDelayMs: nil,
            attempt: nil
        )
    }

    /// An event that weighs exactly `mebibytes` MiB, including the fixed per-event overhead.
    private func weighing(_ mebibytes: Int) -> SseEvent {
        let length = mebibytes * 1024 * 1024 - SseDeliveryGate.eventOverhead
        return event(.message, data: String(repeating: "x", count: length))
    }

    func testPausesAtTheHighMarkUntilTheBacklogFallsToTheLowMark() {
        for index in 1...4 {
            XCTAssertFalse(gate.isPaused, "\((index - 1) * 4) MiB waiting")
            let event = weighing(4)
            gate.received(event)
            gate.batchSent([event])
        }
        XCTAssertTrue(gate.isPaused, "16 MiB waiting")
        XCTAssertFalse(gate.batchDelivered(), "12 MiB waiting: still above the low mark")
        XCTAssertTrue(gate.isPaused)
        XCTAssertTrue(gate.batchDelivered(), "8 MiB waiting: reading must resume")
        XCTAssertFalse(gate.isPaused)
        XCTAssertFalse(gate.batchDelivered(), "Resuming is reported once")
    }

    func testSmallEventsCountTheirOverhead() {
        let small = event(.message, data: "x")
        let limit = SseDeliveryGate.highWaterMark / SseDeliveryGate.eventOverhead
        var count = 0
        while !gate.isPaused && count < limit {
            gate.received(small)
            count += 1
        }
        XCTAssertTrue(gate.isPaused, "Tiny events must pause near \(limit) events")
        XCTAssertGreaterThan(count, limit - 100)
    }

    func testLifecycleEventsInABatchDoNotReleaseCapacityTheyNeverTook() {
        gate.received(weighing(16))
        gate.batchSent([event(.state)])
        XCTAssertFalse(gate.batchDelivered())
        XCTAssertTrue(gate.isPaused)
    }

    func testResetReopensTheGateAndIgnoresLateAcknowledgements() {
        let large = weighing(16)
        gate.received(large)
        gate.batchSent([large])
        XCTAssertTrue(gate.isPaused)
        gate.reset()
        XCTAssertFalse(gate.isPaused)

        XCTAssertFalse(gate.batchDelivered())
        gate.received(weighing(15))
        XCTAssertFalse(gate.isPaused)
        gate.received(weighing(1))
        XCTAssertTrue(gate.isPaused, "A late acknowledgement must not create extra capacity")
    }
}
