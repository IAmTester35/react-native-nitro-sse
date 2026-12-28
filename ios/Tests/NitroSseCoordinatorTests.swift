import XCTest
import NitroModules
@testable import NitroSse

/// Accepts every request and never answers. For tests that call the delegate methods directly: a cancelled
/// load can still start after its test ends, and `MockURLProtocol` would hand it to the next test's handler.
private final class InertURLProtocol: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool {
        return true
    }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest {
        return request
    }

    /// Observes the requests the session receives. Set by one test at a time, cleared in `tearDown`.
    static var onRequest: ((URLRequest) -> Void)?

    override func startLoading() {
        InertURLProtocol.onRequest?(request)
    }

    override func stopLoading() {}
}

class NitroSseCoordinatorTests: XCTestCase {
    private let TEST_URL = "http://localhost:33333/events"

    override func tearDown() {
        MockURLProtocol.reset()
        InertURLProtocol.onRequest = nil
        super.tearDown()
    }

    private func makeRealDispatcher() -> SseDispatchQueueDispatcher {
        let queue = DispatchQueue(label: "com.margelo.nitro.sse.test.\(UUID().uuidString)")
        let key = DispatchSpecificKey<Void>()
        queue.setSpecific(key: key, value: ())
        return SseDispatchQueueDispatcher(queue: queue, queueKey: key)
    }
    
    private func createMockConfig(maxReconnectAttempts: Double = 2) -> SseConfig {
        return SseConfig(
            url: TEST_URL,
            method: .get,
            headers: [:],
            body: nil,
            backgroundExecution: false,
            batchingIntervalMs: 100,
            maxBufferSize: 1000,
            connectionTimeoutMs: 15000,
            readTimeoutMs: 300000,
            retryIntervalMs: 100,
            maxRetryIntervalMs: 30000,
            jitterFactor: 0.0,
            maxReconnectAttempts: maxReconnectAttempts,
            maxAuthRetries: 3,
            monitorNetwork: false,
            minStableConnectionMs: nil
        )
    }

    func testRequestInterceptorIsNotEmbeddedInCopiedConfig() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        var interceptorCalls = 0
        let config = createMockConfig()
        let interceptor = { () -> Promise<Promise<Dictionary<String, String>>> in
            interceptorCalls += 1
            return Promise<Promise<Dictionary<String, String>>>.async {
                return Promise<Dictionary<String, String>>.async { [:] }
            }
        }

        try! sse.setup(config: config, onEvent: { _ in }, onBeforeRequest: interceptor)
        for index in 0..<10 {
            try! sse.setHeaders(headers: ["X-Test": "\(index)"])
        }

        let storedConfigValue = Mirror(reflecting: sse).children.first { $0.label == "config" }?.value
        let storedConfig = storedConfigValue.flatMap {
            Mirror(reflecting: $0).children.first?.value as? SseConfig
        }
        XCTAssertNotNil(storedConfig)

        let storedInterceptor = Mirror(reflecting: sse).children.first { $0.label == "requestInterceptor" }?.value
        XCTAssertNotNil(storedInterceptor, "requestInterceptor should be stored separately on NitroSse instance")

