import Network
import XCTest
@testable import NitroSse

/// Streams a fixed number of events over a real local socket, as fast as the client reads them.
/// `MockURLProtocol` cannot replace it: only a real connection shows whether reading pauses.
private final class LocalStreamServer {
    private let listener: NWListener
    private let queue = DispatchQueue(label: "com.margelo.nitro.sse.test.server")
    private let lock = NSLock()
    private let event: Data
    private let eventCount: Int
    private var connections: [NWConnection] = []
    private var sentEventCount = 0

    /// Events the network stack accepted; it stops growing when the client stops reading.
    var sentEvents: Int { return lock.withLock { sentEventCount } }
    var connectionCount: Int { return lock.withLock { connections.count } }

    init(eventSize: Int, eventCount: Int) throws {
        event = Data("data: \(String(repeating: "x", count: eventSize))\n\n".utf8)
        self.eventCount = eventCount
        listener = try NWListener(using: .tcp, on: .any)
        listener.newConnectionHandler = { [weak self] connection in self?.accept(connection) }
    }

    func start() -> URL {
        let ready = DispatchSemaphore(value: 0)
        listener.stateUpdateHandler = { state in
            if case .ready = state { ready.signal() }
        }
        listener.start(queue: queue)
        XCTAssertEqual(ready.wait(timeout: .now() + testWaitTimeout), .success, "The local server did not start")
        return URL(string: "http://127.0.0.1:\(listener.port?.rawValue ?? 0)/events")!
    }

    func stop() {
        listener.cancel()
        lock.withLock { connections }.forEach { $0.cancel() }
    }

    private func accept(_ connection: NWConnection) {
        lock.withLock { connections.append(connection) }
        connection.start(queue: queue)
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] _, _, _, _ in
            let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n"
            connection.send(content: Data(head.utf8), completion: .contentProcessed { _ in
                self?.sendNext(on: connection)
            })
        }
    }

    /// After the last event the connection stays open, so the client does not start a reconnect.
    private func sendNext(on connection: NWConnection) {
        guard sentEvents < eventCount else { return }
        connection.send(content: event, completion: .contentProcessed { [weak self] error in
            guard let self = self, error == nil else { return }
            self.lock.withLock { self.sentEventCount += 1 }
            self.sendNext(on: connection)
        })
    }
}

/// A JS thread that is blocked is simulated by not acknowledging batches.
final class NitroSseBackpressureTests: XCTestCase {
    private static let eventSize = 100 * 1024
    private static let eventCount = 640
    /// Events that fill the backlog.
    private static let limit = SseDeliveryGate.highWaterMark / eventSize

    private var server: LocalStreamServer!
    private var sse: NitroSse!
    private let lock = NSLock()
    private var messageCount = 0
    private var batchCount = 0

    private var messages: Int { return lock.withLock { messageCount } }
    private var batches: Int { return lock.withLock { batchCount } }

    override func tearDown() {
        sse?.dispose()
        server?.stop()
        super.tearDown()
    }

    /// The shipped queue has `.utility` priority, which a busy machine can starve for seconds. These tests check what
    /// happens when reading pauses, not how fast events are parsed, so they use a priority that keeps running.
    private static func makeDispatcher() -> SseDispatchQueueDispatcher {
        let queue = DispatchQueue(label: "com.margelo.nitro.sse.test.backpressure", qos: .userInitiated)
        let key = DispatchSpecificKey<Void>()
        queue.setSpecific(key: key, value: ())
        return SseDispatchQueueDispatcher(queue: queue, queueKey: key)
    }

    private func startStream(batchingIntervalMs: Double = 0, readTimeoutMs: Double = 300000) throws {
        server = try LocalStreamServer(eventSize: Self.eventSize, eventCount: Self.eventCount)
        let url = server.start()
        sse = NitroSse(dispatcher: Self.makeDispatcher(), protocolClasses: nil)
        let config = SseConfig(
            url: url.absoluteString,
            method: .get,
            headers: [:],
            body: nil,
            backgroundExecution: false,
            batchingIntervalMs: batchingIntervalMs,
            maxBufferSize: 1000,
            connectionTimeoutMs: 15000,
            readTimeoutMs: readTimeoutMs,
            retryIntervalMs: 60000,
            maxRetryIntervalMs: 60000,
            jitterFactor: 0,
            maxReconnectAttempts: 3,
            maxAuthRetries: 3,
            monitorNetwork: false,
            minStableConnectionMs: nil
        )
        try sse.setup(config: config, onEvent: { [weak self] events in
            guard let self = self else { return }
            self.lock.withLock {
                self.messageCount += events.filter { $0.type == .message }.count
                self.batchCount += 1
            }
        })
        // Objects that URLSession autoreleases on this thread would otherwise outlive the stream until the test ends.
        try autoreleasepool { try sse.start() }
    }

