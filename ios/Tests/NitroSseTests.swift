import XCTest
#if os(iOS)
import UIKit
#endif
@testable import NitroSse

class NitroSseTests: XCTestCase {
    private let TEST_URL = "http://localhost:33333/events"
    
    // MARK: - SseReconnectStrategy Tests

    func testBackoffWithJitterCalculation() {
        let strategy = SseReconnectStrategy()
        strategy.configure(
            retryIntervalMs: 1000.0,
            maxRetryIntervalMs: 30000.0,
            jitterFactor: 0.5,
            maxReconnectAttempts: nil,
            minStableConnectionMs: nil
        )
        
        // Counter 0 (Base 1.0s, Jitter 0.5): expected delay range [0.5s, 1.5s].
        let delay0 = strategy.nextDelay(isError: true)
        XCTAssertGreaterThanOrEqual(delay0, 0.5)
        XCTAssertLessThanOrEqual(delay0, 1.5)
        
        // Counter 1 (Base 2.0s, Jitter 0.5): expected delay range [1.0s, 3.0s].
        let delay1 = strategy.nextDelay(isError: true)
        XCTAssertGreaterThanOrEqual(delay1, 1.0)
        XCTAssertLessThanOrEqual(delay1, 3.0)
        
        // Non-error retry uses non-exponential base interval: expected delay range [0.5s, 1.5s].
        let delayNonError = strategy.nextDelay(isError: false)
        XCTAssertGreaterThanOrEqual(delayNonError, 0.5)
        XCTAssertLessThanOrEqual(delayNonError, 1.5)
    }

    /// A hostile or misconfigured server must not be able to freeze reconnects with a huge `retry:` (parity with Web).
    func testServerRetryIsCappedByMaxRetryIntervalOnCleanClose() {
        let strategy = SseReconnectStrategy()
        strategy.configure(retryIntervalMs: 1000, maxRetryIntervalMs: 30000, jitterFactor: 0, maxReconnectAttempts: nil, minStableConnectionMs: nil)

        strategy.updateRetryInterval(120_000)
        XCTAssertEqual(strategy.nextDelay(isError: false), 30.0)

        strategy.updateRetryInterval(9_223_372_036_854_775_807) // Int64.max, accepted by the parser
        XCTAssertEqual(strategy.nextDelay(isError: false), 30.0)

        // Values below the cap are still honored.
        strategy.updateRetryInterval(5_000)
        XCTAssertEqual(strategy.nextDelay(isError: false), 5.0)
    }

    func testServerRetryCapAppliesBeforeJitter() {
        let strategy = SseReconnectStrategy()
        strategy.configure(retryIntervalMs: 1000, maxRetryIntervalMs: 30000, jitterFactor: 0.5, maxReconnectAttempts: nil, minStableConnectionMs: nil)
        strategy.updateRetryInterval(9_000_000_000_000_000_000)
        for _ in 0..<50 {
            let delay = strategy.nextDelay(isError: false)
            XCTAssertGreaterThanOrEqual(delay, 15.0)
            XCTAssertLessThanOrEqual(delay, 45.0)
        }
    }

    
    func testReconnectStrategyReset() {
        let strategy = SseReconnectStrategy()
        strategy.configure(
            retryIntervalMs: 1000.0,
            maxRetryIntervalMs: 30000.0,
            jitterFactor: 0.0,
            maxReconnectAttempts: 3.0,
            minStableConnectionMs: nil
        )
        
        _ = strategy.nextDelay(isError: true)
        _ = strategy.nextDelay(isError: true)
        _ = strategy.nextDelay(isError: true)
        XCTAssertTrue(strategy.hasReachedMaxAttempts())
        
        strategy.reset()
        XCTAssertFalse(strategy.hasReachedMaxAttempts(), "Should reset after reset()")
    }

    func testReconnectStrategyRecordAttempt() {
        let strategy = SseReconnectStrategy()
        strategy.configure(
            retryIntervalMs: 1000.0,
            maxRetryIntervalMs: 30000.0,
            jitterFactor: 0.0,
            maxReconnectAttempts: 2.0,
            minStableConnectionMs: nil
        )
        
        XCTAssertFalse(strategy.hasReachedMaxAttempts())
        strategy.recordAttempt()
        XCTAssertFalse(strategy.hasReachedMaxAttempts())
        strategy.recordAttempt()
        XCTAssertTrue(strategy.hasReachedMaxAttempts(), "Should reach max attempts after 2 explicit recordAttempt calls")
        
        strategy.reset()
        XCTAssertFalse(strategy.hasReachedMaxAttempts(), "Reset should clear attempt counter")
    }

