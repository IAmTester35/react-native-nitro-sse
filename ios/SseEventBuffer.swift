import Foundation

/// Buffers incoming SSE events to batch bridge dispatches to JavaScript, reducing JSI overhead.
/// All mutating operations must be synchronized on the associated `SseDispatcher`.
class SseEventBuffer {
    private var eventBuffer: [SseEvent] = []
    private var pendingTimer: SseCancellable?
    private var onFlush: ((_ events: [SseEvent]) -> Void)?

    private var batchingIntervalMs: Double = 0
    private var maxBufferSize: Int = 1000
    private weak var dispatcher: SseDispatcher?

    // MARK: - Buffer Metrics
    private(set) var peakBufferedEvents: Int = 0
    private(set) var bufferFlushCount: Int = 0
    private(set) var bufferOverflowCount: Int = 0

    var eventsBuffered: Int {
        return eventBuffer.count
    }

    /// Initializes buffer batching thresholds and dispatch target.
    func configure(
        batchingIntervalMs: Double,
        maxBufferSize: Double,
        dispatcher: SseDispatcher,
        onFlush: @escaping (_ events: [SseEvent]) -> Void
    ) {
        self.batchingIntervalMs = batchingIntervalMs
        if !maxBufferSize.isFinite || maxBufferSize <= 0 {
            self.maxBufferSize = 1000
        } else {
            self.maxBufferSize = Int(min(maxBufferSize, Double(Self.hardMaxBufferSize)))
        }
        self.dispatcher = dispatcher
        self.onFlush = onFlush
    }

    private static let hardMaxBufferSize: Int = 10000

    /// Appends an event to the queue. Triggers immediate flush if buffer capacity is reached
    /// or batching is disabled (interval <= 0).
    func push(_ event: SseEvent) {
        dispatcher?.assertOnQueue()
        eventBuffer.append(event)

        if eventBuffer.count > peakBufferedEvents {
            peakBufferedEvents = eventBuffer.count
        }

        if batchingIntervalMs <= 0 {
            flush()
        } else if eventBuffer.count >= maxBufferSize {
            bufferOverflowCount += 1
            flush()
        } else if pendingTimer == nil, let dispatcher = dispatcher {
            pendingTimer = dispatcher.asyncAfter(delay: batchingIntervalMs / 1000.0) { [weak self] in
                guard let self = self else { return }
                self.dispatcher?.assertOnQueue()
                self.pendingTimer = nil
                self.flush()
            }
        }
    }

    /// Flushes all pending buffered events to JavaScript.
    func flush() {
        dispatcher?.assertOnQueue()
        cancelPendingTimer()
        guard !eventBuffer.isEmpty else { return }

        bufferFlushCount += 1
        let batch = eventBuffer
        eventBuffer.removeAll()

        onFlush?(batch)
    }

    private func cancelPendingTimer() {
        dispatcher?.assertOnQueue()
        pendingTimer?.cancel()
        pendingTimer = nil
    }

    /// Nullifies the flush callback to prevent invoking a destroyed JS runtime during teardown.
    func clearCallback() {
        dispatcher?.assertOnQueue()
        self.onFlush = nil
    }

    /// Clears buffered events without invoking the flush callback.
    /// Used during teardown to avoid executing JS callbacks after the bridge runtime is destroyed.
    func clear() {
        dispatcher?.assertOnQueue()
        cancelPendingTimer()
        eventBuffer.removeAll()
    }
}