    private func wait(until what: String, _ condition: () -> Bool) {
        let deadline = Date().addingTimeInterval(testWaitTimeout)
        while !autoreleasepool(invoking: condition) {
            guard Date() < deadline else {
                let state = (try? sse.getState())?.stringValue ?? "none"
                let error = (try? sse.getStats())?.lastErrorCode ?? "none"
                return XCTFail(
                    "Timed out waiting until \(what) (messages: \(messages), state: \(state), last error: \(error))"
                )
            }
            Thread.sleep(forTimeInterval: 0.005)
        }
    }

    /// Waits until enough events arrived to pause reading, then until neither side makes progress for `quiet` seconds.
    private func waitUntilPaused(_ quiet: TimeInterval = 1) {
        wait(until: "the backlog reaches the limit") { messages > Self.limit - 5 }
        var before = (-1, -1)
        while before != (messages, server.sentEvents) {
            before = (messages, server.sentEvents)
            Thread.sleep(forTimeInterval: quiet)
        }
    }

    private func assertPausedNearLimit() throws {
        waitUntilPaused()
        // Data already on its way from URLSession is still parsed after the pause.
        XCTAssertLessThan(messages, Self.limit + 60)
        XCTAssertLessThan(server.sentEvents, Self.limit + 200, "The server must be held back, not buffered in the app")
        XCTAssertEqual(try sse.getState(), .open, "Reading is paused, not disconnected")
    }

    /// Plays the JS thread that works again: acknowledges every batch until `condition` holds.
    private func acknowledge(until what: String, _ condition: () -> Bool) {
        var acknowledged = 0
        wait(until: what) {
            while acknowledged < batches {
                sse.acknowledgeBatch()
                acknowledged += 1
            }
            return condition()
        }
    }

    private func acknowledgeUntilComplete() {
        acknowledge(until: "every message arrived") { messages == Self.eventCount }
    }

    func testReadingPausesWhileJsIsBlockedAndResumesWithoutLosingEvents() throws {
        try startStream()
        try assertPausedNearLimit()
        acknowledgeUntilComplete()
        XCTAssertEqual(messages, Self.eventCount)
    }

    /// The buffer must not hold the paused stream back until its batching interval ends.
    func testReachingTheLimitFlushesTheBatchBuffer() throws {
        try startStream(batchingIntervalMs: 600_000)
        try assertPausedNearLimit()
        let before = messages
        for _ in 0..<batches { sse.acknowledgeBatch() }
        wait(until: "the stream resumes") { messages > before }
    }

    /// URLSession keeps counting its timeout while its delegate queue is suspended.
    /// The timeout also runs while the backlog fills up, so it must outlast the stalls of a busy machine.
    func testAPauseLongerThanTheReadTimeoutReconnects() throws {
        let readTimeout: TimeInterval = 5
        try startStream(readTimeoutMs: readTimeout * 1000)
        waitUntilPaused()
        Thread.sleep(forTimeInterval: readTimeout)
        acknowledge(until: "the stream reconnects") { (try? sse.getState()) == .reconnecting }
        XCTAssertEqual(try sse.getStats().lastErrorCode, "NSURLErrorDomain(-1001)")
    }

    /// URLSession releases its delegate from the delegate queue, so a queue left suspended would leak both.
    func testStoppingAPausedStreamReleasesItsTransport() throws {
        try startStream()
        try assertPausedNearLimit()
        weak var transport: AnyObject?
        autoreleasepool {
            let stored = Mirror(reflecting: sse!).children.first { $0.label == "eventSource" }?.value
            transport = stored.flatMap { Mirror(reflecting: $0).children.first?.value } as? SseEventSource
            XCTAssertNotNil(transport)
        }
        sse.stop()
        wait(until: "the transport is released") { transport == nil }
    }

    func testRestartWhilePausedReadsTheNewConnection() throws {
        try startStream()
        try assertPausedNearLimit()
        sse.restart()
        wait(until: "the new connection is open") { server.connectionCount == 2 }
        wait(until: "the state is open") { (try? sse.getState()) == .open }
        acknowledge(until: "the new connection delivers the rest") { server.sentEvents == Self.eventCount }
    }
}