    func testReconnectStrategyValidation() {
        let strategy = SseReconnectStrategy()
        strategy.configure(
            retryIntervalMs: .nan,
            maxRetryIntervalMs: -100.0,
            jitterFactor: 2.5,
            maxReconnectAttempts: .infinity,
            minStableConnectionMs: nil
        )
        
        let mirror = Mirror(reflecting: strategy)
        let retryInterval = mirror.children.first { $0.label == "retryInterval" }?.value as? TimeInterval
        let maxRetryInterval = mirror.children.first { $0.label == "maxRetryInterval" }?.value as? TimeInterval
        let jitterFactor = mirror.children.first { $0.label == "jitterFactor" }?.value as? Double
        let maxReconnectAttempts = mirror.children.first { $0.label == "maxReconnectAttempts" }?.value as? Int
        
        XCTAssertEqual(retryInterval, 1.0)
        XCTAssertEqual(maxRetryInterval, 30.0)
        XCTAssertEqual(jitterFactor, 1.0)
        XCTAssertEqual(maxReconnectAttempts, -1)
    }

    private func makeStableSessionStrategy(minStableConnectionMs: Double?) -> SseReconnectStrategy {
        let strategy = SseReconnectStrategy()
        strategy.configure(
            retryIntervalMs: 1000,
            maxRetryIntervalMs: 30000,
            jitterFactor: 0,
            maxReconnectAttempts: -1,
            minStableConnectionMs: minStableConnectionMs
        )
        return strategy
    }

    func testSettleSessionResetsBackoffOnlyForStableSessions() {
        let strategy = makeStableSessionStrategy(minStableConnectionMs: 10000)

        XCTAssertFalse(strategy.settleSession(nowMs: 0), "Never opened")
        XCTAssertEqual(strategy.nextDelay(isError: true), 1.0)
        XCTAssertEqual(strategy.nextDelay(isError: true), 2.0)

        strategy.markSessionOpened(nowMs: 100_000)
        XCTAssertTrue(strategy.hasOpenSession)
        XCTAssertFalse(strategy.settleSession(nowMs: 109_999), "9,999 ms without data")
        XCTAssertFalse(strategy.hasOpenSession)
        XCTAssertEqual(strategy.nextDelay(isError: true), 4.0, "Counter kept")

        strategy.markSessionOpened(nowMs: 200_000)
        XCTAssertTrue(strategy.settleSession(nowMs: 210_000), "Exactly 10,000 ms")
        XCTAssertEqual(strategy.nextDelay(isError: true), 1.0, "Counter reset")
        XCTAssertEqual(strategy.nextDelay(isError: true), 2.0)

        strategy.markSessionOpened(nowMs: 300_000)
        strategy.markDataReceived()
        XCTAssertTrue(strategy.settleSession(nowMs: 300_001), "Data makes the session stable immediately")
        XCTAssertEqual(strategy.nextDelay(isError: true), 1.0)

        XCTAssertFalse(strategy.settleSession(nowMs: 999_999), "Settle consumed the session")
        strategy.markDataReceived() // no-op without an open session
        XCTAssertFalse(strategy.settleSession(nowMs: 0))
        strategy.markSessionOpened(nowMs: 400_000)
        XCTAssertFalse(strategy.settleSession(nowMs: 400_001), "The no-op must not leak into the next session")

        strategy.markSessionOpened(nowMs: 500_000)
        strategy.markDataReceived()
        strategy.reset()
        XCTAssertFalse(strategy.hasOpenSession)
        XCTAssertFalse(strategy.settleSession(nowMs: 999_999), "reset() clears the session marks")
    }

    func testSettleSessionTreatsEveryOpenedSessionAsStableWhenMinStableConnectionMsIsZero() {
        let strategy = makeStableSessionStrategy(minStableConnectionMs: 0)
        strategy.markSessionOpened(nowMs: 5)
        XCTAssertTrue(strategy.settleSession(nowMs: 5))
    }

