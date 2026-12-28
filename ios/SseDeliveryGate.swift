import Foundation

/// Bounds the memory held by stream events that JS has not processed yet.
///
/// The network is read on background queues, so a blocked JS thread does not slow it down: without a limit every
/// event received meanwhile stays in memory. This gate weighs each event from the moment it is parsed until JS
/// acknowledges its batch. It pauses at `highWaterMark`, which lets TCP flow control hold the server back, and
/// reopens once the backlog has fallen to `lowWaterMark`. No event is dropped.
///
/// Thread-safe: batches are acknowledged on the JS thread, everything else runs on the `SseDispatcher`.
final class SseDeliveryGate {
    static let highWaterMark = 16 * 1024 * 1024
    static let lowWaterMark = 8 * 1024 * 1024

    /// Approximate memory of an event besides its text: with small events it outweighs the payload.
    static let eventOverhead = 512

    private let lock = NSLock()
    /// Weight of each batch handed to JS and not acknowledged yet, by batch number.
    private var sentBatches: [Int: Int] = [:]
    private var nextSentBatch = 0
    private var nextDeliveredBatch = 0
    private var pendingWeight = 0
    private var paused = false

    /// Whether reading should stop until `batchDelivered()` reports that it can resume.
    var isPaused: Bool {
        return lock.withLock { paused }
    }

    /// Call when a stream event is parsed.
    func received(_ event: SseEvent) {
        let weight = Self.weight(of: event)
        lock.withLock {
            pendingWeight += weight
            if pendingWeight >= Self.highWaterMark {
                paused = true
            }
        }
    }

    func batchSent(_ events: [SseEvent]) {
        let weight = events.reduce(0) { $0 + Self.weight(of: $1) }
        lock.withLock {
            sentBatches[nextSentBatch] = weight
            nextSentBatch += 1
        }
    }

    /// Call when JS has finished with the oldest unacknowledged batch. Returns true if reading must resume now.
    func batchDelivered() -> Bool {
        return lock.withLock {
            guard let weight = sentBatches.removeValue(forKey: nextDeliveredBatch) else { return false }
            nextDeliveredBatch += 1
            pendingWeight -= weight
            guard paused, pendingWeight <= Self.lowWaterMark else { return false }
            paused = false
            return true
        }
    }

    /// Forgets every pending event; call when the buffer that holds them is discarded.
    func reset() {
        lock.withLock {
            sentBatches.removeAll()
            nextDeliveredBatch = nextSentBatch
            pendingWeight = 0
            paused = false
        }
    }

    /// Approximate bytes an event occupies. Lifecycle events are rare and weigh nothing.
    private static func weight(of event: SseEvent) -> Int {
        guard event.type == .message || event.type == .heartbeat else { return 0 }
        return [event.data, event.message, event.id, event.event].reduce(eventOverhead) { $0 + ($1?.utf8.count ?? 0) }
    }
}