        try! sse.start()
        XCTAssertEqual(interceptorCalls, 1)
        sse.stop()
    }

    func testDisposeReleasesRequestInterceptorAndConfigAndIsIdempotent() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig()
        let interceptor = { () -> Promise<Promise<Dictionary<String, String>>> in
            return Promise<Promise<Dictionary<String, String>>>.async {
                return Promise<Dictionary<String, String>>.async { [:] }
            }
        }

        try! sse.setup(config: config, onEvent: { _ in }, onBeforeRequest: interceptor)

        let storedInterceptorBefore = Mirror(reflecting: sse).children.first { $0.label == "requestInterceptor" }?.value
        XCTAssertNotNil(storedInterceptorBefore)

        let storedConfigBefore = Mirror(reflecting: sse).children.first { $0.label == "config" }?.value
        XCTAssertNotNil(storedConfigBefore)

        sse.dispose()

        let storedInterceptorAfter = Mirror(reflecting: sse).children.first { $0.label == "requestInterceptor" }?.value
        let unwrappedInterceptor = storedInterceptorAfter.flatMap { Mirror(reflecting: $0).children.first?.value }
        XCTAssertNil(unwrappedInterceptor, "requestInterceptor should be nil after dispose")

        let storedConfigAfter = Mirror(reflecting: sse).children.first { $0.label == "config" }?.value
        let unwrappedConfig = storedConfigAfter.flatMap { Mirror(reflecting: $0).children.first?.value }
        XCTAssertNil(unwrappedConfig, "config should be nil after dispose")

        // Idempotency check: calling dispose() second time must not crash
        sse.dispose()
    }

    func testSetupReplacesOrClearsRequestInterceptor() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig()

        var interceptorACalls = 0
        let interceptorA = { () -> Promise<Promise<Dictionary<String, String>>> in
            interceptorACalls += 1
            return Promise<Promise<Dictionary<String, String>>>.async {
                return Promise<Dictionary<String, String>>.async { [:] }
            }
        }

        var interceptorBCalls = 0
        let interceptorB = { () -> Promise<Promise<Dictionary<String, String>>> in
            interceptorBCalls += 1
            return Promise<Promise<Dictionary<String, String>>>.async {
                return Promise<Dictionary<String, String>>.async { [:] }
            }
        }

        // Setup with A
        try! sse.setup(config: config, onEvent: { _ in }, onBeforeRequest: interceptorA)
        try! sse.start()
        XCTAssertEqual(interceptorACalls, 1)
        sse.stop()

        // Setup with B replaces A
        try! sse.setup(config: config, onEvent: { _ in }, onBeforeRequest: interceptorB)
        try! sse.start()
        XCTAssertEqual(interceptorACalls, 1, "A should not be called again")
        XCTAssertEqual(interceptorBCalls, 1, "B should be called")
        sse.stop()

        // Setup without interceptor clears previous interceptor
        try! sse.setup(config: config, onEvent: { _ in })
        try! sse.start()
        XCTAssertEqual(interceptorACalls, 1)
        XCTAssertEqual(interceptorBCalls, 1)
        sse.stop()

        sse.dispose()
    }

    func testRestartAndStopInlineWhenAlreadyOnDispatcher() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig()

        try! sse.setup(config: config, onEvent: { _ in })
        try! sse.start()
        XCTAssertTrue(sse.isActive())

        // Execute while current dispatcher queue is active: must execute inline without deadlocking or pending queue
        dispatcher.sync {
            sse.restart()
            XCTAssertTrue(sse.isActive())
            sse.stop()
            XCTAssertFalse(sse.isActive())
        }

        sse.dispose()
    }

    func testCoordinatorLifecycleStartStop() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig()
        
        try! sse.setup(config: config) { _ in }
        XCTAssertFalse(sse.isActive())
        XCTAssertEqual(try! sse.getState(), .idle)
        
        let stats = try! sse.getStats()
        XCTAssertEqual(stats.totalBytesReceived, 0)
        
        try! sse.start()
        XCTAssertTrue(sse.isActive())
        
        try! sse.setHeaders(headers: ["Authorization": "Bearer token"])
        sse.setLastProcessedId(id: "last-event-123")
        
        sse.stop()
        XCTAssertFalse(sse.isActive())
        XCTAssertEqual(try! sse.getState(), .closed)
    }
    
    func testCoordinatorRestartAndFlush() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig()
        
        try! sse.setup(config: config) { _ in }
        
        sse.restart()
        XCTAssertTrue(sse.isActive())
        
        sse.flush()
        
        sse.stop()
        XCTAssertFalse(sse.isActive())
    }
    
    func testCoordinatorDelegateFailsSilentlyOnDummyUrl() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig()
        
        try! sse.setup(config: config) { _ in }
        try! sse.start()
        XCTAssertTrue(sse.isActive())
        
        // Simulates network connection failure surfacing from EventSource layer.
        let error = NSError(domain: "NSURLErrorDomain", code: -1004, userInfo: nil)
        sse.connectionDidFail(error: error, attemptVersion: sse.connectionAttemptVersion)
        
        let stats = try! sse.getStats()
        XCTAssertNotNil(stats)
        
        sse.stop()
        XCTAssertFalse(sse.isActive())
    }
    
    func testCoordinatorHandlesFatalError400() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig()
        
        var emittedEvents: [SseEvent] = []
        try! sse.setup(config: config) { events in
            emittedEvents.append(contentsOf: events)
        }
        try! sse.start()
        
        let error = NSError(domain: "NitroSse", code: 400, userInfo: nil)
        sse.connectionDidFail(error: error, attemptVersion: sse.connectionAttemptVersion)
        
        sse.flush()
        
        XCTAssertFalse(sse.isActive())
        XCTAssertEqual(try! sse.getState(), .failed)
        XCTAssertTrue(emittedEvents.contains { $0.type == .error && $0.message?.contains("400") == true })
    }

    func testCoordinatorHandlesFatalError404() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig()
        
        var emittedEvents: [SseEvent] = []
        try! sse.setup(config: config) { events in
            emittedEvents.append(contentsOf: events)
        }
        try! sse.start()
        
        let error = NSError(domain: "NitroSse", code: 404, userInfo: nil)
        sse.connectionDidFail(error: error, attemptVersion: sse.connectionAttemptVersion)
        
        sse.flush()
        
        XCTAssertFalse(sse.isActive())
        XCTAssertEqual(try! sse.getState(), .failed)
        XCTAssertTrue(emittedEvents.contains { $0.type == .error && $0.message?.contains("404") == true })
    }

    func testCoordinatorHandlesFatalError405() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig()
        
        try! sse.setup(config: config) { _ in }
        try! sse.start()
        
        let error = NSError(domain: "NitroSse", code: 405, userInfo: nil)
        sse.connectionDidFail(error: error, attemptVersion: sse.connectionAttemptVersion)
        sse.flush()
        
        XCTAssertFalse(sse.isActive())
        XCTAssertEqual(try! sse.getState(), .failed)
    }

    func testCoordinatorHandlesFatalError410() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig()
        
        try! sse.setup(config: config) { _ in }
        try! sse.start()
        
        let error = NSError(domain: "NitroSse", code: 410, userInfo: nil)
        sse.connectionDidFail(error: error, attemptVersion: sse.connectionAttemptVersion)
        sse.flush()
        
        XCTAssertFalse(sse.isActive())
        XCTAssertEqual(try! sse.getState(), .failed)
    }

    func testCoordinatorHandlesFatalError422() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig()
        
        try! sse.setup(config: config) { _ in }
        try! sse.start()
        
        let error = NSError(domain: "NitroSse", code: 422, userInfo: nil)
        sse.connectionDidFail(error: error, attemptVersion: sse.connectionAttemptVersion)
        sse.flush()
        
        XCTAssertFalse(sse.isActive())
        XCTAssertEqual(try! sse.getState(), .failed)
    }

    func testCoordinatorHandlesTimeout408Reconnecting() {
        let dispatcher = MockSseDispatcher()
        dispatcher.executeImmediately = false
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig()
        
        try! sse.setup(config: config) { _ in }
        dispatcher.executeAllPendingBlocks()
        try! sse.start()
        dispatcher.executeAllPendingBlocks()
        
        let error = NSError(domain: "NitroSse", code: 408, userInfo: nil)
        sse.connectionDidFail(error: error, attemptVersion: sse.connectionAttemptVersion)
        dispatcher.executeAllPendingBlocks()
        
        XCTAssertEqual(try! sse.getState(), .reconnecting)
    }

    func testCoordinatorHandlesServerError500Reconnecting() {
        let dispatcher = MockSseDispatcher()
        dispatcher.executeImmediately = false
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig()
        
        try! sse.setup(config: config) { _ in }
        dispatcher.executeAllPendingBlocks()
        try! sse.start()
        dispatcher.executeAllPendingBlocks()
        
        let error = NSError(domain: "NitroSse", code: 500, userInfo: nil)
        sse.connectionDidFail(error: error, attemptVersion: sse.connectionAttemptVersion)
        dispatcher.executeAllPendingBlocks()
        
        XCTAssertEqual(try! sse.getState(), .reconnecting)
    }

    func testCoordinatorEmitsHeartbeatWithCommentPayload() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig()
        
        var emittedEvents: [SseEvent] = []
        try! sse.setup(config: config) { events in
            emittedEvents.append(contentsOf: events)
        }
        sse.setHeartbeatEventsEnabled(enabled: true)
        try! sse.start()
        
        sse.connectionDidReceiveComment("keepalive-comment", attemptVersion: sse.connectionAttemptVersion)
        sse.flush()
        
        let heartbeat = emittedEvents.first(where: { $0.type == .heartbeat })
        XCTAssertNotNil(heartbeat)
        XCTAssertEqual(heartbeat?.message, "keepalive-comment")
    }

    func testHeartbeatNotForwardedByDefault() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher, protocolClasses: [InertURLProtocol.self])

        var emittedEvents: [SseEvent] = []
        try! sse.setup(config: createMockConfig()) { events in
            emittedEvents.append(contentsOf: events)
        }
        try! sse.start()

        sse.connectionDidReceiveComment("ping", attemptVersion: sse.connectionAttemptVersion)
        sse.flush()

        XCTAssertFalse(emittedEvents.isEmpty, "Lifecycle events must still be delivered")
        XCTAssertFalse(emittedEvents.contains { $0.type == .heartbeat })
        let stats = try! sse.getStats()
        XCTAssertEqual(stats.commentsReceived, 1.0)
        XCTAssertNotNil(stats.lastHeartbeatTime)
        XCTAssertEqual(stats.totalBytesReceived, 4.0)
        sse.stop()
    }

    func testHeartbeatForwardedWhenEnabled() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher, protocolClasses: [InertURLProtocol.self])

        var emittedEvents: [SseEvent] = []
        try! sse.setup(config: createMockConfig()) { events in
            emittedEvents.append(contentsOf: events)
        }
        sse.setHeartbeatEventsEnabled(enabled: true)
        try! sse.start()

        sse.connectionDidReceiveComment("ping", attemptVersion: sse.connectionAttemptVersion)
        sse.flush()

        XCTAssertEqual(emittedEvents.filter { $0.type == .heartbeat }.map { $0.message }, ["ping"])
        sse.stop()
    }

    func testUnnamedEventWithoutIdEmitsNilEventAndNilId() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig()

        var emittedEvents: [SseEvent] = []
        try! sse.setup(config: config) { events in
            emittedEvents.append(contentsOf: events)
        }
        try! sse.start()

        sse.connectionDidReceiveMessage(eventType: nil, data: "x", lastEventId: nil, attemptVersion: sse.connectionAttemptVersion)
        sse.flush()

        let msg = emittedEvents.first(where: { $0.type == .message })
        XCTAssertNotNil(msg)
        XCTAssertNil(msg?.event)
        XCTAssertNil(msg?.id)
        XCTAssertEqual(try! sse.getStats().totalBytesReceived, 1.0)
    }

    func testExplicitMessageEventNameIsPreserved() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig()

        var emittedEvents: [SseEvent] = []
        try! sse.setup(config: config) { events in
            emittedEvents.append(contentsOf: events)
        }
        try! sse.start()

        sse.connectionDidReceiveMessage(eventType: "message", data: "x", lastEventId: "7", attemptVersion: sse.connectionAttemptVersion)
        sse.flush()

        let msg = emittedEvents.first(where: { $0.type == .message })
        XCTAssertNotNil(msg)
        XCTAssertEqual(msg?.event, "message")
        XCTAssertEqual(msg?.id, "7")
    }

    func testCoordinatorHandlesNoContent204() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig()
        
        var emittedEvents: [SseEvent] = []
        try! sse.setup(config: config) { events in
            emittedEvents.append(contentsOf: events)
        }
        try! sse.start()
        
        let error = NSError(domain: "NitroSse", code: 204, userInfo: nil)
        sse.connectionDidFail(error: error, attemptVersion: sse.connectionAttemptVersion)
        
        sse.flush()
        
        XCTAssertFalse(sse.isActive())
        XCTAssertEqual(try! sse.getState(), .failed)
        XCTAssertTrue(emittedEvents.contains { $0.type == .error && $0.message?.contains("204") == true })
    }
    
    func testCoordinatorHandlesAuthError401WithoutInterceptor() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig()
        
        var emittedEvents: [SseEvent] = []
        try! sse.setup(config: config) { events in
            emittedEvents.append(contentsOf: events)
        }
        try! sse.start()
        
        let error = NSError(domain: "NitroSse", code: 401, userInfo: nil)
        sse.connectionDidFail(error: error, attemptVersion: sse.connectionAttemptVersion)
        
        sse.flush()
        
        XCTAssertFalse(sse.isActive())
        XCTAssertEqual(try! sse.getState(), .failed)
        XCTAssertTrue(emittedEvents.contains { $0.type == .error && $0.message?.contains("401") == true })
    }
    
    func testCoordinatorHandlesRateLimit429() {
        let dispatcher = MockSseDispatcher()
        // Queue execution is deferred (`executeImmediately = false`) to verify async backoff scheduling.
        dispatcher.executeImmediately = false
        
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig()
        
        try! sse.setup(config: config) { _ in }
        dispatcher.executeAllPendingBlocks()
        try! sse.start()
        dispatcher.executeAllPendingBlocks()
        
        // Construct standard HTTP 429 response containing Retry-After headers.
        let url = URL(string: TEST_URL)!
        let response = HTTPURLResponse(url: url, statusCode: 429, httpVersion: nil, headerFields: ["Retry-After": "5", "retry-after": "5"])!
        let error = NSError(domain: "NSURLErrorDomain", code: 429, userInfo: ["response": response])
        
        // Discard initial dummy connection failure tasks before asserting Retry-After timer.
        dispatcher.pendingDelayedBlocks.removeAll()
        sse.connectionDidFail(error: error, response: response, attemptVersion: sse.connectionAttemptVersion)
        dispatcher.executeAllPendingBlocks()
        
        let delayedBlock = dispatcher.pendingDelayedBlocks.first(where: { $0.delay >= 5.0 })
        XCTAssertNotNil(delayedBlock, "Should have scheduled a reconnect with delay >= 5.0")
        if let delay = delayedBlock?.delay {
            XCTAssertGreaterThanOrEqual(delay, 5.0)
            XCTAssertLessThanOrEqual(delay, 6.5)
        }
        
        sse.stop()
        dispatcher.executeAllPendingBlocks()
    }

    func testCoordinatorHandlesRateLimit429WithoutRetryAfter() {
        let dispatcher = MockSseDispatcher()
        dispatcher.executeImmediately = false
        
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig()
        
        var emittedEvents: [SseEvent] = []
        try! sse.setup(config: config) { events in
            emittedEvents.append(contentsOf: events)
        }
        dispatcher.executeAllPendingBlocks()
        try! sse.start()
        dispatcher.executeAllPendingBlocks()
        
        let error = NSError(domain: "NitroSse", code: 429, userInfo: nil)
        dispatcher.pendingDelayedBlocks.removeAll()
        sse.connectionDidFail(error: error, attemptVersion: sse.connectionAttemptVersion)
        sse.flush()
        dispatcher.executeAllPendingBlocks()
        
        // HTTP 429 without Retry-After should fallback to exponential backoff retry rather than failing.
        XCTAssertEqual(try! sse.getState(), .reconnecting)
        let retryBlock = dispatcher.pendingDelayedBlocks.first(where: { $0.delay > 0 })
        XCTAssertNotNil(retryBlock, "Should have scheduled an automatic reconnect with exponential backoff for 429")
        XCTAssertTrue(emittedEvents.contains { $0.type == .error && $0.message?.contains("Rate Limited (429)") == true })
        
        sse.stop()
        dispatcher.executeAllPendingBlocks()
    }
    
    func testCoordinatorParsesMessage() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let testConfig = createMockConfig()
        
        var emittedEvents: [SseEvent] = []
        try! sse.setup(config: testConfig) { events in
            emittedEvents.append(contentsOf: events)
        }
        try! sse.start()
        
        sse.connectionDidReceiveMessage(eventType: "message", data: "{\"key\":\"value\"}", lastEventId: "100", attemptVersion: sse.connectionAttemptVersion)
        sse.flush()
        
        XCTAssertFalse(emittedEvents.isEmpty)
        let messageEvent = emittedEvents.first(where: { $0.type == .message })
        XCTAssertNotNil(messageEvent)
        XCTAssertEqual(messageEvent?.id, "100")
        
        sse.stop()
    }
    
    func testCoordinatorHandlesAuthError401WithInterceptor() {
        let dispatcher = MockSseDispatcher()
        dispatcher.executeImmediately = false
        
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig()
        
        let interceptor = { () -> Promise<Promise<Dictionary<String, String>>> in
            return Promise<Promise<Dictionary<String, String>>>.async {
                return Promise<Dictionary<String, String>>.async {
                    return ["Authorization": "Bearer token"]
                }
            }
        }
        
        try! sse.setup(config: config, onEvent: { _ in }, onBeforeRequest: interceptor)
        dispatcher.executeAllPendingBlocks()
        
        try! sse.start()
        dispatcher.executeAllPendingBlocks()
        
        let error = NSError(domain: "NitroSse", code: 401, userInfo: nil)
        sse.connectionDidFail(error: error, attemptVersion: sse.connectionAttemptVersion)
        dispatcher.executeAllPendingBlocks()
        
        let retryBlock = dispatcher.pendingDelayedBlocks.first(where: { $0.delay > 0 })
        XCTAssertNotNil(retryBlock, "Should have scheduled a reconnect for 401 because interceptor is provided")
        
        sse.stop()
    }

    func testOnBeforeRequestHeadersDoNotMutateBaseConfig() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let initialHeaders = ["X-Base": "base-val"]
        let config = createMockConfig().copyWith(headers: initialHeaders)
        
        let interceptor = { () -> Promise<Promise<Dictionary<String, String>>> in
            return Promise<Promise<Dictionary<String, String>>>.async {
                return Promise<Dictionary<String, String>>.async {
                    return ["Authorization": "Bearer dynamic-token", "X-Temp": "temp-val"]
                }
            }
        }
        
        try! sse.setup(config: config, onEvent: { _ in }, onBeforeRequest: interceptor)
        dispatcher.executeAllPendingBlocks()
        
        try! sse.start()
        dispatcher.executeAllPendingBlocks()
        
        let storedConfigValue = Mirror(reflecting: sse).children.first { $0.label == "config" }?.value
        let storedConfig = storedConfigValue.flatMap {
            Mirror(reflecting: $0).children.first?.value as? SseConfig
        }
        XCTAssertNotNil(storedConfig)
        
        // Base config headers should remain strictly untouched
        XCTAssertEqual(storedConfig?.headers, ["X-Base": "base-val"])
        XCTAssertNil(storedConfig?.headers?["Authorization"])
        XCTAssertNil(storedConfig?.headers?["X-Temp"])
        
        sse.stop()
        dispatcher.executeAllPendingBlocks()
    }

    // onBeforeRequest overrides a static header that differs only in case
    func testOnBeforeRequestOverridesAStaticHeaderThatDiffersOnlyInCase() {
        // `URLRequest` keeps one field per name whatever the merge did, and an unordered dictionary decides
        // which value it holds. Several such pairs make a merge that keeps both keys fail reliably.
        let extraNames = (1...8).map { "x-extra-\($0)" }
        var staticHeaders = ["authorization": "Bearer OLD"]
        var interceptorHeaders = ["Authorization": "Bearer NEW"]
        for name in extraNames {
            staticHeaders[name] = "OLD"
            interceptorHeaders[name.uppercased()] = "NEW"
        }

        // A URL of its own: a cancelled load from an earlier test can still reach the protocol.
        let url = TEST_URL + "/header-case"
        let requested = expectation(description: "request received")
        let lock = NSLock()
        var received: URLRequest?
        InertURLProtocol.onRequest = { request in
            guard request.url?.absoluteString == url else { return }
            lock.lock()
            defer { lock.unlock() }
            guard received == nil else { return }
            received = request
            requested.fulfill()
        }

        let resolved = interceptorHeaders
        let interceptor = { () -> Promise<Promise<Dictionary<String, String>>> in
            return Promise<Promise<Dictionary<String, String>>>.async {
                return Promise<Dictionary<String, String>>.async { resolved }
            }
        }
        let sse = NitroSse(dispatcher: makeRealDispatcher(), protocolClasses: [InertURLProtocol.self])
        let config = createMockConfig().copyWith(url: url, headers: staticHeaders)
        try! sse.setup(config: config, onEvent: { _ in }, onBeforeRequest: interceptor)
        try! sse.start()
        wait(for: [requested], timeout: 3.0)
        sse.dispose()

        lock.lock()
        defer { lock.unlock() }
        let fields = received?.allHTTPHeaderFields ?? [:]
        XCTAssertEqual(
            fields.filter { $0.key.lowercased() == "authorization" }.map { $0.value },
            ["Bearer NEW"]
        )
        for name in extraNames {
            XCTAssertEqual(received?.value(forHTTPHeaderField: name), "NEW", name)
        }
    }

    func testCoordinatorStateTransitions() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig()
        
        var states: [SseState] = []
        try! sse.setup(config: config) { events in
            states.append(contentsOf: events.filter { $0.type == .state }.compactMap { $0.state })
        }
        
        XCTAssertEqual(try! sse.getState(), .idle)
        
        try! sse.start()
        sse.flush()
        
        XCTAssertEqual(states.last, .connecting)
        
        let dummyResponse = HTTPURLResponse(url: URL(string: TEST_URL)!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "text/event-stream"])!
        sse.connectionDidOpen(response: dummyResponse, attemptVersion: sse.connectionAttemptVersion)
        sse.flush()
        XCTAssertEqual(states.last, .open)
        
        sse.stop()
        sse.flush()
        XCTAssertEqual(states.last, .closed)
    }

    func testCoordinatorRestartBehavior() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig()
        
        var states: [SseState] = []
        try! sse.setup(config: config) { events in
            states.append(contentsOf: events.filter { $0.type == .state }.compactMap { $0.state })
        }
        
        try! sse.start()
        sse.flush()
        
        let dummyResponse = HTTPURLResponse(url: URL(string: TEST_URL)!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "text/event-stream"])!
        sse.connectionDidOpen(response: dummyResponse, attemptVersion: sse.connectionAttemptVersion)
        sse.flush()
        
        let preRestartVersion = sse.connectionAttemptVersion
        
        sse.restart()
        sse.flush()
        
        XCTAssertGreaterThan(sse.connectionAttemptVersion, preRestartVersion)
        
        XCTAssertEqual(states.last, .reconnecting)
        
        sse.stop()
    }

    func testCoordinatorStaleAttemptVersion() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig()
        
        var messages: [SseEvent] = []
        try! sse.setup(config: config) { events in
            messages.append(contentsOf: events.filter { $0.type == .message })
        }
        
        try! sse.start()
        let currentVersion = sse.connectionAttemptVersion
        
        sse.connectionDidReceiveMessage(eventType: "message", data: "valid", lastEventId: "1", attemptVersion: currentVersion)
        sse.flush()
        XCTAssertEqual(messages.count, 1)
        
        // Verifies events matching outdated attempt versions are dropped to prevent stale data emission.
        sse.connectionDidReceiveMessage(eventType: "message", data: "stale", lastEventId: "2", attemptVersion: currentVersion - 1)
        sse.flush()
        XCTAssertEqual(messages.count, 1, "Stale event should be ignored")
        
        sse.stop()
    }

    func testRetryAfterReconnectionStopsAtMaxAttempts() {
        let dispatcher = MockSseDispatcher()
        dispatcher.executeImmediately = false
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig(maxReconnectAttempts: 1.0)
        
        var emittedEvents: [SseEvent] = []
        try! sse.setup(config: config) { events in
            emittedEvents.append(contentsOf: events)
        }
        dispatcher.executeAllPendingBlocks()
        try! sse.start()
        dispatcher.executeAllPendingBlocks()
        
        let response1 = HTTPURLResponse(
            url: URL(string: config.url)!,
            statusCode: 429,
            httpVersion: "HTTP/1.1",
            headerFields: ["Retry-After": "1"]
        )!
        let error1 = NSError(domain: "NitroSse", code: 429, userInfo: ["response": response1])
        
        // Attempt 1: 429 Retry-After -> schedules 1st reconnect
        let version1 = sse.connectionAttemptVersion
        sse.connectionDidFail(error: error1, attemptVersion: version1)
        dispatcher.executeAllPendingBlocks()
        XCTAssertEqual(try! sse.getState(), .reconnecting)
        
        // Execute delayed reconnect
        dispatcher.executeDelayedBlocks()
        dispatcher.executeAllPendingBlocks()
        
        // Attempt 2: 429 Retry-After (reaches maxReconnectAttempts = 1) -> stops
        let version2 = sse.connectionAttemptVersion
        sse.connectionDidFail(error: error1, attemptVersion: version2)
        dispatcher.executeAllPendingBlocks()
        
        XCTAssertFalse(sse.isActive())
        XCTAssertEqual(try! sse.getState(), .failed)
    }

    /// Runs a MockURLProtocol-backed session and returns the first two requests the coordinator sends.
    /// `action` runs on the test thread once an emitted event satisfies `trigger`; the first response
    /// holds its body for `firstBodyDelay` seconds after the headers so `action` lands before the close.
    /// Waits until the second session has opened and closed, so dispose() cancels no in-flight load.
    private func captureTwoRequests(
        config: SseConfig,
        firstBody: String,
        firstBodyDelay: TimeInterval = 0,
        trigger: @escaping (SseEvent) -> Bool,
        action: (NitroSse) -> Void
    ) -> [URLRequest] {
        let lock = NSLock()
        var requests: [URLRequest] = []
        MockURLProtocol.setHandler { request in
            lock.lock()
            requests.append(request)
            let count = requests.count
            lock.unlock()
            let response = HTTPURLResponse(
                url: request.url!,
                statusCode: 200,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "text/event-stream"]
            )!
            if count == 1 {
                return (response, [firstBody.data(using: .utf8)!], firstBodyDelay)
            }
            return (response, [], 0.0)
        }

        let sse = NitroSse(dispatcher: makeRealDispatcher(), protocolClasses: [MockURLProtocol.self])
        let triggerExp = expectation(description: "trigger event emitted")
        let secondSessionClosedExp = expectation(description: "second session opened and closed")
        var didTrigger = false
        var openCount = 0
        var didCloseSecond = false
        try! sse.setup(config: config.copyWith(batchingIntervalMs: 0.0)) { events in
            lock.lock()
            let fire = !didTrigger && events.contains(where: trigger)
            if fire { didTrigger = true }
            var closedSecond = false
            for event in events where event.type == .state {
                if event.state == .open { openCount += 1 }
                if event.state == .reconnecting && openCount >= 2 && !didCloseSecond {
                    didCloseSecond = true
                    closedSecond = true
                }
            }
            lock.unlock()
            if fire { triggerExp.fulfill() }
            if closedSecond { secondSessionClosedExp.fulfill() }
        }
        try! sse.start()
        wait(for: [triggerExp], timeout: 3.0)
        action(sse)
        wait(for: [secondSessionClosedExp], timeout: 5.0)
        sse.dispose()

        lock.lock()
        defer { lock.unlock() }
        return Array(requests.prefix(2))
    }

    func testSetHeadersReplacesStaticHeadersOnTheNextAttempt() {
        let requests = captureTwoRequests(
            config: createMockConfig().copyWith(
                headers: ["Authorization": "a", "X-Tenant": "t"],
                retryIntervalMs: 10000
            ),
            firstBody: "data: x\n\n",
            trigger: { $0.type == .message }
        ) { sse in
            try! sse.setHeaders(headers: ["X-Tenant": "u"])
            sse.restart()
        }

        XCTAssertEqual(requests.count, 2)
        XCTAssertEqual(requests[0].value(forHTTPHeaderField: "X-Tenant"), "t")
        XCTAssertEqual(requests[1].value(forHTTPHeaderField: "X-Tenant"), "u")
        XCTAssertNil(requests[1].value(forHTTPHeaderField: "Authorization"))
    }

    func testSetHeadersWithAnEmptyObjectClearsStaticHeaders() {
        let requests = captureTwoRequests(
            config: createMockConfig().copyWith(
                headers: ["Authorization": "a", "X-Tenant": "t"],
                retryIntervalMs: 10000
            ),
            firstBody: "data: x\n\n",
            trigger: { $0.type == .message }
        ) { sse in
            try! sse.setHeaders(headers: [:])
            sse.restart()
        }

        XCTAssertEqual(requests.count, 2)
        let next = requests[1]
        XCTAssertEqual(next.value(forHTTPHeaderField: "Accept"), "text/event-stream")
        XCTAssertEqual(next.value(forHTTPHeaderField: "Cache-Control"), "no-cache")
        XCTAssertNil(next.value(forHTTPHeaderField: "Authorization"))
        XCTAssertNil(next.value(forHTTPHeaderField: "X-Tenant"))
        XCTAssertNil(next.value(forHTTPHeaderField: "Last-Event-ID"))
    }

    func testSetHeadersDoesNotChangeLastEventId() {
        let requests = captureTwoRequests(
            config: createMockConfig().copyWith(retryIntervalMs: 10000),
            firstBody: "id: 7\ndata: x\n\n",
            trigger: { $0.type == .message }
        ) { sse in
            try! sse.setHeaders(headers: ["Last-Event-ID": "1"])
            sse.restart()
        }

        XCTAssertEqual(requests.count, 2)
        XCTAssertEqual(requests[1].value(forHTTPHeaderField: "Last-Event-ID"), "7")
    }

    func testSetHeadersAppliesToAutomaticReconnects() {
        // The second request is the one the coordinator issues by itself after the server's clean
        // close: no start()/restart() call from the test.
        let requests = captureTwoRequests(
            config: createMockConfig().copyWith(
                headers: ["Authorization": "a"],
                retryIntervalMs: 100,
                jitterFactor: 0.0
            ),
            firstBody: "data: x\n\n",
            firstBodyDelay: 0.5,
            trigger: { $0.type == .state && $0.state == .open }
        ) { sse in
            try! sse.setHeaders(headers: ["X-Tenant": "u"])
        }

        XCTAssertEqual(requests.count, 2)
        XCTAssertEqual(requests[0].value(forHTTPHeaderField: "Authorization"), "a")
        XCTAssertEqual(requests[1].value(forHTTPHeaderField: "X-Tenant"), "u")
        XCTAssertNil(requests[1].value(forHTTPHeaderField: "Authorization"))
    }

    func testLogicalBytesReceivedAccounting() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig()

        try! sse.setup(config: config) { _ in }
        dispatcher.executeAllPendingBlocks()

        try! sse.start()
        dispatcher.executeAllPendingBlocks()

        let currentVersion = sse.connectionAttemptVersion

        XCTAssertEqual(try! sse.getStats().totalBytesReceived, 0)

        // 1. Push message with data (12 B), id (4 B), type (6 B) -> total 22 B
        sse.connectionDidUpdateLastEventId(id: "id-1", attemptVersion: currentVersion)
        sse.connectionDidReceiveMessage(eventType: "custom", data: "payload-data", lastEventId: "id-1", attemptVersion: currentVersion)
        dispatcher.executeAllPendingBlocks()

        XCTAssertEqual(try! sse.getStats().totalBytesReceived, 22.0)

        // 2. Push default message with LDSwift default eventType="message" and retained lastEventId="id-1"
        // Should NOT add 7 B for "message" and should NOT re-add 4 B for retained "id-1" -> only data (5 B)
        sse.connectionDidReceiveMessage(eventType: "message", data: "hello", lastEventId: "id-1", attemptVersion: currentVersion)
        dispatcher.executeAllPendingBlocks()

        XCTAssertEqual(try! sse.getStats().totalBytesReceived, 27.0)

        // 3. Push message with a newly updated id ("id-2" = 4 B) and default eventType="message" -> 4 B (new id) + 5 B (data) = 9 B
        sse.connectionDidUpdateLastEventId(id: "id-2", attemptVersion: currentVersion)
        sse.connectionDidReceiveMessage(eventType: "message", data: "world", lastEventId: "id-2", attemptVersion: currentVersion)
        dispatcher.executeAllPendingBlocks()

        XCTAssertEqual(try! sse.getStats().totalBytesReceived, 36.0)

        // 4. Push heartbeat comment ("ping" = 4 B)
        sse.connectionDidReceiveComment("ping", attemptVersion: currentVersion)
        dispatcher.executeAllPendingBlocks()

        XCTAssertEqual(try! sse.getStats().totalBytesReceived, 40.0)

        // 5. Push message with empty id ("" = 0 B) resetting lastProcessedId per WHATWG SSE -> only data (5 B)
        sse.connectionDidUpdateLastEventId(id: "", attemptVersion: currentVersion)
        sse.connectionDidReceiveMessage(eventType: "message", data: "reset", lastEventId: nil, attemptVersion: currentVersion)
        dispatcher.executeAllPendingBlocks()

        XCTAssertEqual(try! sse.getStats().totalBytesReceived, 45.0)

        // 6. Push message re-using "id-2" (4 B) after reset -> counts as new id because lastProcessedId was cleared -> 4 B + 5 B = 9 B
        sse.connectionDidUpdateLastEventId(id: "id-2", attemptVersion: currentVersion)
        sse.connectionDidReceiveMessage(eventType: "message", data: "after", lastEventId: "id-2", attemptVersion: currentVersion)
        dispatcher.executeAllPendingBlocks()

        XCTAssertEqual(try! sse.getStats().totalBytesReceived, 54.0)
    }

    func testSetupAgainClearsLastProcessedId() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)

        try! sse.setup(config: createMockConfig()) { _ in }
        dispatcher.executeAllPendingBlocks()
        sse.setLastProcessedId(id: "org-a-42")
        dispatcher.executeAllPendingBlocks()
        XCTAssertEqual(sse.lastProcessedId, "org-a-42")

        try! sse.setup(config: createMockConfig()) { _ in }
        dispatcher.executeAllPendingBlocks()
        XCTAssertNil(sse.lastProcessedId)
    }

    func testSetupAgainAdoptsLastEventIdHeader() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)

        try! sse.setup(config: createMockConfig().copyWith(headers: ["Last-Event-ID": "a-1"])) { _ in }
        dispatcher.executeAllPendingBlocks()
        XCTAssertEqual(sse.lastProcessedId, "a-1")

        try! sse.setup(config: createMockConfig().copyWith(headers: ["last-event-id": "b-7"])) { _ in }
        dispatcher.executeAllPendingBlocks()
        XCTAssertEqual(sse.lastProcessedId, "b-7")
    }

    func testSetupWithEmptyLastEventIdHeaderClearsId() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)

        try! sse.setup(config: createMockConfig().copyWith(headers: ["Last-Event-ID": "a-1"])) { _ in }
        dispatcher.executeAllPendingBlocks()
        XCTAssertEqual(sse.lastProcessedId, "a-1")

        try! sse.setup(config: createMockConfig().copyWith(headers: ["Last-Event-ID": ""])) { _ in }
        dispatcher.executeAllPendingBlocks()
        XCTAssertNil(sse.lastProcessedId)
    }

    func testEmptyIdResetsLastProcessedId() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig()

        try! sse.setup(config: config) { _ in }
        dispatcher.executeAllPendingBlocks()

        try! sse.start()
        dispatcher.executeAllPendingBlocks()

        let currentVersion = sse.connectionAttemptVersion

        // 1. Receive event with id "event-1"
        sse.connectionDidUpdateLastEventId(id: "event-1", attemptVersion: currentVersion)
        sse.connectionDidReceiveMessage(eventType: "message", data: "hello", lastEventId: "event-1", attemptVersion: currentVersion)
        dispatcher.executeAllPendingBlocks()
        XCTAssertEqual(sse.lastProcessedId, "event-1")

        // 2. Receive event with empty id -> resets to nil per WHATWG SSE spec
        sse.connectionDidUpdateLastEventId(id: "", attemptVersion: currentVersion)
        sse.connectionDidReceiveMessage(eventType: "message", data: "world", lastEventId: nil, attemptVersion: currentVersion)
        dispatcher.executeAllPendingBlocks()
        XCTAssertNil(sse.lastProcessedId)

        // 3. Receive event with new id -> sets new id
        sse.connectionDidUpdateLastEventId(id: "event-2", attemptVersion: currentVersion)
        sse.connectionDidReceiveMessage(eventType: "message", data: "foo", lastEventId: "event-2", attemptVersion: currentVersion)
        dispatcher.executeAllPendingBlocks()
        XCTAssertEqual(sse.lastProcessedId, "event-2")
    }

    func testCoordinatorRetriesUpToMaxAuthRetries() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig(maxReconnectAttempts: 10).copyWith(maxAuthRetries: 3)

        let interceptor = { () -> Promise<Promise<Dictionary<String, String>>> in
            return Promise<Promise<Dictionary<String, String>>>.async {
                return Promise<Dictionary<String, String>>.async {
                    return ["Authorization": "Bearer token"]
                }
            }
        }

        try! sse.setup(config: config, onEvent: { _ in }, onBeforeRequest: interceptor)
        dispatcher.executeAllPendingBlocks()

        try! sse.start()
        Thread.sleep(forTimeInterval: 0.05)
        dispatcher.executeAllPendingBlocks()

        let error = NSError(domain: "NitroSse", code: 401, userInfo: nil)

        // 1st error -> Retry 1
        sse.connectionDidFail(error: error, attemptVersion: sse.connectionAttemptVersion)
        dispatcher.executeAllPendingBlocks()
        XCTAssertEqual(try! sse.getState(), .reconnecting)

        // 2nd error -> Retry 2
        sse.connectionDidFail(error: error, attemptVersion: sse.connectionAttemptVersion)
        dispatcher.executeAllPendingBlocks()
        XCTAssertEqual(try! sse.getState(), .reconnecting)

        // 3rd error -> Retry 3 (MUST still be reconnecting because maxAuthRetries=3 allows 3 retries)
        sse.connectionDidFail(error: error, attemptVersion: sse.connectionAttemptVersion)
        dispatcher.executeAllPendingBlocks()
        XCTAssertEqual(try! sse.getState(), .reconnecting)

        // 4th error -> Exceeded 3 retries, now failed
        sse.connectionDidFail(error: error, attemptVersion: sse.connectionAttemptVersion)
        dispatcher.executeAllPendingBlocks()
        XCTAssertEqual(try! sse.getState(), .failed)

        sse.stop()
    }

    func testRestartResetsAuthRetryCounter() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig(maxReconnectAttempts: 10).copyWith(maxAuthRetries: 1)

        let interceptor = { () -> Promise<Promise<Dictionary<String, String>>> in
            return Promise<Promise<Dictionary<String, String>>>.async {
                return Promise<Dictionary<String, String>>.async {
                    return ["Authorization": "Bearer token"]
                }
            }
        }

        try! sse.setup(config: config, onEvent: { _ in }, onBeforeRequest: interceptor)
        dispatcher.executeAllPendingBlocks()
        try! sse.start()
        Thread.sleep(forTimeInterval: 0.05)
        dispatcher.executeAllPendingBlocks()

        let error = NSError(domain: "NitroSse", code: 401, userInfo: nil)

        // Exhaust maxAuthRetries = 1: retry once, then fail.
        sse.connectionDidFail(error: error, attemptVersion: sse.connectionAttemptVersion)
        dispatcher.executeAllPendingBlocks()
        XCTAssertEqual(try! sse.getState(), .reconnecting)
        sse.connectionDidFail(error: error, attemptVersion: sse.connectionAttemptVersion)
        dispatcher.executeAllPendingBlocks()
        XCTAssertEqual(try! sse.getState(), .failed)

        // restart() is an explicit user action and must grant a fresh auth retry budget.
        sse.restart()
        Thread.sleep(forTimeInterval: 0.05)
        dispatcher.executeAllPendingBlocks()

        sse.connectionDidFail(error: error, attemptVersion: sse.connectionAttemptVersion)
        dispatcher.executeAllPendingBlocks()
        XCTAssertEqual(try! sse.getState(), .reconnecting)

        sse.stop()
    }

    func testCoordinatorCapturesBoundedErrorBodyOnFatalError() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig()
        
        var emittedEvents: [SseEvent] = []
        try! sse.setup(config: config) { events in
            emittedEvents.append(contentsOf: events)
        }
        try! sse.start()
        dispatcher.executeAllPendingBlocks()
        
        let error = NSError(domain: "NSURLErrorDomain", code: 400, userInfo: nil)
        let response = HTTPURLResponse(url: URL(string: "http://localhost:33333/events")!, statusCode: 400, httpVersion: "HTTP/1.1", headerFields: nil)
        let jsonErrorBody = "{\"error\":\"invalid_param\",\"field\":\"user_id\"}"
        
        sse.connectionDidFail(error: error, response: response, errorBody: jsonErrorBody, attemptVersion: sse.connectionAttemptVersion)
        dispatcher.executeAllPendingBlocks()
        sse.flush()
        
        XCTAssertFalse(sse.isActive())
        XCTAssertEqual(try! sse.getState(), .failed)
        XCTAssertTrue(emittedEvents.contains {
            $0.type == .error &&
                $0.message == "Fatal Error (400): \(jsonErrorBody)" &&
                $0.data == jsonErrorBody
        })
    }

    func testCoordinatorMasksHtmlErrorBody() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig()
        
        var emittedEvents: [SseEvent] = []
        try! sse.setup(config: config) { events in
            emittedEvents.append(contentsOf: events)
        }
        try! sse.start()
        dispatcher.executeAllPendingBlocks()
        
        let error = NSError(domain: "NSURLErrorDomain", code: 404, userInfo: nil)
        let response = HTTPURLResponse(url: URL(string: "http://localhost:33333/events")!, statusCode: 404, httpVersion: "HTTP/1.1", headerFields: nil)
        let htmlBody = "<html><body><h1>404 Not Found</h1></body></html>"
        
        sse.connectionDidFail(error: error, response: response, errorBody: htmlBody, attemptVersion: sse.connectionAttemptVersion)
        dispatcher.executeAllPendingBlocks()
        sse.flush()
        
        XCTAssertFalse(sse.isActive())
        XCTAssertEqual(try! sse.getState(), .failed)
        XCTAssertTrue(emittedEvents.contains { $0.type == .error && $0.message == "Fatal Error (404): \(htmlBody)" })
    }

    func testCoordinatorStrictContentTypeCaptivePortalFatalNoReconnect() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig()
        
        var emittedEvents: [SseEvent] = []
        try! sse.setup(config: config) { events in
            emittedEvents.append(contentsOf: events)
        }
        try! sse.start()
        dispatcher.executeAllPendingBlocks()
        
        let captivePortalResponse = HTTPURLResponse(
            url: URL(string: "http://localhost:33333/events")!,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "text/html; charset=UTF-8"]
        )
        let error = NSError(
            domain: "NitroSse",
            code: -2001,
            userInfo: [NSLocalizedDescriptionKey: "Invalid Content-Type: expected text/event-stream but received 'text/html'"]
        )
        
        sse.connectionDidFail(error: error, response: captivePortalResponse, errorBody: nil, attemptVersion: sse.connectionAttemptVersion)
        dispatcher.executeAllPendingBlocks()
        sse.flush()
        
        XCTAssertFalse(sse.isActive())
        XCTAssertEqual(try! sse.getState(), .failed)
        XCTAssertTrue(emittedEvents.contains { $0.type == .error && $0.message?.contains("Invalid Content-Type") == true })
    }

    func testCoordinatorPreservesLastEventIdFromIdUpdateWithoutData() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig()
        
        try! sse.setup(config: config) { _ in }
        try! sse.start()
        dispatcher.executeAllPendingBlocks()
        
        // Server sends id: 456 without data field -> connectionDidUpdateLastEventId called
        sse.connectionDidUpdateLastEventId(id: "456", attemptVersion: sse.connectionAttemptVersion)
        dispatcher.executeAllPendingBlocks()
        
        XCTAssertEqual(sse.lastProcessedId, "456", "lastProcessedId must be updated even when no message is dispatched")
        
        // Then empty id clears it
        sse.connectionDidUpdateLastEventId(id: nil, attemptVersion: sse.connectionAttemptVersion)
        dispatcher.executeAllPendingBlocks()
        
        XCTAssertNil(sse.lastProcessedId, "empty id must reset lastProcessedId to nil")
        
        sse.stop()
    }

    func testSetupInitializesLastProcessedIdFromConfigHeaders() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig().copyWith(headers: ["Last-Event-Id": "initial-checkpoint-42"])
        
        try! sse.setup(config: config) { _ in }
        dispatcher.executeAllPendingBlocks()
        
        XCTAssertEqual(sse.lastProcessedId, "initial-checkpoint-42", "setup must extract initial Last-Event-Id from config.headers")
    }

    func testRealParserFlowByteAccountingCountsId() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig()

        try! sse.setup(config: config) { _ in }
        dispatcher.executeAllPendingBlocks()

        try! sse.start()
        dispatcher.executeAllPendingBlocks()

        let currentVersion = sse.connectionAttemptVersion

        // Real parser flow: When parser encounters "id: id-1", it notifies connectionDidUpdateLastEventId:
        sse.connectionDidUpdateLastEventId(id: "id-1", attemptVersion: currentVersion)
        dispatcher.executeAllPendingBlocks()

        // Then on empty line \n\n, parser dispatches the message:
        sse.connectionDidReceiveMessage(eventType: "message", data: "hello", lastEventId: "id-1", attemptVersion: currentVersion)
        dispatcher.executeAllPendingBlocks()

        // Expected: data (5 B) + id (4 B) = 9 B
        XCTAssertEqual(try! sse.getStats().totalBytesReceived, 9.0)
    }

    func testRetryDirectiveUpdatesReconnectIntervalAcrossReconnections() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig().copyWith(retryIntervalMs: 1000)

        try! sse.setup(config: config) { _ in }
        dispatcher.executeAllPendingBlocks()

        try! sse.start()
        dispatcher.executeAllPendingBlocks()

        let currentVersion = sse.connectionAttemptVersion

        // Server sends retry: 5000
        sse.connectionDidReceiveRetry(retryMs: 5000, attemptVersion: currentVersion)
        dispatcher.executeAllPendingBlocks()

        let strategyMirror = Mirror(reflecting: sse)
        if let strat = strategyMirror.children.first(where: { $0.label == "reconnectStrategy" })?.value as? SseReconnectStrategy {
            let innerMirror = Mirror(reflecting: strat)
            let interval = innerMirror.children.first(where: { $0.label == "retryInterval" })?.value as? Double
            XCTAssertEqual(interval, 5.0)
        }
    }

    func testNegativeAndExtremeRetryAfterIsBounded() {
        // WHATWG / RFC 7231: Retry-After delta-seconds must be a 1*DIGIT sequence. Negative and float values are invalid and ignored.
        let invalidHeaders = ["-100", "-1", "1.5", "1e3", "abc", "+10"]
        for headerVal in invalidHeaders {
            let resp = HTTPURLResponse(url: URL(string: "http://localhost:33333/events")!, statusCode: 429, httpVersion: "HTTP/1.1", headerFields: ["Retry-After": headerVal])!
            let extracted = SseReconnectStrategy.extractRetryAfterSeconds(from: resp)
            XCTAssertNil(extracted, "Invalid Retry-After '\(headerVal)' must be ignored (return nil)")
        }
        
        let validHeaders = [("45", 45.0), ("0", 0.0), ("120", 120.0)]
        for (headerVal, expected) in validHeaders {
            let resp = HTTPURLResponse(url: URL(string: "http://localhost:33333/events")!, statusCode: 429, httpVersion: "HTTP/1.1", headerFields: ["Retry-After": headerVal])!
            let extracted = SseReconnectStrategy.extractRetryAfterSeconds(from: resp)
            XCTAssertEqual(extracted, expected, "Valid integer Retry-After '\(headerVal)' must parse correctly")
        }
    }

    func testParserResourceLimitViolationIsFatalNoReconnect() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig()

        try! sse.setup(config: config) { _ in }
        dispatcher.executeAllPendingBlocks()

        try! sse.start()
        dispatcher.executeAllPendingBlocks()

        let error = NSError(domain: "NitroSse", code: -2002, userInfo: [NSLocalizedDescriptionKey: "SSE line exceeded maximum limit"])
        sse.connectionDidFail(error: error, response: nil, errorBody: nil, attemptVersion: sse.connectionAttemptVersion)
        dispatcher.executeAllPendingBlocks()

        XCTAssertEqual(try! sse.getState(), .failed, "Resource limit violation -2002 must be fatal (.failed) rather than entering .reconnecting")
    }

    func testTransportTimeoutAfter200ResponseDoesNotOverwriteWithStatusCode200() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig()

        var capturedEvents: [SseEvent] = []
        try! sse.setup(config: config) { events in
            capturedEvents.append(contentsOf: events)
        }
        dispatcher.executeAllPendingBlocks()

        try! sse.start()
        dispatcher.executeAllPendingBlocks()

        let currentVersion = sse.connectionAttemptVersion

        // Stream opens with HTTP 200 OK
        let response = HTTPURLResponse(
            url: URL(string: TEST_URL)!,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "text/event-stream"]
        )!
        sse.connectionDidOpen(response: response, attemptVersion: currentVersion)
        dispatcher.executeAllPendingBlocks()

        // Stream later times out with NSURLErrorTimedOut (-1001), passing the existing HTTP 200 response
        let timeoutError = NSError(
            domain: NSURLErrorDomain,
            code: NSURLErrorTimedOut,
            userInfo: [NSLocalizedDescriptionKey: "The request timed out."]
        )
        sse.connectionDidFail(error: timeoutError, response: response, errorBody: nil, attemptVersion: currentVersion)
        sse.flush()
        dispatcher.executeAllPendingBlocks()

        let errorEvent = capturedEvents.first(where: { $0.type == .error })
        XCTAssertNotNil(errorEvent, "Error event must be emitted on transport timeout")
        XCTAssertNil(errorEvent?.statusCode, "Transport error must carry neither the HTTP 200 status nor its own code")
    }

    func testParserFailureAfter200ResponsePreservesParserErrorCode() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig()

        var capturedEvents: [SseEvent] = []
        try! sse.setup(config: config) { events in
            capturedEvents.append(contentsOf: events)
        }
        dispatcher.executeAllPendingBlocks()

        try! sse.start()
        dispatcher.executeAllPendingBlocks()

        let currentVersion = sse.connectionAttemptVersion

        // Stream opens with HTTP 200 OK
        let response = HTTPURLResponse(
            url: URL(string: TEST_URL)!,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "text/event-stream"]
        )!
        sse.connectionDidOpen(response: response, attemptVersion: currentVersion)
        dispatcher.executeAllPendingBlocks()

        // Parser fails with line length limit exceeded (-2002), passing the 200 response
        let parserError = NSError(
            domain: "NitroSse",
            code: -2002,
            userInfo: [NSLocalizedDescriptionKey: "SSE line exceeded maximum limit"]
        )
        sse.connectionDidFail(error: parserError, response: response, errorBody: nil, attemptVersion: currentVersion)
        sse.flush()
        dispatcher.executeAllPendingBlocks()

        let errorEvent = capturedEvents.first(where: { $0.type == .error })
        XCTAssertNotNil(errorEvent, "Error event must be emitted on parser failure")
        XCTAssertNil(errorEvent?.statusCode, "Parser error must carry neither the HTTP 200 status nor its own code")
        XCTAssertEqual(try! sse.getStats().lastErrorCode, "NitroSse(-2002)", "Parser error code must be preserved in stats")
        XCTAssertEqual(try! sse.getState(), .failed, "Parser resource limit violation must be fatal (.failed)")
    }

    func testRetryDirectivePersistsAndGovernsReconnectDelay() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig().copyWith(batchingIntervalMs: 0.0, retryIntervalMs: 1000, jitterFactor: 0.0)

        try! sse.setup(config: config) { _ in }
        dispatcher.executeAllPendingBlocks()

        try! sse.start()
        dispatcher.executeAllPendingBlocks()

        let currentVersion = sse.connectionAttemptVersion

        // Server sends retry: 5000
        sse.connectionDidReceiveRetry(retryMs: 5000, attemptVersion: currentVersion)
        dispatcher.executeAllPendingBlocks()

        // Clear pre-existing timers (such as connectionTimeout timer)
        dispatcher.pendingDelayedBlocks.removeAll()

        // Connection drops with a transport error
        let transportError = NSError(domain: NSURLErrorDomain, code: NSURLErrorNetworkConnectionLost, userInfo: nil)
        sse.connectionDidFail(error: transportError, response: nil, errorBody: nil, attemptVersion: currentVersion)
        dispatcher.executeAllPendingBlocks()

        // Verify sse entered .reconnecting state
        XCTAssertEqual(try! sse.getState(), .reconnecting)

        // Verify dispatcher scheduled a reconnect delay of 5.0 seconds (5000 ms)
        let reconnectBlock = dispatcher.pendingDelayedBlocks.first(where: { $0.delay >= 1.0 })
        XCTAssertNotNil(reconnectBlock, "A reconnect timer block must be scheduled")
        XCTAssertEqual(reconnectBlock?.delay, 5.0, "Subsequent reconnect must use the updated 5000ms retry interval")

        // Execute the delayed block to verify reconnect execution (stays .reconnecting until open)
        dispatcher.executeDelayedBlocks()
        dispatcher.executeAllPendingBlocks()
        XCTAssertEqual(try! sse.getState(), .reconnecting)
    }

    func testComprehensiveMetricsTracking() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig().copyWith(batchingIntervalMs: 0.0)

        try! sse.setup(config: config) { _ in }
        dispatcher.executeAllPendingBlocks()

        let initialStats = try! sse.getStats()
        XCTAssertEqual(initialStats.rawBytesReceived, 0.0)
        XCTAssertEqual(initialStats.totalBytesReceived, 0.0)
        XCTAssertEqual(initialStats.chunksReceived, 0.0)
        XCTAssertEqual(initialStats.totalEventsReceived, 0.0)
        XCTAssertEqual(initialStats.commentsReceived, 0.0)
        XCTAssertEqual(initialStats.linesParsed, 0.0)
        XCTAssertEqual(initialStats.parseErrors, 0.0)
        XCTAssertEqual(initialStats.connectionAttempts, 0.0)
        XCTAssertEqual(initialStats.reconnectCount, 0.0)
        XCTAssertNil(initialStats.connectedAt)
        XCTAssertNil(initialStats.lastStatusCode)
        XCTAssertNil(initialStats.serverRetryDelayMs)
        XCTAssertNil(initialStats.timeToFirstByteMs)
        XCTAssertNil(initialStats.disconnectReason)

        try! sse.start()
        dispatcher.executeAllPendingBlocks()

        let currentVersion = sse.connectionAttemptVersion
        var stats = try! sse.getStats()
        XCTAssertEqual(stats.connectionAttempts, 1.0)

        // 1. Connection DidOpen
        let response = HTTPURLResponse(url: URL(string: TEST_URL)!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "text/event-stream"])!
        sse.connectionDidOpen(response: response, attemptVersion: currentVersion)
        dispatcher.executeAllPendingBlocks()

        stats = try! sse.getStats()
        XCTAssertEqual(stats.lastStatusCode, 200.0)
        XCTAssertNotNil(stats.connectedAt)

        // 2. Data chunk received
        sse.connectionDidReceiveDataChunk(rawWireBytes: 128, decompressedBytes: 128, attemptVersion: currentVersion)
        dispatcher.executeAllPendingBlocks()

        stats = try! sse.getStats()
        XCTAssertEqual(stats.chunksReceived, 1.0)
        XCTAssertEqual(stats.rawBytesReceived, 128.0)
        XCTAssertEqual(stats.decompressedBytesReceived, 128.0)
        XCTAssertNotNil(stats.timeToFirstByteMs)

        // 3. Lines parsed
        sse.connectionDidParseLines(count: 4, attemptVersion: currentVersion)
        dispatcher.executeAllPendingBlocks()

        stats = try! sse.getStats()
        XCTAssertEqual(stats.linesParsed, 4.0)

        // 4. Message received
        sse.connectionDidReceiveMessage(eventType: "message", data: "Hello World", lastEventId: "evt-1", attemptVersion: currentVersion)
        dispatcher.executeAllPendingBlocks()

        stats = try! sse.getStats()
        XCTAssertEqual(stats.totalEventsReceived, 1.0)
        XCTAssertNotNil(stats.lastEventTime)
        XCTAssertGreaterThan(stats.totalBytesReceived, 0.0)

        // 5. Comment received
        sse.connectionDidReceiveComment("keepalive", attemptVersion: currentVersion)
        dispatcher.executeAllPendingBlocks()

        stats = try! sse.getStats()
        XCTAssertEqual(stats.commentsReceived, 1.0)
        XCTAssertNotNil(stats.lastHeartbeatTime)
        XCTAssertGreaterThanOrEqual(stats.maxEventGapMs, 0.0)

        // 6. Retry delay received
        sse.connectionDidReceiveRetry(retryMs: 5000, attemptVersion: currentVersion)
        dispatcher.executeAllPendingBlocks()

        stats = try! sse.getStats()
        XCTAssertEqual(stats.serverRetryDelayMs, 5000.0)

        // 7. Parse error
        sse.connectionDidEncounterParseError(attemptVersion: currentVersion)
        dispatcher.executeAllPendingBlocks()

        stats = try! sse.getStats()
        XCTAssertEqual(stats.parseErrors, 1.0)
        XCTAssertEqual(stats.disconnectReason, .parserError)

        // 8. Buffer flush
        sse.flush()
        dispatcher.executeAllPendingBlocks()

        stats = try! sse.getStats()
        XCTAssertGreaterThan(stats.bufferFlushCount, 0.0)

        // 9. Stop by user
        sse.stop()
        dispatcher.executeAllPendingBlocks()

        stats = try! sse.getStats()
        XCTAssertEqual(stats.disconnectReason, .userStop)
        XCTAssertNil(stats.connectedAt)
    }

    func testDisconnectReasonsMetrics() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig().copyWith(batchingIntervalMs: 0.0, retryIntervalMs: 1000, jitterFactor: 0.0)

        try! sse.setup(config: config) { _ in }
        dispatcher.executeAllPendingBlocks()

        // 1. Server Error (500)
        try! sse.start()
        dispatcher.executeAllPendingBlocks()
        var version = sse.connectionAttemptVersion
        let resp500 = HTTPURLResponse(url: URL(string: TEST_URL)!, statusCode: 500, httpVersion: nil, headerFields: [:])!
        sse.connectionDidFail(error: NSError(domain: "HTTP", code: 500, userInfo: nil), response: resp500, errorBody: "Internal Server Error", attemptVersion: version)
        dispatcher.executeAllPendingBlocks()

        var stats = try! sse.getStats()
        XCTAssertEqual(stats.disconnectReason, .serverError)
        XCTAssertEqual(stats.lastStatusCode, 500.0)
        XCTAssertNotNil(stats.lastErrorTime)
        XCTAssertNotNil(stats.lastReconnectDelayMs)

        // 2. Timeout
        try! sse.start()
        dispatcher.executeAllPendingBlocks()
        version = sse.connectionAttemptVersion
        let timeoutErr = NSError(domain: NSURLErrorDomain, code: NSURLErrorTimedOut, userInfo: nil)
        sse.connectionDidFail(error: timeoutErr, response: nil, errorBody: nil, attemptVersion: version)
        dispatcher.executeAllPendingBlocks()

        stats = try! sse.getStats()
        XCTAssertEqual(stats.disconnectReason, .timeout)

        // 3. Network Error
        try! sse.start()
        dispatcher.executeAllPendingBlocks()
        version = sse.connectionAttemptVersion
        let netErr = NSError(domain: NSURLErrorDomain, code: NSURLErrorNetworkConnectionLost, userInfo: nil)
        sse.connectionDidFail(error: netErr, response: nil, errorBody: nil, attemptVersion: version)
        dispatcher.executeAllPendingBlocks()

        stats = try! sse.getStats()
        XCTAssertEqual(stats.disconnectReason, .networkError)

        // 4. Reconnect count increments when moving from reconnecting to open
        XCTAssertEqual(try! sse.getState(), .reconnecting)
        let reconnectVersion = sse.connectionAttemptVersion
        let resp200 = HTTPURLResponse(url: URL(string: TEST_URL)!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "text/event-stream"])!
        sse.connectionDidOpen(response: resp200, attemptVersion: reconnectVersion)
        dispatcher.executeAllPendingBlocks()

        stats = try! sse.getStats()
        XCTAssertEqual(stats.reconnectCount, 1.0)
        XCTAssertEqual(try! sse.getState(), .open)

        sse.stop()
        dispatcher.executeAllPendingBlocks()
    }

    func testParserLimitDisconnectReasonNotOverwrittenByResponse() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig().copyWith(batchingIntervalMs: 0.0)

        try! sse.setup(config: config) { _ in }
        dispatcher.executeAllPendingBlocks()

        try! sse.start()
        dispatcher.executeAllPendingBlocks()
        let version = sse.connectionAttemptVersion

        // Simulate parser error followed by connectionDidFail with HTTP 200 response
        sse.connectionDidEncounterParseError(attemptVersion: version)
        let resp200 = HTTPURLResponse(url: URL(string: TEST_URL)!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "text/html"])!
        let parseError = NSError(domain: "NitroSse", code: -2001, userInfo: [NSLocalizedDescriptionKey: "Invalid Content-Type"])
        sse.connectionDidFail(error: parseError, response: resp200, errorBody: nil, attemptVersion: version)
        dispatcher.executeAllPendingBlocks()

        let stats = try! sse.getStats()
        XCTAssertEqual(stats.disconnectReason, .parserError, "Parse error must retain .parserError even when response is non-nil")
        XCTAssertEqual(try! sse.getState(), .failed)
    }

    func testPriorParseErrorDoesNotAffectLaterConnections() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig().copyWith(batchingIntervalMs: 0.0, retryIntervalMs: 1000, jitterFactor: 0.0)

        try! sse.setup(config: config) { _ in }
        dispatcher.executeAllPendingBlocks()

        try! sse.start()
        dispatcher.executeAllPendingBlocks()
        var version = sse.connectionAttemptVersion

        // Attempt 1: Encounter parse error and fail
        sse.connectionDidEncounterParseError(attemptVersion: version)
        sse.connectionDidFail(error: NSError(domain: "NitroSse", code: -2002, userInfo: nil), response: nil, errorBody: nil, attemptVersion: version)
        dispatcher.executeAllPendingBlocks()

        var stats = try! sse.getStats()
        XCTAssertEqual(stats.disconnectReason, .parserError)

        // Attempt 2: Start new connection (resets per-attempt parse error flag)
        try! sse.start()
        dispatcher.executeAllPendingBlocks()
        version = sse.connectionAttemptVersion

        // Attempt 2 fails with network error
        let netErr = NSError(domain: NSURLErrorDomain, code: NSURLErrorNetworkConnectionLost, userInfo: nil)
        sse.connectionDidFail(error: netErr, response: nil, errorBody: nil, attemptVersion: version)
        dispatcher.executeAllPendingBlocks()

        stats = try! sse.getStats()
        XCTAssertEqual(stats.disconnectReason, .networkError, "Later connection must not retain previous .parserError")

        // Attempt 3: 200 OK response followed by timeout should classify as .timeout, not .serverError
        try! sse.start()
        dispatcher.executeAllPendingBlocks()
        version = sse.connectionAttemptVersion

        let resp200 = HTTPURLResponse(url: URL(string: TEST_URL)!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "text/event-stream"])!
        let timeoutErr = NSError(domain: NSURLErrorDomain, code: NSURLErrorTimedOut, userInfo: nil)
        sse.connectionDidFail(error: timeoutErr, response: resp200, errorBody: nil, attemptVersion: version)
        dispatcher.executeAllPendingBlocks()

        stats = try! sse.getStats()
        XCTAssertEqual(stats.disconnectReason, .timeout, "HTTP 200 response with timeout must classify as .timeout, not .serverError")

        // Attempt 4: Unknown error should classify as .networkError without retaining prior .timeout
        try! sse.start()
        dispatcher.executeAllPendingBlocks()
        version = sse.connectionAttemptVersion

        let unknownErr = NSError(domain: "CustomDomain", code: 9999, userInfo: nil)
        sse.connectionDidFail(error: unknownErr, response: nil, errorBody: nil, attemptVersion: version)
        dispatcher.executeAllPendingBlocks()

        stats = try! sse.getStats()
        XCTAssertEqual(stats.disconnectReason, .networkError, "Unknown error must classify as .networkError without retaining prior reason")
    }

    func testRawBytesAccumulatesAcrossReconnections() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig().copyWith(batchingIntervalMs: 0.0, retryIntervalMs: 1000, jitterFactor: 0.0)

        try! sse.setup(config: config) { _ in }
        dispatcher.executeAllPendingBlocks()

        try! sse.start()
        dispatcher.executeAllPendingBlocks()
        var version = sse.connectionAttemptVersion

        // Attempt 1 receives 150 bytes, then fails
        sse.connectionDidReceiveDataChunk(rawWireBytes: 150, decompressedBytes: nil, attemptVersion: version)
        sse.connectionDidFail(error: NSError(domain: "HTTP", code: 500, userInfo: nil), response: nil, errorBody: nil, attemptVersion: version)
        dispatcher.executeAllPendingBlocks()

        var stats = try! sse.getStats()
        XCTAssertEqual(stats.rawBytesReceived, 150.0)

        // Attempt 2 reconnects, receives 200 bytes
        version = sse.connectionAttemptVersion
        sse.connectionDidReceiveDataChunk(rawWireBytes: 200, decompressedBytes: nil, attemptVersion: version)
        dispatcher.executeAllPendingBlocks()

        stats = try! sse.getStats()
        XCTAssertEqual(stats.rawBytesReceived, 350.0, "rawBytesReceived must accumulate across reconnections")
    }

    func testInterceptorErrorsStopAfterMaxAuthRetries() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig().copyWith(batchingIntervalMs: 0.0, retryIntervalMs: 1000, jitterFactor: 0.0, maxAuthRetries: 2)

        var callCount = 0
        let interceptor: () -> Promise<Promise<Dictionary<String, String>>> = {
            callCount += 1
            return Promise.rejected(withError: NSError(domain: "Auth", code: -1, userInfo: [NSLocalizedDescriptionKey: "Token refresh failed"]))
        }

        try! sse.setup(config: config, onEvent: { _ in }, onBeforeRequest: interceptor)
        dispatcher.executeAllPendingBlocks()

        try! sse.start()
        // Execute backoff retry cycles
        for _ in 0..<5 {
            dispatcher.executeAllPendingBlocks()
            dispatcher.executeDelayedBlocks()
        }

        let state = try! sse.getState()
        XCTAssertEqual(state, .failed, "Should stop permanently after exceeding maxAuthRetries")
        XCTAssertLessThanOrEqual(callCount, 3)
    }

    func testNetworkInterfaceChangeIsDebounced() {
        let dispatcher = MockSseDispatcher()
        dispatcher.executeImmediately = false
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig().copyWith(batchingIntervalMs: 0.0)
        try! sse.setup(config: config, onEvent: { _ in })
        dispatcher.executeAllPendingBlocks()
        try! sse.start()
        dispatcher.executeAllPendingBlocks()
        
        let initialVersion = sse.connectionAttemptVersion
        
        // Rapid flapping: 3 interface changes within debounce window
        sse.handleNetworkChange(isSatisfied: true, interfaceChanged: true)
        sse.handleNetworkChange(isSatisfied: true, interfaceChanged: true)
        sse.handleNetworkChange(isSatisfied: true, interfaceChanged: true)
        
        // Before executing delayed debounce block, version must NOT have changed
        XCTAssertEqual(sse.connectionAttemptVersion, initialVersion, "Debounce should prevent immediate restart")
        
        // Execute delayed blocks (debounce fires)
        dispatcher.executeDelayedBlocks()
        dispatcher.executeAllPendingBlocks()
        
        // Exactly one restart should have occurred
        XCTAssertEqual(sse.connectionAttemptVersion, initialVersion + 1, "Exactly one debounced restart should execute")
        sse.stop()
    }

    func testNetworkLossCancelsPendingDebouncedRestart() {
        let dispatcher = MockSseDispatcher()
        dispatcher.executeImmediately = false
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig().copyWith(batchingIntervalMs: 0.0)
        try! sse.setup(config: config, onEvent: { _ in })
        dispatcher.executeAllPendingBlocks()
        try! sse.start()
        dispatcher.executeAllPendingBlocks()
        
        let initialVersion = sse.connectionAttemptVersion
        
        // Trigger interface change
        sse.handleNetworkChange(isSatisfied: true, interfaceChanged: true)
        
        // Before debounce fires, network is lost
        sse.handleNetworkChange(isSatisfied: false, interfaceChanged: false)
        let lostVersion = sse.connectionAttemptVersion
        
        // Execute any delayed blocks
        dispatcher.executeDelayedBlocks()
        dispatcher.executeAllPendingBlocks()
        
        // The debounced restart must have been cancelled; stream remains paused
        let state = try! sse.getState()
        XCTAssertEqual(state, .paused)
        XCTAssertEqual(sse.connectionAttemptVersion, lostVersion, "Debounced restart must be cancelled on network loss")
        sse.stop()
    }

    func testSanitizedURLRequestConstruction() {
        let url = URL(string: "https://example.com/stream")!
        let config = createMockConfig().copyWith(
            headers: [
                "Accept-Encoding": "gzip",
                "Last-Event-Id": "forged-id",
                "Authorization": "Bearer token123"
            ]
        )
        let request = SseConnectionHandler.createRequest(url: url, config: config, lastProcessedId: "valid-id")
        
        XCTAssertEqual(request.value(forHTTPHeaderField: "Accept"), "text/event-stream")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Cache-Control"), "no-cache")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Last-Event-ID"), "valid-id")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer token123")
        XCTAssertNil(request.value(forHTTPHeaderField: "Accept-Encoding"), "Accept-Encoding must be stripped to prevent raw compression leaks")
    }

    func testInterceptorResolveAfterTimeoutFiredIsBlockedByTimeoutCancellableGuard() {
        let dispatcher = MockSseDispatcher()
        dispatcher.executeImmediately = false
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig().copyWith(
            batchingIntervalMs: 0.0,
            connectionTimeoutMs: 5000,
            retryIntervalMs: 10000,
            jitterFactor: 0.0
        )

        let outerPromise = Promise<Promise<Dictionary<String, String>>>()
        let innerPromise = Promise<Dictionary<String, String>>()
        let interceptor = { () -> Promise<Promise<Dictionary<String, String>>> in
            return outerPromise
        }

        var emittedEvents: [SseEvent] = []
        try! sse.setup(config: config, onEvent: { events in
            emittedEvents.append(contentsOf: events)
        }, onBeforeRequest: interceptor)
        dispatcher.executeAllPendingBlocks()

        try! sse.start()
        dispatcher.executeAllPendingBlocks()

        let initialVersion = sse.connectionAttemptVersion
        XCTAssertEqual(initialVersion, 1)
        XCTAssertEqual(try! sse.getStats().connectionAttempts, 0)

        // Fire the 5.0s interceptor timeout block; scheduleAutomaticReconnect schedules a 10.0s reconnect block without running it.
        dispatcher.executeDelayedBlocks()
        dispatcher.executeAllPendingBlocks()

        XCTAssertEqual(try! sse.getState(), .reconnecting)
        XCTAssertEqual(sse.connectionAttemptVersion, initialVersion + 1)
        XCTAssertTrue(
            emittedEvents.contains { $0.type == .error && $0.message?.contains("onBeforeRequest interceptor timed out") == true },
            "Timeout error event should be emitted"
        )

        // Resolve the pending interceptor promise after timeout has already fired.
        outerPromise.resolve(withResult: innerPromise)
        innerPromise.resolve(withResult: ["Authorization": "Bearer late-token"])
        dispatcher.executeAllPendingBlocks()

        XCTAssertEqual(try! sse.getStats().connectionAttempts, 0, "Late interceptor resolution after timeout must not establish a connection")
        XCTAssertEqual(try! sse.getState(), .reconnecting)

        sse.stop()
        dispatcher.executeAllPendingBlocks()
    }

    func testInterceptorStopMidwayBlocksLateResolution() {
        let dispatcher = MockSseDispatcher()
        dispatcher.executeImmediately = false
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig().copyWith(batchingIntervalMs: 0.0)

        let outerPromise = Promise<Promise<Dictionary<String, String>>>()
        let innerPromise = Promise<Dictionary<String, String>>()
        let interceptor = { () -> Promise<Promise<Dictionary<String, String>>> in
            return outerPromise
        }

        try! sse.setup(config: config, onEvent: { _ in }, onBeforeRequest: interceptor)
        dispatcher.executeAllPendingBlocks()

        try! sse.start()
        dispatcher.executeAllPendingBlocks()

        XCTAssertTrue(sse.isActive())
        XCTAssertEqual(try! sse.getStats().connectionAttempts, 0)

        // Stop midway before interceptor settles.
        sse.stop()
        dispatcher.executeAllPendingBlocks()

        XCTAssertFalse(sse.isActive())
        XCTAssertEqual(try! sse.getState(), .closed)

        // Resolve the pending interceptor promise after stop().
        outerPromise.resolve(withResult: innerPromise)
        innerPromise.resolve(withResult: ["Authorization": "Bearer after-stop"])
        dispatcher.executeAllPendingBlocks()
        dispatcher.executeDelayedBlocks()

        XCTAssertEqual(try! sse.getStats().connectionAttempts, 0, "Interceptor resolution after stop() must not establish a connection")
        XCTAssertFalse(sse.isActive())
        XCTAssertEqual(try! sse.getState(), .closed)
    }

    func testCoordinatorPreservesErrorBodyDataOnHttp403WithoutInterceptor() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig().copyWith(batchingIntervalMs: 0.0)

        var emittedEvents: [SseEvent] = []
        try! sse.setup(config: config) { events in
            emittedEvents.append(contentsOf: events)
        }
        try! sse.start()
        dispatcher.executeAllPendingBlocks()

        let error = NSError(domain: "NitroSse", code: 403, userInfo: nil)
        let response = HTTPURLResponse(
            url: URL(string: TEST_URL)!,
            statusCode: 403,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"]
        )
        let jsonErrorBody = "{\"code\":\"input_rejected\",\"message\":\"输入包含违规内容\",\"risk\":100}"

        sse.connectionDidFail(
            error: error,
            response: response,
            errorBody: jsonErrorBody,
            attemptVersion: sse.connectionAttemptVersion
        )
        dispatcher.executeAllPendingBlocks()
        sse.flush()

        XCTAssertFalse(sse.isActive())
        XCTAssertEqual(try! sse.getState(), .failed)
        XCTAssertEqual(emittedEvents.map { $0.type }, [.state, .error, .state])
        let errorEvent = emittedEvents.first { $0.type == .error }
        XCTAssertNotNil(errorEvent)
        XCTAssertEqual(errorEvent?.statusCode, 403)
        XCTAssertEqual(errorEvent?.message, "Auth Error (403) - No interceptor provided. Stopping.")
        XCTAssertEqual(errorEvent?.data, jsonErrorBody)
    }

    func testCoordinatorPreservesErrorBodyDataOnHttp403AuthRetryAndLimitReached() {
        let jsonErrorBody = "{\"code\":\"forbidden\",\"message\":\"访问受限\"}"
        var authHeadersReceived: [String] = []
        MockURLProtocol.setHandler { request in
            authHeadersReceived.append(request.value(forHTTPHeaderField: "Authorization") ?? "")
            let response = HTTPURLResponse(
                url: request.url!,
                statusCode: 403,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "application/json"]
            )!
            return (response, [jsonErrorBody.data(using: .utf8)!], 0.0)
        }

        let sse = NitroSse(dispatcher: makeRealDispatcher(), protocolClasses: [MockURLProtocol.self])
        let config = createMockConfig().copyWith(
            batchingIntervalMs: 0.0,
            retryIntervalMs: 1000.0,
            jitterFactor: 0.0,
            maxAuthRetries: 1
        )
        var interceptorCallCount = 0
        let interceptor = { () -> Promise<Promise<Dictionary<String, String>>> in
            interceptorCallCount += 1
            let idx = interceptorCallCount
            return Promise<Promise<Dictionary<String, String>>>.async {
                return Promise<Dictionary<String, String>>.async { ["Authorization": "Bearer fresh-\(idx)"] }
            }
        }

        let failedExp = expectation(description: "Auth retries exhaust via real backoff and interceptor")
        var emittedEvents: [SseEvent] = []
        var didFulfill = false
        let lock = NSLock()
        try! sse.setup(config: config, onEvent: { events in
            lock.lock()
            emittedEvents.append(contentsOf: events)
            let shouldFulfill = !didFulfill && emittedEvents.contains { $0.type == .state && $0.state == .failed }
            if shouldFulfill { didFulfill = true }
            lock.unlock()
            if shouldFulfill {
                failedExp.fulfill()
            }
        }, onBeforeRequest: interceptor)
        try! sse.start()

        wait(for: [failedExp], timeout: 5.0)
        XCTAssertEqual(try! sse.getState(), .failed)
        XCTAssertEqual(authHeadersReceived, ["Bearer fresh-1", "Bearer fresh-2"])

        let errorEvents = emittedEvents.filter { $0.type == .error }
        XCTAssertEqual(errorEvents.count, 2)
        XCTAssertEqual(errorEvents[0].statusCode, 403)
        XCTAssertEqual(errorEvents[0].message, "Auth Error (403) - Retry 1/1. Refreshing token...")
        XCTAssertEqual(errorEvents[0].data, jsonErrorBody)
        XCTAssertEqual(errorEvents[1].statusCode, 403)
        XCTAssertEqual(errorEvents[1].message, "Auth Error (403) - Retry limit reached (1). Stopping.")
        XCTAssertEqual(errorEvents[1].data, jsonErrorBody)
        sse.dispose()
    }

    func testCoordinatorPreservesErrorBodyDataMessagesRetryAndOrderAcrossStatuses() {
        let dispatcher = MockSseDispatcher()
        dispatcher.executeImmediately = true
        let sse = NitroSse(dispatcher: dispatcher)
        let config = createMockConfig(maxReconnectAttempts: 10).copyWith(batchingIntervalMs: 0.0)
        let interceptor = { () -> Promise<Promise<Dictionary<String, String>>> in
            return Promise<Promise<Dictionary<String, String>>>.async {
                return Promise<Dictionary<String, String>>.async { ["Authorization": "Bearer ok"] }
            }
        }

        var emittedEvents: [SseEvent] = []
        try! sse.setup(config: config, onEvent: { events in
            emittedEvents.append(contentsOf: events)
        }, onBeforeRequest: interceptor)
        try! sse.start()
        dispatcher.executeAllPendingBlocks()

        // 1. 401 Auth Retry
        let resp401 = HTTPURLResponse(url: URL(string: TEST_URL)!, statusCode: 401, httpVersion: "HTTP/1.1", headerFields: nil)
        sse.connectionDidFail(error: NSError(domain: "NitroSse", code: 401), response: resp401, errorBody: "{\"error\":\"unauth\"}", attemptVersion: sse.connectionAttemptVersion)

        // 2. 408 Request Timeout
        let resp408 = HTTPURLResponse(url: URL(string: TEST_URL)!, statusCode: 408, httpVersion: "HTTP/1.1", headerFields: nil)
        sse.connectionDidFail(error: NSError(domain: "NitroSse", code: 408, userInfo: [NSLocalizedDescriptionKey: "HTTP 408"]), response: resp408, errorBody: "timeout-body", attemptVersion: sse.connectionAttemptVersion)

        // 3. 429 with Retry-After
        let resp429Ra = HTTPURLResponse(url: URL(string: TEST_URL)!, statusCode: 429, httpVersion: "HTTP/1.1", headerFields: ["Retry-After": "2"])
        sse.connectionDidFail(error: NSError(domain: "NitroSse", code: 429), response: resp429Ra, errorBody: "{\"error\":\"retry_after\"}", attemptVersion: sse.connectionAttemptVersion)
        let delayAfter429 = try! sse.getStats().lastReconnectDelayMs ?? 0

        // 4. 429 without Retry-After
        let resp429 = HTTPURLResponse(url: URL(string: TEST_URL)!, statusCode: 429, httpVersion: "HTTP/1.1", headerFields: nil)
        sse.connectionDidFail(error: NSError(domain: "NitroSse", code: 429), response: resp429, errorBody: "{\"error\":\"rate_limit\"}", attemptVersion: sse.connectionAttemptVersion)

        // 5. 500 Server Error
        let resp500 = HTTPURLResponse(url: URL(string: TEST_URL)!, statusCode: 500, httpVersion: "HTTP/1.1", headerFields: nil)
        sse.connectionDidFail(error: NSError(domain: "NitroSse", code: 500), response: resp500, errorBody: "Gateway Down", attemptVersion: sse.connectionAttemptVersion)

        // 6. 503 with Retry-After
        let resp503Ra = HTTPURLResponse(url: URL(string: TEST_URL)!, statusCode: 503, httpVersion: "HTTP/1.1", headerFields: ["Retry-After": "3"])
        sse.connectionDidFail(error: NSError(domain: "NitroSse", code: 503), response: resp503Ra, errorBody: "<html>maintenance</html>", attemptVersion: sse.connectionAttemptVersion)

        // 7. 503 without Retry-After
        let resp503 = HTTPURLResponse(url: URL(string: TEST_URL)!, statusCode: 503, httpVersion: "HTTP/1.1", headerFields: nil)
        sse.connectionDidFail(error: NSError(domain: "NitroSse", code: 503), response: resp503, errorBody: "Overloaded", attemptVersion: sse.connectionAttemptVersion)

        // 8. Empty error body normalizes to nil
        let resp403Empty = HTTPURLResponse(url: URL(string: TEST_URL)!, statusCode: 403, httpVersion: "HTTP/1.1", headerFields: nil)
        sse.connectionDidFail(error: NSError(domain: "NitroSse", code: 403), response: resp403Empty, errorBody: "", attemptVersion: sse.connectionAttemptVersion)
        sse.flush()

        let errorEvents = emittedEvents.filter { $0.type == .error }
        XCTAssertEqual(errorEvents.count, 8)

        XCTAssertEqual(errorEvents[0].statusCode, 401)
        XCTAssertEqual(errorEvents[0].message, "Auth Error (401) - Retry 1/3. Refreshing token...")
        XCTAssertEqual(errorEvents[0].data, "{\"error\":\"unauth\"}")

        XCTAssertEqual(errorEvents[1].statusCode, 408)
        XCTAssertEqual(errorEvents[1].message, "HTTP 408")
        XCTAssertEqual(errorEvents[1].data, "timeout-body")

        XCTAssertEqual(errorEvents[2].statusCode, 429)
        XCTAssertGreaterThanOrEqual(errorEvents[2].retry ?? 0, 2500)
        XCTAssertLessThanOrEqual(errorEvents[2].retry ?? 0, 3500)
        XCTAssertEqual(errorEvents[2].retry ?? 0, delayAfter429, accuracy: 0.01)
        XCTAssertTrue(errorEvents[2].message?.hasPrefix("Retry-After received:") == true)
        XCTAssertEqual(errorEvents[2].data, "{\"error\":\"retry_after\"}")

        XCTAssertEqual(errorEvents[3].statusCode, 429)
        XCTAssertEqual(errorEvents[3].message, "Rate Limited (429). Retrying with backoff...")
        XCTAssertEqual(errorEvents[3].data, "{\"error\":\"rate_limit\"}")

        XCTAssertEqual(errorEvents[4].statusCode, 500)
        XCTAssertEqual(errorEvents[4].message, "Server Error (500): Gateway Down")
        XCTAssertEqual(errorEvents[4].data, "Gateway Down")

        XCTAssertEqual(errorEvents[5].statusCode, 503)
        XCTAssertGreaterThanOrEqual(errorEvents[5].retry ?? 0, 3500)
        XCTAssertLessThanOrEqual(errorEvents[5].retry ?? 0, 4500)
        XCTAssertEqual(errorEvents[5].data, "<html>maintenance</html>")

        XCTAssertEqual(errorEvents[6].statusCode, 503)
        XCTAssertEqual(errorEvents[6].message, "Server Error (503): Overloaded")
        XCTAssertEqual(errorEvents[6].data, "Overloaded")

        XCTAssertEqual(errorEvents[7].statusCode, 403)
        XCTAssertNil(errorEvents[7].data)

        sse.stop()
    }

    func testEndToEndMockURLProtocolHttp403Utf8JsonAndAuthRecoveryAndStopMidBody() {
        // 1. E2E: HTTP 403 UTF-8 JSON without interceptor reaches JS callback
        let json403 = "{\"code\":\"input_rejected\",\"message\":\"输入包含违规内容\",\"risk\":100}"
        MockURLProtocol.setHandler { request in
            let resp = HTTPURLResponse(
                url: request.url!,
                statusCode: 403,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "application/json"]
            )!
            return (resp, [json403.data(using: .utf8)!], 0.0)
        }

        let sse1 = NitroSse(dispatcher: makeRealDispatcher(), protocolClasses: [MockURLProtocol.self])
        var events1: [SseEvent] = []
        let failExp1 = expectation(description: "E2E 403 fails")
        var didFulfill1 = false
        let lock1 = NSLock()
        try! sse1.setup(config: createMockConfig().copyWith(batchingIntervalMs: 0.0)) { events in
            lock1.lock()
            events1.append(contentsOf: events)
            let done = !didFulfill1 && events1.contains { $0.type == .state && $0.state == .failed }
            if done { didFulfill1 = true }
            lock1.unlock()
            if done { failExp1.fulfill() }
        }
        try! sse1.start()
        wait(for: [failExp1], timeout: 3.0)
        XCTAssertEqual(events1.map { $0.type }, [.state, .error, .state])
        let err1 = events1.first { $0.type == .error }
        XCTAssertEqual(err1?.statusCode, 403)
        XCTAssertEqual(err1?.message, "Auth Error (403) - No interceptor provided. Stopping.")
        XCTAssertEqual(err1?.data, json403)
        sse1.dispose()

        // 2. E2E: 403 -> interceptor refreshes token -> 200 stream opens -> consecutiveAuthErrors resets
        let expiredBody = "{\"code\":\"token_expired\"}"
        var attempt = 0
        var authHeaders: [String] = []
        MockURLProtocol.setHandler { request in
            attempt += 1
            authHeaders.append(request.value(forHTTPHeaderField: "Authorization") ?? "")
            if attempt == 1 || attempt >= 3 {
                let resp = HTTPURLResponse(
                    url: request.url!,
                    statusCode: 403,
                    httpVersion: "HTTP/1.1",
                    headerFields: ["Content-Type": "application/json"]
                )!
                return (resp, [expiredBody.data(using: .utf8)!], 0.0)
            }
            let resp200 = HTTPURLResponse(
                url: request.url!,
                statusCode: 200,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "text/event-stream"]
            )!
            return (resp200, ["data: recovered\n\n".data(using: .utf8)!], 0.0)
        }

        let sse2 = NitroSse(dispatcher: makeRealDispatcher(), protocolClasses: [MockURLProtocol.self])
        var events2: [SseEvent] = []
        let second403Exp = expectation(description: "Recovered then hit 403 again starting at Retry 1/1")
        var didFulfill2 = false
        let lock2 = NSLock()
        var tokenIdx = 0
        let interceptor = { () -> Promise<Promise<Dictionary<String, String>>> in
            tokenIdx += 1
            let idx = tokenIdx
            return Promise<Promise<Dictionary<String, String>>>.async {
                return Promise<Dictionary<String, String>>.async { ["Authorization": "Bearer token-\(idx)"] }
            }
        }
        try! sse2.setup(
            config: createMockConfig(maxReconnectAttempts: 5).copyWith(
                batchingIntervalMs: 0.0,
                retryIntervalMs: 1000.0,
                jitterFactor: 0.0,
                maxAuthRetries: 1
            ),
            onEvent: { events in
                lock2.lock()
                events2.append(contentsOf: events)
                let errorCount = events2.filter { $0.type == .error }.count
                let shouldFulfill = !didFulfill2 && errorCount >= 2
                if shouldFulfill { didFulfill2 = true }
                lock2.unlock()
                if shouldFulfill {
                    second403Exp.fulfill()
                }
            },
            onBeforeRequest: interceptor
        )
        try! sse2.start()
        wait(for: [second403Exp], timeout: 5.0)

        XCTAssertEqual(authHeaders.prefix(2), ["Bearer token-1", "Bearer token-2"])
        XCTAssertTrue(events2.contains { $0.type == .open })
        XCTAssertEqual(events2.first { $0.type == .message }?.data, "recovered")
        let errs2 = events2.filter { $0.type == .error }
        XCTAssertEqual(errs2[0].message, "Auth Error (403) - Retry 1/1. Refreshing token...")
        XCTAssertEqual(errs2[0].data, expiredBody)
        XCTAssertEqual(errs2[1].message, "Auth Error (403) - Retry 1/1. Refreshing token...")
        XCTAssertEqual(errs2[1].data, expiredBody)
        sse2.dispose()

        // 3. E2E: stop() mid-read of delayed 403 response suppresses error event
        MockURLProtocol.setHandler { request in
            let resp = HTTPURLResponse(
                url: request.url!,
                statusCode: 403,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "application/json"]
            )!
            return (resp, ["{\"partial\":1}".data(using: .utf8)!], 0.5)
        }
        let sse3 = NitroSse(dispatcher: makeRealDispatcher(), protocolClasses: [MockURLProtocol.self])
        var events3: [SseEvent] = []
        let lock3 = NSLock()
        try! sse3.setup(config: createMockConfig().copyWith(batchingIntervalMs: 0.0)) { events in
            lock3.lock()
            events3.append(contentsOf: events)
            lock3.unlock()
        }
        try! sse3.start()
        Thread.sleep(forTimeInterval: 0.05)
        sse3.stop()
        Thread.sleep(forTimeInterval: 0.1)
        XCTAssertEqual(try! sse3.getState(), .closed)
        lock3.lock()
        let hadError3 = events3.contains { $0.type == .error }
        lock3.unlock()
        XCTAssertFalse(hadError3)
        sse3.dispose()
    }

    // MARK: - Backoff reset

    private enum SessionTraffic {
        case none
        case comment
        case message
        case retry(Int64)
    }

    /// Runs `rounds` sessions (open, `traffic`, clean close) through direct delegate calls and returns the
    /// reconnect delay in ms after each. The dispatcher only queues async work, and the queue is never
    /// drained while the client runs, so callbacks of the underlying URLSession cannot interfere.
    private func reconnectDelays(
        _ traffic: SessionTraffic,
        minStableConnectionMs: Double = 60000,
        maxReconnectAttempts: Double = -1,
        maxRetryIntervalMs: Double = 30000,
        rounds: Int = 3,
        afterRounds: (NitroSse, () -> Void) -> Void = { _, _ in }
    ) -> [Double?] {
        let dispatcher = MockSseDispatcher()
        dispatcher.executeImmediately = false
        let sse = NitroSse(dispatcher: dispatcher, protocolClasses: [InertURLProtocol.self])
        let config = createMockConfig(maxReconnectAttempts: maxReconnectAttempts).copyWith(
            batchingIntervalMs: 0,
            retryIntervalMs: 1000,
            maxRetryIntervalMs: maxRetryIntervalMs,
            minStableConnectionMs: minStableConnectionMs
        )
        var errors: [String?] = []
        try! sse.setup(config: config) { events in
            errors.append(contentsOf: events.filter { $0.type == .error }.map { $0.message })
        }
        dispatcher.executeAllPendingBlocks()
        try! sse.start()

        let response = HTTPURLResponse(
            url: URL(string: TEST_URL)!,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "text/event-stream"]
        )!
        let runSession = {
            // Drop the connection timer so only the reconnect remains scheduled after the close.
            dispatcher.pendingDelayedBlocks.removeAll()
            let version = sse.connectionAttemptVersion
            sse.connectionDidOpen(response: response, attemptVersion: version)
            switch traffic {
            case .none:
                break
            case .comment:
                sse.connectionDidReceiveComment("ok", attemptVersion: version)
            case .message:
                sse.connectionDidReceiveMessage(eventType: nil, data: "hi", lastEventId: nil, attemptVersion: version)
            case .retry(let retryMs):
                sse.connectionDidReceiveRetry(retryMs: retryMs, attemptVersion: version)
            }
            sse.connectionDidClose(attemptVersion: version)
        }

        var delays: [Double?] = []
        for _ in 0..<rounds {
            runSession()
            XCTAssertEqual(try! sse.getState(), .reconnecting)
            XCTAssertEqual(dispatcher.pendingDelayedBlocks.count, 1)
            delays.append(try! sse.getStats().lastReconnectDelayMs)
            dispatcher.executeDelayedBlocks()
            XCTAssertEqual(try! sse.getState(), .reconnecting)
        }
        XCTAssertEqual(errors, [])
        afterRounds(sse, runSession)
        if maxReconnectAttempts >= 0 {
            XCTAssertEqual(errors, ["Max reconnection attempts reached (\(Int(maxReconnectAttempts)))."])
        }

        sse.stop()
        dispatcher.executeAllPendingBlocks()
        sse.dispose()
        return delays
    }

    func testEmptySessionsBackOffExponentially() {
        XCTAssertEqual(reconnectDelays(.none), [1000, 2000, 4000])
    }

    func testCommentOnlySessionsDoNotResetBackoff() {
        XCTAssertEqual(reconnectDelays(.comment), [1000, 2000, 4000])
    }

    func testADataEventResetsBackoff() {
        XCTAssertEqual(reconnectDelays(.message), [1000, 1000, 1000])
    }

    func testMinStableConnectionMs0RestoresResetOnOpen() {
        XCTAssertEqual(reconnectDelays(.none, minStableConnectionMs: 0), [1000, 1000, 1000])
    }

    func testEmptySessionsCountTowardMaxReconnectAttempts() {
        _ = reconnectDelays(.none, maxReconnectAttempts: 3) { sse, runSession in
            runSession() // 4th close
            XCTAssertEqual(try! sse.getState(), .failed)
        }
    }

    func testEmptySessionsBackOffFromServerRetryUpToMaxRetryIntervalMs() {
        XCTAssertEqual(reconnectDelays(.retry(5000), maxRetryIntervalMs: 12000), [5000, 10000, 12000])
    }

    // MARK: - Event reasons

    /// Records lifecycle events as `state:connecting`, `open`, `error(http_error)`, ... The dispatcher only
    /// queues async work, so callbacks of the underlying URLSession run only when a test drains the queue.
    private final class ReasonHarness {
        let dispatcher = MockSseDispatcher()
        let sse: NitroSse
        private(set) var trace: [String] = []
        private(set) var events: [SseEvent] = []
        var errors: [SseEvent] { return events.filter { $0.type == .error } }

        init(config: SseConfig, onBeforeRequest: (() -> Promise<Promise<[String: String]>>)? = nil) {
            dispatcher.executeImmediately = false
            sse = NitroSse(dispatcher: dispatcher, protocolClasses: [InertURLProtocol.self])
            try! sse.setup(config: config, onEvent: { [weak self] events in
                self?.record(events)
            }, onBeforeRequest: onBeforeRequest)
            dispatcher.executeAllPendingBlocks()
        }

        private func record(_ events: [SseEvent]) {
            self.events.append(contentsOf: events)
            for event in events where event.type != .message && event.type != .heartbeat {
                let state = event.state.map { ":\($0.stringValue)" } ?? ""
                let reason = event.reason.map { "(\($0.stringValue))" } ?? ""
                trace.append("\(event.type.stringValue)\(state)\(reason)")
            }
        }

        func clearTrace() {
            trace.removeAll()
        }

        /// The transport of the attempt in progress, if any.
        var eventSource: SseEventSource? {
            let stored = Mirror(reflecting: sse).children.first { $0.label == "eventSource" }?.value
            return stored.flatMap { Mirror(reflecting: $0).children.first?.value } as? SseEventSource
        }

        func isStopped(_ eventSource: SseEventSource) -> Bool {
            return Mirror(reflecting: eventSource).children.first { $0.label == "isCancelled" }?.value as? Bool ?? false
        }

        func open() {
            let response = HTTPURLResponse(
                url: URL(string: "http://localhost:33333/events")!,
                statusCode: 200,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "text/event-stream"]
            )!
            sse.connectionDidOpen(response: response, attemptVersion: sse.connectionAttemptVersion)
        }

        func fail(status: Int) {
            let response = HTTPURLResponse(
                url: URL(string: "http://localhost:33333/events")!,
                statusCode: status,
                httpVersion: "HTTP/1.1",
                headerFields: nil
            )!
            fail(NSError(domain: "NitroSse", code: status, userInfo: nil), response: response)
        }

        func fail(_ error: NSError, response: HTTPURLResponse? = nil) {
            sse.connectionDidFail(
                error: error,
                response: response,
                errorBody: nil,
                attemptVersion: sse.connectionAttemptVersion
            )
        }

        func finish() {
            sse.stop()
            dispatcher.executeAllPendingBlocks()
            sse.dispose()
        }
    }

    private func reasonConfig(maxReconnectAttempts: Double = -1, maxAuthRetries: Double = 3) -> SseConfig {
        return createMockConfig(maxReconnectAttempts: maxReconnectAttempts)
            .copyWith(batchingIntervalMs: 0, retryIntervalMs: 1000, maxAuthRetries: maxAuthRetries)
    }

    func testReadTimeoutReportsReadTimeoutAndNeverEmitsStale() {
        let harness = ReasonHarness(config: reasonConfig())
        try! harness.sse.start()
        harness.open()
        harness.fail(NSError(domain: NSURLErrorDomain, code: NSURLErrorTimedOut, userInfo: nil))

        XCTAssertEqual(harness.trace, [
            "state:connecting",
            "state:open",
            "open",
            "error(read_timeout)",
            "state:reconnecting(read_timeout)"
        ])
        harness.finish()
    }

    func testConnectTimeoutReportsConnectTimeout() {
        let harness = ReasonHarness(config: reasonConfig())
        try! harness.sse.start()
        // Fires the connection timer of the real event source.
        harness.dispatcher.executeDelayedBlocks()

        XCTAssertEqual(harness.trace, [
            "state:connecting",
            "error(connect_timeout)",
            "state:reconnecting(connect_timeout)"
        ])
        harness.finish()
    }

    func testConnectTimeoutAfterAnEarlierOpenSessionReportsConnectTimeout() {
        let harness = ReasonHarness(config: reasonConfig())
        try! harness.sse.start()
        harness.open()
        harness.dispatcher.pendingDelayedBlocks.removeAll()
        harness.fail(NSError(domain: NSURLErrorDomain, code: NSURLErrorTimedOut, userInfo: nil))
        harness.dispatcher.executeDelayedBlocks() // reconnect
        harness.clearTrace()
        harness.fail(NSError(domain: NSURLErrorDomain, code: NSURLErrorTimedOut, userInfo: nil))

        XCTAssertEqual(harness.trace, ["error(connect_timeout)", "state:reconnecting(connect_timeout)"])
        harness.finish()
    }

    func testCleanCloseReportsServerClosedWithoutAnErrorEvent() {
        let harness = ReasonHarness(config: reasonConfig())
        try! harness.sse.start()
        harness.open()
        harness.sse.connectionDidClose(attemptVersion: harness.sse.connectionAttemptVersion)

        XCTAssertEqual(harness.trace, [
            "state:connecting",
            "state:open",
            "open",
            "state:reconnecting(server_closed)"
        ])
        harness.finish()
    }

    func testFatal404ReportsHttpErrorOnErrorAndFailed() {
        let harness = ReasonHarness(config: reasonConfig())
        try! harness.sse.start()
        harness.fail(status: 404)

        XCTAssertEqual(harness.trace, ["state:connecting", "error(http_error)", "state:failed(http_error)"])
        harness.finish()
    }

    func testAuthLimitReportsAuthLimit() {
        let harness = ReasonHarness(config: reasonConfig(maxAuthRetries: 1), onBeforeRequest: {
            Promise.resolved(withResult: Promise.resolved(withResult: [:]))
        })
        try! harness.sse.start()
        harness.dispatcher.executeAllPendingBlocks() // interceptor result
        harness.dispatcher.pendingDelayedBlocks.removeAll()
        harness.fail(status: 401)
        harness.dispatcher.executeDelayedBlocks() // reconnect
        harness.dispatcher.executeAllPendingBlocks() // interceptor result
        harness.fail(status: 401)

        XCTAssertEqual(harness.trace, [
            "state:connecting",
            "error(auth_error)",
            "state:reconnecting(auth_error)",
            "error(auth_limit)",
            "state:failed(auth_limit)"
        ])
        harness.finish()
    }

    func testRestartCarriesNoReason() {
        let harness = ReasonHarness(config: reasonConfig())
        try! harness.sse.start()
        harness.open()
        harness.clearTrace()
        harness.sse.restart()

        XCTAssertEqual(harness.trace, ["state:reconnecting"])
        harness.finish()
    }

    func testReasonFollowsTheLatestFailureWhileReconnecting() {
        let harness = ReasonHarness(config: reasonConfig())
        try! harness.sse.start()
        harness.dispatcher.pendingDelayedBlocks.removeAll()
        harness.fail(status: 503)
        harness.dispatcher.executeDelayedBlocks() // reconnect
        harness.fail(NSError(domain: NSURLErrorDomain, code: NSURLErrorNetworkConnectionLost, userInfo: nil))

        XCTAssertEqual(harness.trace, [
            "state:connecting",
            "error(http_error)",
            "state:reconnecting(http_error)",
            "error(network_error)",
            "state:reconnecting(network_error)"
        ])
        harness.finish()
    }

    func testInterceptorFailureUpdatesTheReasonWhileReconnecting() {
        var calls = 0
        let harness = ReasonHarness(config: reasonConfig(), onBeforeRequest: {
            calls += 1
            return calls == 1
                ? Promise.resolved(withResult: Promise.resolved(withResult: [:]))
                : Promise.rejected(withError: NSError(domain: "Auth", code: -1, userInfo: nil))
        })
        try! harness.sse.start()
        harness.dispatcher.executeAllPendingBlocks() // interceptor result
        harness.dispatcher.pendingDelayedBlocks.removeAll()
        harness.fail(status: 503)
        harness.dispatcher.executeDelayedBlocks() // reconnect
        harness.dispatcher.executeAllPendingBlocks() // interceptor failure

        // `connecting` is only reported once the interceptor has resolved.
        XCTAssertEqual(harness.trace, [
            "state:connecting",
            "error(http_error)",
            "state:reconnecting(http_error)",
            "error(interceptor_error)",
            "state:reconnecting(interceptor_error)"
        ])
        harness.finish()
    }

    func testRepeatedFailuresWithTheSameReasonDoNotRepeatReconnecting() {
        let connectionLost = NSError(domain: NSURLErrorDomain, code: NSURLErrorNetworkConnectionLost, userInfo: nil)
        let harness = ReasonHarness(config: reasonConfig())
        try! harness.sse.start()
        harness.dispatcher.pendingDelayedBlocks.removeAll()
        harness.fail(connectionLost)
        harness.dispatcher.executeDelayedBlocks() // reconnect
        harness.fail(connectionLost)

        XCTAssertEqual(harness.trace, [
            "state:connecting",
            "error(network_error)",
            "state:reconnecting(network_error)",
            "error(network_error)"
        ])
        harness.finish()
    }

    func testRestartWhileReconnectingLetsTheSameReasonBeReportedAgain() {
        let connectionLost = NSError(domain: NSURLErrorDomain, code: NSURLErrorNetworkConnectionLost, userInfo: nil)
        let harness = ReasonHarness(config: reasonConfig())
        try! harness.sse.start()
        harness.fail(connectionLost)
        XCTAssertEqual(harness.trace, [
            "state:connecting",
            "error(network_error)",
            "state:reconnecting(network_error)"
        ])

        harness.clearTrace()
        harness.dispatcher.executeAllPendingBlocks()
        harness.sse.restart()
        harness.dispatcher.executeAllPendingBlocks()
        harness.fail(connectionLost)
        XCTAssertEqual(harness.trace, [
            "error(network_error)",
            "state:reconnecting(network_error)"
        ])
        harness.finish()
    }

    /// iOS only: an interceptor failure ends the attempt before `connecting`, so the state stays `reconnecting`.
    func testRestartWhileReconnectingLetsTheSameInterceptorReasonBeReportedAgain() {
        let harness = ReasonHarness(config: reasonConfig(), onBeforeRequest: {
            Promise.rejected(withError: NSError(domain: "Auth", code: -1, userInfo: nil))
        })
        try! harness.sse.start()
        harness.dispatcher.executeAllPendingBlocks()
        XCTAssertEqual(harness.trace, [
            "state:connecting",
            "error(interceptor_error)",
            "state:reconnecting(interceptor_error)"
        ])

        harness.clearTrace()
        harness.sse.restart()
        harness.dispatcher.executeAllPendingBlocks()
        XCTAssertEqual(harness.trace, ["error(interceptor_error)", "state:reconnecting(interceptor_error)"])
        harness.finish()
    }

    /// `start()` while reconnecting retries at once: an attempt already in flight must not keep running beside it.
    func testRetryNowStopsTheReconnectAttemptInFlight() {
        let harness = ReasonHarness(config: reasonConfig())
        try! harness.sse.start()
        harness.dispatcher.pendingDelayedBlocks.removeAll()
        harness.fail(status: 503)
        harness.dispatcher.executeDelayedBlocks() // reconnect attempt, now in flight
        guard let attemptInFlight = harness.eventSource else {
            return XCTFail("The reconnect attempt should have a transport")
        }
        XCTAssertEqual(try! harness.sse.getState(), .reconnecting)
        XCTAssertFalse(harness.isStopped(attemptInFlight))

        try! harness.sse.start()
        harness.dispatcher.executeAllPendingBlocks()

        XCTAssertTrue(harness.isStopped(attemptInFlight))
        XCTAssertFalse(harness.eventSource === attemptInFlight)
        harness.finish()
    }

    func testMaxReconnectAttemptsReportsMaxReconnectAttempts() {
        let harness = ReasonHarness(config: reasonConfig(maxReconnectAttempts: 0))
        try! harness.sse.start()
        harness.fail(status: 500)

        XCTAssertEqual(harness.trace, [
            "state:connecting",
            "error(http_error)",
            "error(max_reconnect_attempts)",
            "state:failed(max_reconnect_attempts)"
        ])
        harness.finish()
    }

    func testInterceptorFailuresReportInterceptorErrorThenAuthLimit() {
        let harness = ReasonHarness(config: reasonConfig(maxAuthRetries: 1), onBeforeRequest: {
            Promise.rejected(withError: NSError(domain: "Auth", code: -1, userInfo: nil))
        })
        try! harness.sse.start()
        harness.dispatcher.executeAllPendingBlocks()
        harness.dispatcher.executeDelayedBlocks() // reconnect
        harness.dispatcher.executeAllPendingBlocks()

        XCTAssertEqual(harness.trace, [
            "state:connecting",
            "error(interceptor_error)",
            "state:reconnecting(interceptor_error)",
            "error(auth_limit)",
            "state:failed(auth_limit)"
        ])
        harness.finish()
    }

    func testUnsupportedUrlReportsInvalidConfig() {
        let harness = ReasonHarness(config: reasonConfig().copyWith(url: "ftp://localhost/events"))
        try! harness.sse.start()

        XCTAssertEqual(harness.trace, ["state:connecting", "error(invalid_config)", "state:failed(invalid_config)"])
        harness.finish()
    }

    /// An error the client raises itself has no transport code: stats record its `reason` (same on Web and Android).
    func testStatsRecordTheReasonOfErrorsTheClientRaisesItself() {
        let interceptor = ReasonHarness(config: reasonConfig(maxAuthRetries: 1), onBeforeRequest: {
            Promise.rejected(withError: NSError(domain: "Auth", code: -1, userInfo: nil))
        })
        try! interceptor.sse.start()
        interceptor.dispatcher.executeAllPendingBlocks()
        XCTAssertEqual(try! interceptor.sse.getStats().lastErrorCode, "interceptor_error")
        XCTAssertNotNil(try! interceptor.sse.getStats().lastErrorTime)
        interceptor.dispatcher.executeDelayedBlocks() // reconnect
        interceptor.dispatcher.executeAllPendingBlocks()
        XCTAssertEqual(try! interceptor.sse.getStats().lastErrorCode, "auth_limit")
        interceptor.finish()

        let invalidUrl = ReasonHarness(config: reasonConfig().copyWith(url: "ftp://localhost/events"))
        try! invalidUrl.sse.start()
        XCTAssertEqual(try! invalidUrl.sse.getStats().lastErrorCode, "invalid_config")
        invalidUrl.finish()

        let exhausted = ReasonHarness(config: reasonConfig(maxReconnectAttempts: 0))
        try! exhausted.sse.start()
        exhausted.fail(status: 500)
        XCTAssertEqual(try! exhausted.sse.getStats().lastErrorCode, "max_reconnect_attempts")
        exhausted.finish()
    }

    // MARK: - statusCode

    func testMessageEventsCarryNoStatusCode() {
        let harness = ReasonHarness(config: reasonConfig())
        try! harness.sse.start()
        harness.open()
        harness.sse.connectionDidReceiveMessage(
            eventType: nil,
            data: "hi",
            lastEventId: nil,
            attemptVersion: harness.sse.connectionAttemptVersion
        )

        let messages = harness.events.filter { $0.type == .message }
        XCTAssertEqual(messages.map { $0.data }, ["hi"])
        XCTAssertNil(messages.first?.statusCode)
        harness.finish()
    }

    func testErrorsWithoutAnHttpResponseCarryNoStatusCode() {
        // onBeforeRequest rejects: first a retry, then the auth limit.
        let rejecting = ReasonHarness(config: reasonConfig(maxAuthRetries: 1), onBeforeRequest: {
            Promise.rejected(withError: NSError(domain: "Auth", code: -1, userInfo: nil))
        })
        try! rejecting.sse.start()
        rejecting.dispatcher.executeAllPendingBlocks()
        rejecting.dispatcher.executeDelayedBlocks() // reconnect
        rejecting.dispatcher.executeAllPendingBlocks()
        XCTAssertEqual(rejecting.errors.map { $0.reason }, [.interceptorError, .authLimit])
        XCTAssertEqual(rejecting.errors.map { $0.statusCode }, [nil, nil])
        rejecting.finish()

        let invalidUrl = ReasonHarness(config: reasonConfig().copyWith(url: "ftp://localhost/events"))
        try! invalidUrl.sse.start()
        XCTAssertEqual(invalidUrl.errors.map { $0.reason }, [.invalidConfig])
        XCTAssertEqual(invalidUrl.errors.map { $0.statusCode }, [nil])
        invalidUrl.finish()
    }

    func testHttpErrorsKeepTheirStatusCode() {
        let harness = ReasonHarness(config: reasonConfig())
        try! harness.sse.start()
        harness.fail(status: 404)

        XCTAssertEqual(harness.errors.map { $0.statusCode }, [404])
        harness.finish()
    }

    func testInvalidContentTypeKeepsTheResponseStatusCode() {
        let harness = ReasonHarness(config: reasonConfig())
        try! harness.sse.start()
        let response = HTTPURLResponse(
            url: URL(string: TEST_URL)!,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "text/plain"]
        )!
        harness.fail(NSError(domain: "NitroSse", code: -2001, userInfo: nil), response: response)

        XCTAssertEqual(harness.errors.map { $0.reason }, [.invalidResponse])
        XCTAssertEqual(harness.errors.map { $0.statusCode }, [200])
        harness.finish()
    }

    /// CFNetwork numbers some transport errors like HTTP statuses, e.g. 310 = HTTPS proxy connection failure.
    func testTransportErrorsCarryNoStatusCode() {
        let harness = ReasonHarness(config: reasonConfig())
        try! harness.sse.start()
        harness.fail(NSError(domain: kCFErrorDomainCFNetwork as String, code: 310, userInfo: nil))

        XCTAssertEqual(harness.errors.map { $0.reason }, [.networkError])
        XCTAssertEqual(harness.errors.map { $0.statusCode }, [nil])
        XCTAssertEqual(try! harness.sse.getStats().lastErrorCode, "kCFErrorDomainCFNetwork(310)")
        harness.finish()
    }

    func testRestartIncrementsReconnectCountOnOpen() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        try! sse.setup(config: createMockConfig()) { _ in }
        dispatcher.executeAllPendingBlocks()

        let response = HTTPURLResponse(
            url: URL(string: TEST_URL)!,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "text/event-stream"]
        )!

        try! sse.start()
        dispatcher.executeAllPendingBlocks()
        sse.connectionDidOpen(response: response, attemptVersion: sse.connectionAttemptVersion)
        dispatcher.executeAllPendingBlocks()
        XCTAssertEqual(try! sse.getStats().reconnectCount, 0.0)

        sse.restart()
        dispatcher.executeAllPendingBlocks()
        XCTAssertEqual(try! sse.getState(), .reconnecting)

        sse.connectionDidOpen(response: response, attemptVersion: sse.connectionAttemptVersion)
        dispatcher.executeAllPendingBlocks()
        XCTAssertEqual(try! sse.getStats().reconnectCount, 1.0)
        sse.dispose()
    }

    func testSetLastProcessedIdEmptyStringClearsId() {
        let dispatcher = MockSseDispatcher()
        let sse = NitroSse(dispatcher: dispatcher)
        try! sse.setup(config: createMockConfig().copyWith(headers: ["Last-Event-ID": "42"])) { _ in }
        dispatcher.executeAllPendingBlocks()
        XCTAssertEqual(sse.lastProcessedId, "42")

        sse.setLastProcessedId(id: "")
        dispatcher.executeAllPendingBlocks()
        XCTAssertNil(sse.lastProcessedId)
        sse.dispose()
    }
}