    func testInvalidMinStableConnectionMsFallsBackTo10000() {
        for value: Double? in [.nan, -1, .infinity, nil] {
            let strategy = makeStableSessionStrategy(minStableConnectionMs: value)
            strategy.markSessionOpened(nowMs: 0)
            XCTAssertFalse(strategy.settleSession(nowMs: 9_999), "value: \(String(describing: value))")
            strategy.markSessionOpened(nowMs: 0)
            XCTAssertTrue(strategy.settleSession(nowMs: 10_000), "value: \(String(describing: value))")
        }
    }

    func testRetryAfterDateParsing() {
        func createResponse(withRetryAfter headerValue: String?) -> HTTPURLResponse {
            let url = URL(string: TEST_URL)!
            var headers: [String: String] = [:]
            if let val = headerValue { headers["Retry-After"] = val }
            return HTTPURLResponse(url: url, statusCode: 429, httpVersion: nil, headerFields: headers)!
        }

        let resp1 = createResponse(withRetryAfter: "5")
        XCTAssertEqual(SseReconnectStrategy.extractRetryAfterSeconds(from: resp1), 5.0)
        
        // Verifies RFC 1123 HTTP-date string parsing converts to remaining time interval in seconds.
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        formatter.dateFormat = "EEE, dd MMM yyyy HH:mm:ss z"
        let futureDate = formatter.string(from: Date().addingTimeInterval(3600))
        let resp2 = createResponse(withRetryAfter: futureDate)
        
        let extracted = SseReconnectStrategy.extractRetryAfterSeconds(from: resp2)
        XCTAssertNotNil(extracted)
        XCTAssertGreaterThan(extracted!, 3590.0)
        XCTAssertLessThanOrEqual(extracted!, 3600.0)
        
        let resp3 = createResponse(withRetryAfter: nil)
        XCTAssertNil(SseReconnectStrategy.extractRetryAfterSeconds(from: resp3))
    }

    // MARK: - SseEventBuffer Tests

    func testEventBufferBatchingByCapacity() {
        let buffer = SseEventBuffer()
        let dispatcher = MockSseDispatcher()
        var flushedBatches: [[SseEvent]] = []
        
        buffer.configure(batchingIntervalMs: 10000, maxBufferSize: 3, dispatcher: dispatcher) { events in
            flushedBatches.append(events)
        }
        
        let mockEvent = SseEvent(type: .message, data: "test", id: "1", event: "message", message: nil, statusCode: nil, retry: nil, state: nil, reason: nil, retryDelayMs: nil, attempt: nil)
        
        // Buffer holds items below maxBufferSize threshold without flushing.
        buffer.push(mockEvent)
        buffer.push(mockEvent)
        XCTAssertEqual(flushedBatches.count, 0)
        
        // Reaching maxBufferSize capacity forces an immediate synchronous flush.
        buffer.push(mockEvent)
        XCTAssertEqual(flushedBatches.count, 1)
        XCTAssertEqual(flushedBatches.first?.count, 3)
    }

    func testEventBufferBatchingByTime() {
        let buffer = SseEventBuffer()
        let dispatcher = MockSseDispatcher()
        var flushedEvents: [SseEvent] = []
        
        buffer.configure(batchingIntervalMs: 50, maxBufferSize: 10, dispatcher: dispatcher) { events in
            flushedEvents.append(contentsOf: events)
        }
        
        let mockEvent = SseEvent(type: .message, data: "test", id: "1", event: "message", message: nil, statusCode: nil, retry: nil, state: nil, reason: nil, retryDelayMs: nil, attempt: nil)
        
        dispatcher.async {
            buffer.push(mockEvent)
            buffer.push(mockEvent)
        }
        
        dispatcher.executeAllPendingBlocks()
        dispatcher.executeDelayedBlocks()
        XCTAssertEqual(flushedEvents.count, 2)
    }
    
    func testEventBufferMaxBufferSizeValidation() {
        let dispatcher = MockSseDispatcher()
        let buffer = SseEventBuffer()

        buffer.configure(batchingIntervalMs: 0, maxBufferSize: 50, dispatcher: dispatcher) { _ in }
        let maxBufferSizeField = Mirror(reflecting: buffer).children.first { $0.label == "maxBufferSize" }?.value as? Int
        XCTAssertEqual(maxBufferSizeField, 50)

        buffer.configure(batchingIntervalMs: 0, maxBufferSize: .nan, dispatcher: dispatcher) { _ in }
        let nanMaxBuffer = Mirror(reflecting: buffer).children.first { $0.label == "maxBufferSize" }?.value as? Int
        XCTAssertEqual(nanMaxBuffer, 1000)

        buffer.configure(batchingIntervalMs: 0, maxBufferSize: -10, dispatcher: dispatcher) { _ in }
        let negMaxBuffer = Mirror(reflecting: buffer).children.first { $0.label == "maxBufferSize" }?.value as? Int
        XCTAssertEqual(negMaxBuffer, 1000)

        buffer.configure(batchingIntervalMs: 0, maxBufferSize: .infinity, dispatcher: dispatcher) { _ in }
        let infMaxBuffer = Mirror(reflecting: buffer).children.first { $0.label == "maxBufferSize" }?.value as? Int
        XCTAssertEqual(infMaxBuffer, 1000)
    }

    func testEventBufferBatchingAndOverflowBranching() {
        let buffer = SseEventBuffer()
        let dispatcher = MockSseDispatcher()
        var flushedBatches: [[SseEvent]] = []
        
        // When batchingIntervalMs <= 0, buffer flushes immediately and does not increment bufferOverflowCount
        buffer.configure(batchingIntervalMs: 0, maxBufferSize: 2, dispatcher: dispatcher) { events in
            flushedBatches.append(events)
        }
        
        let mockEvent = SseEvent(type: .message, data: "test", id: "1", event: "message", message: nil, statusCode: nil, retry: nil, state: nil, reason: nil, retryDelayMs: nil, attempt: nil)
        buffer.push(mockEvent)
        buffer.push(mockEvent)
        buffer.push(mockEvent)
        XCTAssertEqual(flushedBatches.count, 3)
        XCTAssertEqual(buffer.bufferOverflowCount, 0, "No batching should never count as buffer overflow")
        
        // When batchingIntervalMs > 0, reaching maxBufferSize increments bufferOverflowCount
        let batchedBuffer = SseEventBuffer()
        var batchedFlushes: [[SseEvent]] = []
        batchedBuffer.configure(batchingIntervalMs: 50, maxBufferSize: 2, dispatcher: dispatcher) { events in
            batchedFlushes.append(events)
        }
        batchedBuffer.push(mockEvent)
        XCTAssertEqual(batchedFlushes.count, 0)
        XCTAssertEqual(batchedBuffer.bufferOverflowCount, 0)
        
        batchedBuffer.push(mockEvent) // Reaches maxBufferSize (2)
        XCTAssertEqual(batchedFlushes.count, 1)
        XCTAssertEqual(batchedBuffer.bufferOverflowCount, 1)
        XCTAssertEqual(batchedBuffer.eventsBuffered, 0)
    }

    // MARK: - SseNetworkMonitor Tests

    func testNetworkMonitorStartStop() {
        let dispatcher = MockSseDispatcher()
        let expectation = XCTestExpectation(description: "Network monitor callback")
        
        let monitor = SseNetworkMonitor(dispatcher: dispatcher) { isSatisfied, interfaceChanged, interfaceType in
            expectation.fulfill()
        }
        
        monitor.start()
        monitor.start()
        
        wait(for: [expectation], timeout: testWaitTimeout)
        
        monitor.stop()
    }

    // MARK: - SseLifecycleManager Tests
#if os(iOS)
    func testLifecycleManagerNotifications() {
        let dispatcher = MockSseDispatcher()
        let bgExpectation = XCTestExpectation(description: "Background callback")
        let fgExpectation = XCTestExpectation(description: "Foreground callback")
        
        let manager = SseLifecycleManager(dispatcher: dispatcher, onBackground: {
            bgExpectation.fulfill()
        }, onForeground: {
            fgExpectation.fulfill()
        })
        
        manager.startObserving()
        
        NotificationCenter.default.post(name: UIApplication.didEnterBackgroundNotification, object: nil)
        wait(for: [bgExpectation], timeout: testWaitTimeout)
        XCTAssertTrue(manager.isAppInBackground)
        
        NotificationCenter.default.post(name: UIApplication.willEnterForegroundNotification, object: nil)
        wait(for: [fgExpectation], timeout: testWaitTimeout)
        XCTAssertFalse(manager.isAppInBackground)
        
        manager.stopObserving()
    }

    /// An early expiration would make the client disconnect as soon as the app enters the background.
    func testBackgroundKeepAliveDoesNotExpireImmediately() {
        let manager = SseLifecycleManager(dispatcher: MockSseDispatcher(), onBackground: {}, onForeground: {})
        let expired = expectation(description: "The background task expired")
        expired.isInverted = true

        manager.beginBackgroundKeepAlive { expired.fulfill() }

        wait(for: [expired], timeout: 0.5)
        manager.cleanupBackgroundTask()
    }
#endif

    // MARK: - SseConfig+CopyWith Tests

    /// `setHeaders()` and `onBeforeRequest` copy the config, so a lost field would silently reset an option.
    func testCopyWithHeadersKeepsEveryOtherField() {
        let config = SseConfig(
            url: TEST_URL,
            method: .post,
            headers: ["A": "B"],
            body: "body",
            backgroundExecution: true,
            batchingIntervalMs: 11,
            maxBufferSize: 12,
            connectionTimeoutMs: 13,
            readTimeoutMs: 14,
            retryIntervalMs: 15,
            maxRetryIntervalMs: 16,
            jitterFactor: 0.17,
            maxReconnectAttempts: 18,
            maxAuthRetries: 19,
            monitorNetwork: false,
            minStableConnectionMs: 20
        )

        let copy = config.copyWith(headers: ["C": "D"])

        XCTAssertEqual(copy.headers, ["C": "D"])
        XCTAssertEqual(copy.url, TEST_URL)
        XCTAssertEqual(copy.method, .post)
        XCTAssertEqual(copy.body, "body")
        XCTAssertEqual(copy.backgroundExecution, true)
        XCTAssertEqual(copy.batchingIntervalMs, 11)
        XCTAssertEqual(copy.maxBufferSize, 12)
        XCTAssertEqual(copy.connectionTimeoutMs, 13)
        XCTAssertEqual(copy.readTimeoutMs, 14)
        XCTAssertEqual(copy.retryIntervalMs, 15)
        XCTAssertEqual(copy.maxRetryIntervalMs, 16)
        XCTAssertEqual(copy.jitterFactor, 0.17)
        XCTAssertEqual(copy.maxReconnectAttempts, 18)
        XCTAssertEqual(copy.maxAuthRetries, 19)
        XCTAssertEqual(copy.monitorNetwork, false)
        XCTAssertEqual(copy.minStableConnectionMs, 20)
    }

    // MARK: - SseConnectionHandler Tests
    class MockSseConnectionDelegate: SseConnectionDelegate {
        var failureCount = 0
        var onFailure: ((Int) -> Void)?
        func connectionDidOpen(response: HTTPURLResponse, attemptVersion: Int) {}
        func connectionDidClose(attemptVersion: Int) {}
        func connectionDidReceiveMessage(eventType: String?, data: String, lastEventId: String?, attemptVersion: Int) {}
        func connectionDidReceiveComment(_ comment: String, attemptVersion: Int) {}
        func connectionDidFail(error: Error, response: HTTPURLResponse?, errorBody: String?, attemptVersion: Int) {
            failureCount += 1
            onFailure?(failureCount)
        }
    }

    func testConnectionHandlerDoesNotRunIndependentReconnectLoop() {
        let config = SseConfig(
            url: "http://127.0.0.1:1/events",
            method: .get,
            headers: [:],
            body: nil,
            backgroundExecution: false,
            batchingIntervalMs: 0,
            maxBufferSize: 1000,
            connectionTimeoutMs: 500,
            readTimeoutMs: 500,
            retryIntervalMs: 1000,
            maxRetryIntervalMs: 30000,
            jitterFactor: 0.5,
            maxReconnectAttempts: nil,
            maxAuthRetries: 3,
            monitorNetwork: false,
            minStableConnectionMs: nil
        )
        let delegate = MockSseConnectionDelegate()
        let firstFailure = expectation(description: "Initial connection failure is forwarded")
        let duplicateFailure = expectation(description: "Native SseEventSource does not reconnect independently")
        duplicateFailure.isInverted = true
        delegate.onFailure = { count in
            if count == 1 {
                firstFailure.fulfill()
            } else {
                duplicateFailure.fulfill()
            }
        }

        let queue = DispatchQueue(label: "test.connection.no_reconnect")
        let key = DispatchSpecificKey<Void>()
        queue.setSpecific(key: key, value: ())
        let dispatcher = SseDispatchQueueDispatcher(queue: queue, queueKey: key)

        let eventSource = SseConnectionHandler.createEventSource(
            url: URL(string: config.url)!,
            config: config,
            lastProcessedId: nil,
            delegate: delegate,
            attemptVersion: 1,
            dispatcher: dispatcher
        )
        defer { eventSource.stop() }

        wait(for: [firstFailure], timeout: testWaitTimeout)
        wait(for: [duplicateFailure], timeout: 2.5)
        XCTAssertEqual(delegate.failureCount, 1)
    }

    func testConnectionHandlerFiltersLastEventIdFromHeaders() {
        let config = SseConfig(
            url: TEST_URL,
            method: .post,
            headers: [
                "Last-Event-Id": "stale-header-id",
                "last-event-id": "lowercase-stale-id",
                "Authorization": "Bearer token123"
            ],
            body: "test-body",
            backgroundExecution: false,
            batchingIntervalMs: 0,
            maxBufferSize: 1000,
            connectionTimeoutMs: 5000,
            readTimeoutMs: 60000,
            retryIntervalMs: 1000,
            maxRetryIntervalMs: 30000,
            jitterFactor: 0.5,
            maxReconnectAttempts: nil,
            maxAuthRetries: 3,
            monitorNetwork: false,
            minStableConnectionMs: nil
        )
        
        let delegate = MockSseConnectionDelegate()
        let dispatcher = MockSseDispatcher()
        var capturedRequest: URLRequest?
        let exp = expectation(description: "Request captured")
        
        MockURLProtocol.setHandler { request in
            capturedRequest = request
            exp.fulfill()
            let response = HTTPURLResponse(
                url: request.url!,
                statusCode: 200,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "text/event-stream"]
            )!
            return (response, [], 0.0)
        }
        
        let eventSource = SseConnectionHandler.createEventSource(
            url: URL(string: config.url)!,
            config: config,
            lastProcessedId: "dynamic-resumed-id",
            delegate: delegate,
            attemptVersion: 1,
            dispatcher: dispatcher,
            protocolClasses: [MockURLProtocol.self]
        )
        defer {
            eventSource.stop()
            MockURLProtocol.reset()
        }
        
        wait(for: [exp], timeout: testWaitTimeout)
        
        XCTAssertNotNil(capturedRequest)
        XCTAssertEqual(capturedRequest?.value(forHTTPHeaderField: "Last-Event-ID"), "dynamic-resumed-id")
        XCTAssertEqual(capturedRequest?.value(forHTTPHeaderField: "Authorization"), "Bearer token123")
        XCTAssertEqual(capturedRequest?.httpMethod, "POST")
    }

    // MARK: - SseDispatchQueueDispatcher Tests
    
    func testDispatchQueueDispatcherIsCurrentDispatcher() {
        let queue = DispatchQueue(label: "test.dispatcher.queue")
        let key = DispatchSpecificKey<Void>()
        queue.setSpecific(key: key, value: ())
        let dispatcher = SseDispatchQueueDispatcher(queue: queue, queueKey: key)
        
        XCTAssertFalse(dispatcher.isCurrentDispatcher())
        
        let expectation = XCTestExpectation(description: "Execute inside queue")
        dispatcher.async {
            XCTAssertTrue(dispatcher.isCurrentDispatcher())
            expectation.fulfill()
        }
        wait(for: [expectation], timeout: testWaitTimeout)
    }
    
    func testDispatchQueueDispatcherSyncReentrancyPreventsDeadlock() {
        let queue = DispatchQueue(label: "test.dispatcher.reentrancy")
        let key = DispatchSpecificKey<Void>()
        queue.setSpecific(key: key, value: ())
        let dispatcher = SseDispatchQueueDispatcher(queue: queue, queueKey: key)
        
        // Calling sync from within dispatcher queue must execute inline without deadlocking
        let result = dispatcher.sync {
            return dispatcher.sync {
                return dispatcher.sync {
                    return 42
                }
            }
        }
        XCTAssertEqual(result, 42)
    }
    
    func testDispatchQueueDispatcherAsyncAfter() {
        let queue = DispatchQueue(label: "test.dispatcher.asyncafter")
        let key = DispatchSpecificKey<Void>()
        queue.setSpecific(key: key, value: ())
        let dispatcher = SseDispatchQueueDispatcher(queue: queue, queueKey: key)
        
        let expectation = XCTestExpectation(description: "Delayed execution")
        let startTime = Date()
        dispatcher.asyncAfter(delay: 0.05) {
            let elapsed = Date().timeIntervalSince(startTime)
            XCTAssertGreaterThanOrEqual(elapsed, 0.04)
            expectation.fulfill()
        }
        wait(for: [expectation], timeout: testWaitTimeout)
    }

    func testReconnectStrategyOverflowWithZeroAndNonZeroRetryIntervalNeverReturnsNaN() {
        let strategy = SseReconnectStrategy()

        strategy.configure(retryIntervalMs: 0.0, maxRetryIntervalMs: 30000.0, jitterFactor: 0.5, maxReconnectAttempts: -1, minStableConnectionMs: nil)
        for attempt in 0..<1030 {
            let delay = strategy.nextDelay(isError: true)
            XCTAssertTrue(delay.isFinite, "Attempt \(attempt) delay must be finite (got \(delay))")
            XCTAssertEqual(delay, 1.0, accuracy: 0.0001)
        }

        strategy.configure(retryIntervalMs: 1000.0, maxRetryIntervalMs: 30000.0, jitterFactor: 0.0, maxReconnectAttempts: -1, minStableConnectionMs: nil)
        for attempt in 0..<1030 {
            let delay = strategy.nextDelay(isError: true)
            XCTAssertTrue(delay.isFinite, "Attempt \(attempt) delay must be finite")
            XCTAssertGreaterThanOrEqual(delay, 1.0)
            XCTAssertLessThanOrEqual(delay, 30.0)
        }
    }

    func testMonotonicNowMsAdvancesInMilliseconds() {
        let start = NitroSse.monotonicNowMs()
        Thread.sleep(forTimeInterval: 0.05)
        let elapsed = NitroSse.monotonicNowMs() - start
        XCTAssertGreaterThanOrEqual(elapsed, 40)
        // Microseconds would be 1000 times as many; a busy machine may sleep for seconds
        XCTAssertLessThan(elapsed, 40_000)
    }

    func testEventBufferCapsOversizedMaxBufferSizeAtPow2_63WithoutTrapping() {
        let queue = DispatchQueue(label: "test.buffer.cap")
        let key = DispatchSpecificKey<Void>()
        queue.setSpecific(key: key, value: ())
        let dispatcher = SseDispatchQueueDispatcher(queue: queue, queueKey: key)

        let buffer = SseEventBuffer()
        dispatcher.sync {
            buffer.configure(
                batchingIntervalMs: 100.0,
                maxBufferSize: pow(2.0, 63.0),
                dispatcher: dispatcher
            ) { _ in }
        }
    }

    func testParserDispatchesFinalBareCrTerminatedEventAndDiscardsIncompleteTrailingCrAtEof() {
        let delegate = MockParserDelegate()
        let parser = SseEventParser()
        parser.delegate = delegate

        parser.feed(data: Data("data: complete\r\r".utf8))
        parser.endOfStream()
        XCTAssertEqual(delegate.events.map { $0.data }, ["complete"])

        let incompleteDelegate = MockParserDelegate()
        let incompleteParser = SseEventParser()
        incompleteParser.delegate = incompleteDelegate
        incompleteParser.feed(data: Data("data: incomplete\r".utf8))
        incompleteParser.endOfStream()
        XCTAssertTrue(incompleteDelegate.events.isEmpty)
    }
}
