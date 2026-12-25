import XCTest
@testable import NitroSse

final class SseConnectionHandlerTests: XCTestCase {
    private let TEST_URL = "http://localhost:33333/events"
    
    override func tearDown() {
        MockURLProtocol.reset()
        super.tearDown()
    }
    
    private func createTestConfig(
        url: String = "http://localhost:33333/events",
        method: HttpMethod = .get,
        headers: [String: String] = [:],
        body: String? = nil
    ) -> SseConfig {
        return SseConfig(
            url: url,
            method: method,
            headers: headers,
            body: body,
            backgroundExecution: false,
            batchingIntervalMs: 0,
            maxBufferSize: 1000,
            connectionTimeoutMs: 5000,
            readTimeoutMs: 60000,
            retryIntervalMs: 1000,
            maxRetryIntervalMs: 30000,
            jitterFactor: 0.0,
            maxReconnectAttempts: nil,
            maxAuthRetries: 3,
            monitorNetwork: false,
            minStableConnectionMs: nil
        )
    }
    
    private class TestDelegate: SseConnectionDelegate {
        var didOpenCalled = false
        var openedResponse: HTTPURLResponse?
        var didCloseCalled = false
        var didFailCalled = false
        var failedError: Error?
        var failedResponse: HTTPURLResponse?
        var failedErrorBody: String?
        var receivedMessages: [(type: String?, data: String, lastEventId: String?)] = []
        var receivedComments: [String] = []
        var receivedRetries: [Int64] = []
        var updatedLastEventIds: [String?] = []
        
        var onOpen: (() -> Void)?
        var onFail: (() -> Void)?
        var onClose: (() -> Void)?
        var onMessage: (() -> Void)?
        var onUpdateLastEventId: (() -> Void)?
        
        func connectionDidOpen(response: HTTPURLResponse, attemptVersion: Int) {
            didOpenCalled = true
            openedResponse = response
            onOpen?()
        }
        
        func connectionDidClose(attemptVersion: Int) {
            didCloseCalled = true
            onClose?()
        }
        
        func connectionDidReceiveMessage(eventType: String?, data: String, lastEventId: String?, attemptVersion: Int) {
            receivedMessages.append((type: eventType, data: data, lastEventId: lastEventId))
            onMessage?()
        }
        
        func connectionDidReceiveComment(_ comment: String, attemptVersion: Int) {
            receivedComments.append(comment)
        }
        
        func connectionDidReceiveRetry(retryMs: Int64, attemptVersion: Int) {
            receivedRetries.append(retryMs)
        }
        
        func connectionDidUpdateLastEventId(id: String?, attemptVersion: Int) {
            updatedLastEventIds.append(id)
            onUpdateLastEventId?()
        }
        
        func connectionDidFail(error: Error, response: HTTPURLResponse?, errorBody: String?, attemptVersion: Int) {
            didFailCalled = true
            failedError = error
            failedResponse = response
            failedErrorBody = errorBody
            onFail?()
        }
    }
    
    func testConnectionDidOpenReceivesHttpResponseHeaders() {
        let config = createTestConfig()
        let delegate = TestDelegate()
        let dispatcher = MockSseDispatcher()
        
        let exp = expectation(description: "connectionDidOpen receives response")
        delegate.onOpen = { exp.fulfill() }
        
        MockURLProtocol.setHandler { request in
            let response = HTTPURLResponse(
                url: request.url!,
                statusCode: 200,
                httpVersion: "HTTP/1.1",
                headerFields: [
                    "Content-Type": "text/event-stream",
                    "X-Server-Version": "1.2.3"
                ]
            )!
            let data = "data: hello\n\n".data(using: .utf8)!
            return (response, [data], 0.0)
        }
        
        let source = SseConnectionHandler.createEventSource(
            url: URL(string: config.url)!,
            config: config,
            lastProcessedId: nil,
            delegate: delegate,
            attemptVersion: 1,
            dispatcher: dispatcher,
            protocolClasses: [MockURLProtocol.self]
        )
        defer { source.stop() }
        
        wait(for: [exp], timeout: 2.0)
        
        XCTAssertTrue(delegate.didOpenCalled)
        XCTAssertEqual(delegate.openedResponse?.statusCode, 200)
        XCTAssertEqual(delegate.openedResponse?.allHeaderFields["X-Server-Version"] as? String, "1.2.3")
    }
    
    func testNonEventStreamContentTypeFails() {
        let config = createTestConfig()
        let delegate = TestDelegate()
        let dispatcher = MockSseDispatcher()
        
        let exp = expectation(description: "connectionDidFail on invalid Content-Type")
        delegate.onFail = { exp.fulfill() }
        
        MockURLProtocol.setHandler { request in
            let response = HTTPURLResponse(
                url: request.url!,
                statusCode: 200,
                httpVersion: "HTTP/1.1",
                headerFields: [
                    "Content-Type": "text/html"
                ]
            )!
            let data = "<html>Error</html>".data(using: .utf8)!
            return (response, [data], 0.0)
        }
        
        let source = SseConnectionHandler.createEventSource(
            url: URL(string: config.url)!,
            config: config,
            lastProcessedId: nil,
            delegate: delegate,
            attemptVersion: 1,
            dispatcher: dispatcher,
            protocolClasses: [MockURLProtocol.self]
        )
        defer { source.stop() }
        
        wait(for: [exp], timeout: 2.0)
        
        XCTAssertTrue(delegate.didFailCalled)
        XCTAssertEqual(delegate.failedResponse?.statusCode, 200)
        XCTAssertFalse(delegate.didOpenCalled)
    }
    
    func testHttp429RetryAfterHeaderSurfaced() {
        let config = createTestConfig()
        let delegate = TestDelegate()
        let dispatcher = MockSseDispatcher()
        
        let exp = expectation(description: "connectionDidFail on HTTP 429")
        delegate.onFail = { exp.fulfill() }
        
        MockURLProtocol.setHandler { request in
            let response = HTTPURLResponse(
                url: request.url!,
                statusCode: 429,
                httpVersion: "HTTP/1.1",
                headerFields: [
                    "Content-Type": "text/event-stream",
                    "Retry-After": "45"
                ]
            )!
            return (response, [], 0.0)
        }
        
        let source = SseConnectionHandler.createEventSource(
            url: URL(string: config.url)!,
            config: config,
            lastProcessedId: nil,
            delegate: delegate,
            attemptVersion: 1,
            dispatcher: dispatcher,
            protocolClasses: [MockURLProtocol.self]
        )
        defer { source.stop() }
        
        wait(for: [exp], timeout: 2.0)
        
        XCTAssertTrue(delegate.didFailCalled)
        XCTAssertEqual(delegate.failedResponse?.statusCode, 429)
        XCTAssertEqual(delegate.failedResponse?.allHeaderFields["Retry-After"] as? String, "45")
    }
    
    func testLastEventIdHeaderInjectedOnRequest() {
        let config = createTestConfig()
        let delegate = TestDelegate()
        let dispatcher = MockSseDispatcher()
        
        var capturedRequest: URLRequest?
        let exp = expectation(description: "Request received with Last-Event-ID")
        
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
        
        let source = SseConnectionHandler.createEventSource(
            url: URL(string: config.url)!,
            config: config,
            lastProcessedId: "resume-token-999",
            delegate: delegate,
            attemptVersion: 1,
            dispatcher: dispatcher,
            protocolClasses: [MockURLProtocol.self]
        )
        defer { source.stop() }
        
        wait(for: [exp], timeout: 2.0)
        
        XCTAssertEqual(capturedRequest?.value(forHTTPHeaderField: "Last-Event-ID"), "resume-token-999")
    }
    
    func testStopCancelsURLSessionTask() {
        let config = createTestConfig()
        let delegate = TestDelegate()
        let dispatcher = MockSseDispatcher()
        
        let openExp = expectation(description: "Open connection")
        delegate.onOpen = { openExp.fulfill() }
        
        MockURLProtocol.setHandler { request in
            let response = HTTPURLResponse(
                url: request.url!,
                statusCode: 200,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "text/event-stream"]
            )!
            let chunk = "data: msg1\n\n".data(using: .utf8)!
            return (response, [chunk], 0.2)
        }
        
        let source = SseConnectionHandler.createEventSource(
            url: URL(string: config.url)!,
            config: config,
            lastProcessedId: nil,
            delegate: delegate,
            attemptVersion: 1,
            dispatcher: dispatcher,
            protocolClasses: [MockURLProtocol.self]
        )
        
        wait(for: [openExp], timeout: 2.0)
        source.stop()
        
        // After stop, no fail should be surfaced to delegate as an active error
        XCTAssertFalse(delegate.didFailCalled)
    }
    
    func testBoundedErrorBodyCapturedOnHttpError() {
        let config = createTestConfig()
        let delegate = TestDelegate()
        let dispatcher = MockSseDispatcher()
        
        let failExp = expectation(description: "Fail connection with body")
        delegate.onFail = { failExp.fulfill() }
        
        let jsonError = "{\"error\":\"not_found\",\"code\":404}"
        MockURLProtocol.setHandler { request in
            let response = HTTPURLResponse(
                url: request.url!,
                statusCode: 404,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "application/json"]
            )!
            let chunk = jsonError.data(using: .utf8)!
            return (response, [chunk], 0.0)
        }
        
        let source = SseConnectionHandler.createEventSource(
            url: URL(string: config.url)!,
            config: config,
            lastProcessedId: nil,
            delegate: delegate,
            attemptVersion: 1,
            dispatcher: dispatcher,
            protocolClasses: [MockURLProtocol.self]
        )
        defer { source.stop() }
        
        wait(for: [failExp], timeout: 2.0)
        
        XCTAssertTrue(delegate.didFailCalled)
        XCTAssertEqual(delegate.failedResponse?.statusCode, 404)
        XCTAssertEqual(delegate.failedErrorBody, jsonError)
    }
    
    func testBoundedErrorBodyTruncatedAt8KB() {
        let config = createTestConfig()
        let delegate = TestDelegate()
        let dispatcher = MockSseDispatcher()
        
        let failExp = expectation(description: "Fail connection with truncated body")
        delegate.onFail = { failExp.fulfill() }
        
        let largeBody = String(repeating: "A", count: 16384) // 16KB
        MockURLProtocol.setHandler { request in
            let response = HTTPURLResponse(
                url: request.url!,
                statusCode: 500,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "text/plain"]
            )!
            let chunk = largeBody.data(using: .utf8)!
            return (response, [chunk], 0.0)
        }
        
        let source = SseConnectionHandler.createEventSource(
            url: URL(string: config.url)!,
            config: config,
            lastProcessedId: nil,
            delegate: delegate,
            attemptVersion: 1,
            dispatcher: dispatcher,
            protocolClasses: [MockURLProtocol.self]
        )
        defer { source.stop() }
        
        wait(for: [failExp], timeout: 2.0)
        
        XCTAssertTrue(delegate.didFailCalled)
        XCTAssertEqual(delegate.failedResponse?.statusCode, 500)
        XCTAssertEqual(delegate.failedErrorBody?.utf8.count, 8192)
    }

    func testNonEventStreamContentTypeTriggersTerminalFailure() {
        let config = createTestConfig()
        let delegate = TestDelegate()
        let dispatcher = MockSseDispatcher()
        
        let failExp = expectation(description: "Fail connection on invalid Content-Type")
        delegate.onFail = { failExp.fulfill() }
        
        MockURLProtocol.setHandler { request in
            let response = HTTPURLResponse(
                url: request.url!,
                statusCode: 200,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "text/html; charset=UTF-8"]
            )!
            let chunk = "<html><body>Captive Portal</body></html>".data(using: .utf8)!
            return (response, [chunk], 0.0)
        }
        
        let source = SseConnectionHandler.createEventSource(
            url: URL(string: config.url)!,
            config: config,
            lastProcessedId: nil,
            delegate: delegate,
            attemptVersion: 1,
            dispatcher: dispatcher,
            protocolClasses: [MockURLProtocol.self]
        )
        defer { source.stop() }
        
        wait(for: [failExp], timeout: 2.0)
        
        XCTAssertTrue(delegate.didFailCalled)
        let errorDesc = (delegate.failedError as? NSError)?.localizedDescription ?? ""
        XCTAssertTrue(errorDesc.contains("Invalid Content-Type"))
    }

    func testAcceptEncodingHeaderIsStrippedFromRequest() {
        let config = createTestConfig(headers: ["Accept-Encoding": "gzip, br", "X-Custom": "allowed"])
        let delegate = TestDelegate()
        let dispatcher = MockSseDispatcher()
        
        var recordedRequest: URLRequest?
        let openExp = expectation(description: "Open connection")
        delegate.onOpen = { openExp.fulfill() }
        
        MockURLProtocol.setHandler { request in
            recordedRequest = request
            let response = HTTPURLResponse(
                url: request.url!,
                statusCode: 200,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "text/event-stream"]
            )!
            let chunk = "data: ok\n\n".data(using: .utf8)!
            return (response, [chunk], 0.0)
        }
        
        let source = SseConnectionHandler.createEventSource(
            url: URL(string: config.url)!,
            config: config,
            lastProcessedId: nil,
            delegate: delegate,
            attemptVersion: 1,
            dispatcher: dispatcher,
            protocolClasses: [MockURLProtocol.self]
        )
        defer { source.stop() }
        
        wait(for: [openExp], timeout: 2.0)
        
        XCTAssertEqual(recordedRequest?.value(forHTTPHeaderField: "X-Custom"), "allowed")
        XCTAssertNil(recordedRequest?.value(forHTTPHeaderField: "Accept-Encoding"), "Accept-Encoding must be stripped so URLSession handles transparent decompression")
    }

    func testHttp204DispatchesTerminalFailureWithCode204() {
        let config = createTestConfig()
        let delegate = TestDelegate()
        let dispatcher = MockSseDispatcher()
        
        let failExp = expectation(description: "Fail connection on HTTP 204")
        delegate.onFail = { failExp.fulfill() }
        
        MockURLProtocol.setHandler { request in
            let response = HTTPURLResponse(
                url: request.url!,
                statusCode: 204,
                httpVersion: "HTTP/1.1",
                headerFields: [:]
            )!
            return (response, [], 0.0)
        }
        
        let source = SseConnectionHandler.createEventSource(
            url: URL(string: config.url)!,
            config: config,
            lastProcessedId: nil,
            delegate: delegate,
            attemptVersion: 1,
            dispatcher: dispatcher,
            protocolClasses: [MockURLProtocol.self]
        )
        defer { source.stop() }
        
        wait(for: [failExp], timeout: 2.0)
        
        XCTAssertTrue(delegate.didFailCalled)
        XCTAssertEqual(delegate.failedResponse?.statusCode, 204)
        let errorDesc = (delegate.failedError as? NSError)?.localizedDescription ?? ""
        XCTAssertFalse(errorDesc.contains("Invalid Content-Type"), "HTTP 204 should not be reported as Invalid Content-Type")
        XCTAssertEqual((delegate.failedError as? NSError)?.code, 204)
    }

    func testPermanentRedirect301FollowsRedirect() {
        let config = createTestConfig(url: "http://localhost:33333/old-endpoint")
        let delegate = TestDelegate()
        let dispatcher = MockSseDispatcher()
        
        let messageExp = expectation(description: "Redirect 301 followed and message received")
        delegate.onMessage = { messageExp.fulfill() }
        
        MockURLProtocol.setHandler { request in
            if request.url?.absoluteString == "http://localhost:33333/old-endpoint" {
                let response = HTTPURLResponse(
                    url: request.url!,
                    statusCode: 301,
                    httpVersion: "HTTP/1.1",
                    headerFields: ["Location": "http://localhost:33333/new-endpoint"]
                )!
                return (response, [], 0.0)
            } else {
                let response = HTTPURLResponse(
                    url: request.url!,
                    statusCode: 200,
                    httpVersion: "HTTP/1.1",
                    headerFields: ["Content-Type": "text/event-stream"]
                )!
                let chunk = "data: redirected_ok\n\n".data(using: .utf8)!
                return (response, [chunk], 0.0)
            }
        }
        
        let source = SseConnectionHandler.createEventSource(
            url: URL(string: config.url)!,
            config: config,
            lastProcessedId: nil,
            delegate: delegate,
            attemptVersion: 1,
            dispatcher: dispatcher,
            protocolClasses: [MockURLProtocol.self]
        )
        defer { source.stop() }
        
        wait(for: [messageExp], timeout: 2.0)
        XCTAssertEqual(delegate.receivedMessages.first?.data, "redirected_ok")
    }

    func testUnnamedEventPassesNilTypeAndNilIdToDelegate() {
        let config = createTestConfig()
        let delegate = TestDelegate()
        let dispatcher = MockSseDispatcher()

        let messageExp = expectation(description: "Unnamed event received")
        delegate.onMessage = { messageExp.fulfill() }

        MockURLProtocol.setHandler { request in
            let response = HTTPURLResponse(
                url: request.url!,
                statusCode: 200,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "text/event-stream"]
            )!
            let chunk = "data: hi\n\n".data(using: .utf8)!
            return (response, [chunk], 0.0)
        }

        let source = SseConnectionHandler.createEventSource(
            url: URL(string: config.url)!,
            config: config,
            lastProcessedId: nil,
            delegate: delegate,
            attemptVersion: 1,
            dispatcher: dispatcher,
            protocolClasses: [MockURLProtocol.self]
        )
        defer { source.stop() }

        wait(for: [messageExp], timeout: 2.0)
        XCTAssertEqual(delegate.receivedMessages.count, 1)
        XCTAssertEqual(delegate.receivedMessages.first?.data, "hi")
        XCTAssertNil(delegate.receivedMessages.first?.type)
        XCTAssertNil(delegate.receivedMessages.first?.lastEventId)
    }

    func testRedirect302FollowsRedirect() {
        let config = createTestConfig(url: "http://localhost:33333/old-302")
        let delegate = TestDelegate()
        let dispatcher = MockSseDispatcher()
        
        let messageExp = expectation(description: "Redirect 302 followed and message received")
        delegate.onMessage = { messageExp.fulfill() }
        
        MockURLProtocol.setHandler { request in
            if request.url?.absoluteString == "http://localhost:33333/old-302" {
                let response = HTTPURLResponse(
                    url: request.url!,
                    statusCode: 302,
                    httpVersion: "HTTP/1.1",
                    headerFields: ["Location": "http://localhost:33333/new-302-endpoint"]
                )!
                return (response, [], 0.0)
            } else {
                let response = HTTPURLResponse(
                    url: request.url!,
                    statusCode: 200,
                    httpVersion: "HTTP/1.1",
                    headerFields: ["Content-Type": "text/event-stream"]
                )!
                let chunk = "data: redirected_302_ok\n\n".data(using: .utf8)!
                return (response, [chunk], 0.0)
            }
        }
        
        let source = SseConnectionHandler.createEventSource(
            url: URL(string: config.url)!,
            config: config,
            lastProcessedId: nil,
            delegate: delegate,
            attemptVersion: 1,
            dispatcher: dispatcher,
            protocolClasses: [MockURLProtocol.self]
        )
        defer { source.stop() }
        
        wait(for: [messageExp], timeout: 2.0)
        XCTAssertEqual(delegate.receivedMessages.first?.data, "redirected_302_ok")
    }

    func testTemporaryRedirect307FollowsRedirect() {
        let config = createTestConfig(url: "http://localhost:33333/old-307")
        let delegate = TestDelegate()
        let dispatcher = MockSseDispatcher()
        
        let messageExp = expectation(description: "Redirect 307 followed and message received")
        delegate.onMessage = { messageExp.fulfill() }
        
        MockURLProtocol.setHandler { request in
            if request.url?.absoluteString == "http://localhost:33333/old-307" {
                let response = HTTPURLResponse(
                    url: request.url!,
                    statusCode: 307,
                    httpVersion: "HTTP/1.1",
                    headerFields: ["Location": "http://localhost:33333/new-307-endpoint"]
                )!
                return (response, [], 0.0)
            } else {
                let response = HTTPURLResponse(
                    url: request.url!,
                    statusCode: 200,
                    httpVersion: "HTTP/1.1",
                    headerFields: ["Content-Type": "text/event-stream"]
                )!
                let chunk = "data: redirected_307_ok\n\n".data(using: .utf8)!
                return (response, [chunk], 0.0)
            }
        }
        
        let source = SseConnectionHandler.createEventSource(
            url: URL(string: config.url)!,
            config: config,
            lastProcessedId: nil,
            delegate: delegate,
            attemptVersion: 1,
            dispatcher: dispatcher,
            protocolClasses: [MockURLProtocol.self]
        )
        defer { source.stop() }
        
        wait(for: [messageExp], timeout: 2.0)
        XCTAssertEqual(delegate.receivedMessages.first?.data, "redirected_307_ok")
    }

    func testPermanentRedirect308FollowsRedirect() {
        let config = createTestConfig(url: "http://localhost:33333/old-308")
        let delegate = TestDelegate()
        let dispatcher = MockSseDispatcher()
        
        let messageExp = expectation(description: "Redirect 308 followed and message received")
        delegate.onMessage = { messageExp.fulfill() }
        
        MockURLProtocol.setHandler { request in
            if request.url?.absoluteString == "http://localhost:33333/old-308" {
                let response = HTTPURLResponse(
                    url: request.url!,
                    statusCode: 308,
                    httpVersion: "HTTP/1.1",
                    headerFields: ["Location": "http://localhost:33333/new-308-endpoint"]
                )!
                return (response, [], 0.0)
            } else {
                let response = HTTPURLResponse(
                    url: request.url!,
                    statusCode: 200,
                    httpVersion: "HTTP/1.1",
                    headerFields: ["Content-Type": "text/event-stream"]
                )!
                let chunk = "data: redirected_308_ok\n\n".data(using: .utf8)!
                return (response, [chunk], 0.0)
            }
        }
        
        let source = SseConnectionHandler.createEventSource(
            url: URL(string: config.url)!,
            config: config,
            lastProcessedId: nil,
            delegate: delegate,
            attemptVersion: 1,
            dispatcher: dispatcher,
            protocolClasses: [MockURLProtocol.self]
        )
        defer { source.stop() }
        
        wait(for: [messageExp], timeout: 2.0)
        XCTAssertEqual(delegate.receivedMessages.first?.data, "redirected_308_ok")
    }

    func testPermissiveContentTypeRejected() {
        let config = createTestConfig()
        let delegate = TestDelegate()
        let dispatcher = MockSseDispatcher()
        
        let failExp = expectation(description: "Permissive content-type triggers failure")
        delegate.onFail = { failExp.fulfill() }
        
        MockURLProtocol.setHandler { request in
            let response = HTTPURLResponse(
                url: request.url!,
                statusCode: 200,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "application/x-text/event-stream-custom"]
            )!
            return (response, [], 0.0)
        }
        
        let source = SseConnectionHandler.createEventSource(
            url: URL(string: config.url)!,
            config: config,
            lastProcessedId: nil,
            delegate: delegate,
            attemptVersion: 1,
            dispatcher: dispatcher,
            protocolClasses: [MockURLProtocol.self]
        )
        defer { source.stop() }
        
        wait(for: [failExp], timeout: 2.0)
        
        XCTAssertTrue(delegate.didFailCalled)
        XCTAssertFalse(delegate.didOpenCalled)
        let errorDesc = (delegate.failedError as? NSError)?.localizedDescription ?? ""
        XCTAssertTrue(errorDesc.contains("Invalid Content-Type"))
    }

    func testRealSseEventSourceReleasesSessionOnEOFWithoutExplicitStop() {
        let config = createTestConfig()
        let delegate = TestDelegate()
        let dispatcher = MockSseDispatcher()
        
        let closeExp = expectation(description: "Connection closes on EOF")
        delegate.onClose = { closeExp.fulfill() }
        
        MockURLProtocol.setHandler { request in
            let response = HTTPURLResponse(
                url: request.url!,
                statusCode: 200,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "text/event-stream"]
            )!
            let chunk = "data: done\n\n".data(using: .utf8)!
            return (response, [chunk], 0.0)
        }
        
        weak var weakSource: AnyObject?
        autoreleasepool {
            let source = SseConnectionHandler.createEventSource(
                url: URL(string: config.url)!,
                config: config,
                lastProcessedId: nil,
                delegate: delegate,
                attemptVersion: 1,
                dispatcher: dispatcher,
                protocolClasses: [MockURLProtocol.self]
            )
            weakSource = source
        }
        
        wait(for: [closeExp], timeout: 2.0)
        
        let start = Date()
        while weakSource != nil && Date().timeIntervalSince(start) < 2.0 {
            autoreleasepool {
                RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.05))
            }
        }
        
        XCTAssertNil(weakSource, "RealSseEventSource must be deallocated after EOF even without calling stop(), avoiding URLSession retain cycle")
    }

    func testIdWithoutDataUpdatesLastEventId() {
        let config = createTestConfig()
        let delegate = TestDelegate()
        let dispatcher = MockSseDispatcher()
        
        let idExp = expectation(description: "Last-Event-ID updated")
        delegate.onUpdateLastEventId = { idExp.fulfill() }
        
        MockURLProtocol.setHandler { request in
            let response = HTTPURLResponse(
                url: request.url!,
                statusCode: 200,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "text/event-stream"]
            )!
            let chunk = "id: sse-cursor-999\n\n".data(using: .utf8)!
            return (response, [chunk], 0.0)
        }
        
        let source = SseConnectionHandler.createEventSource(
            url: URL(string: config.url)!,
            config: config,
            lastProcessedId: nil,
            delegate: delegate,
            attemptVersion: 1,
            dispatcher: dispatcher,
            protocolClasses: [MockURLProtocol.self]
        )
        defer { source.stop() }
        
        wait(for: [idExp], timeout: 2.0)
        
        XCTAssertTrue(delegate.receivedMessages.isEmpty, "No message should be dispatched when data field is absent")
        XCTAssertEqual(delegate.updatedLastEventIds.last, "sse-cursor-999")
    }

    func testEmptyIdWithoutDataClearsLastEventId() {
        let config = createTestConfig()
        let delegate = TestDelegate()
        let dispatcher = MockSseDispatcher()
        
        let idExp = expectation(description: "Last-Event-ID cleared")
        delegate.onUpdateLastEventId = { idExp.fulfill() }
        
        MockURLProtocol.setHandler { request in
            let response = HTTPURLResponse(
                url: request.url!,
                statusCode: 200,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "text/event-stream"]
            )!
            let chunk = "id:\n\n".data(using: .utf8)!
            return (response, [chunk], 0.0)
        }
        
        let source = SseConnectionHandler.createEventSource(
            url: URL(string: config.url)!,
            config: config,
            lastProcessedId: "old-id",
            delegate: delegate,
            attemptVersion: 1,
            dispatcher: dispatcher,
            protocolClasses: [MockURLProtocol.self]
        )
        defer { source.stop() }
        
        wait(for: [idExp], timeout: 2.0)
        
        XCTAssertTrue(delegate.receivedMessages.isEmpty)
        XCTAssertEqual(delegate.updatedLastEventIds.count, 1)
        XCTAssertNil(delegate.updatedLastEventIds.last!)
    }

    func testNon2xxStreamingErrorBodyCollectedOnEOF() {
        let delegate = TestDelegate()
        let dispatcher = MockSseDispatcher()
        let source = RealSseEventSource(delegate: delegate, attemptVersion: 1, dispatcher: dispatcher)
        
        let dummySession = URLSession(configuration: .default)
        let dummyTask = dummySession.dataTask(with: URL(string: "http://localhost/events")!)
        defer { dummyTask.cancel() }
        
        let response = HTTPURLResponse(
            url: URL(string: "http://localhost/events")!,
            statusCode: 503,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "text/plain"]
        )!
        
        var disposition: URLSession.ResponseDisposition?
        source.urlSession(dummySession, dataTask: dummyTask, didReceive: response) { disp in
            disposition = disp
        }
        
        XCTAssertEqual(disposition, .allow, "Non-2xx response must allow body streaming to collect bounded error")
        
        let errorChunk = "{\"error\":\"service_unavailable\"}".data(using: .utf8)!
        source.urlSession(dummySession, dataTask: dummyTask, didReceive: errorChunk)
        
        // Complete stream with EOF
        source.urlSession(dummySession, task: dummyTask, didCompleteWithError: nil)
        
        XCTAssertTrue(delegate.didFailCalled, "Terminal failure must be dispatched upon stream completion")
        XCTAssertEqual(delegate.failedResponse?.statusCode, 503)
        XCTAssertEqual(delegate.failedErrorBody, "{\"error\":\"service_unavailable\"}")
    }

    func testHttp206PartialContentFailsWithoutOpeningStream() {
        let config = createTestConfig()
        let delegate = TestDelegate()
        let dispatcher = MockSseDispatcher()
        
        let failExp = expectation(description: "connectionDidFail called for HTTP 206")
        delegate.onFail = {
            failExp.fulfill()
        }
        
        MockURLProtocol.setHandler { request in
            let response = HTTPURLResponse(
                url: request.url!,
                statusCode: 206,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "text/event-stream"]
            )!
            let chunk = "data: partial\n\n".data(using: .utf8)!
            return (response, [chunk], 0.0)
        }
        
        let source = SseConnectionHandler.createEventSource(
            url: URL(string: config.url)!,
            config: config,
            lastProcessedId: nil,
            delegate: delegate,
            attemptVersion: 1,
            dispatcher: dispatcher,
            protocolClasses: [MockURLProtocol.self]
        )
        defer { source.stop() }
        
        wait(for: [failExp], timeout: 2.0)
        
        XCTAssertFalse(delegate.didOpenCalled, "HTTP 206 must NOT open the SSE stream per WHATWG SSE spec")
        XCTAssertTrue(delegate.didFailCalled, "HTTP 206 must fail the connection")
        XCTAssertEqual(delegate.failedResponse?.statusCode, 206)
    }

    func testCustomContentTypePreservedOnPostRequest() {
        let config = createTestConfig(
            method: .post,
            headers: ["Content-Type": "application/x-www-form-urlencoded"],
            body: "param1=val1&param2=val2"
        )
        
        let delegate = TestDelegate()
        let dispatcher = MockSseDispatcher()
        let exp = expectation(description: "POST request sent with custom Content-Type")
        
        var interceptedRequest: URLRequest?
        MockURLProtocol.setHandler { request in
            interceptedRequest = request
            let response = HTTPURLResponse(
                url: request.url!,
                statusCode: 200,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "text/event-stream"]
            )!
            let chunk = "data: ok\n\n".data(using: .utf8)!
            return (response, [chunk], 0.0)
        }
        
        delegate.onOpen = { exp.fulfill() }
        
        let source = SseConnectionHandler.createEventSource(
            url: URL(string: config.url)!,
            config: config,
            lastProcessedId: nil,
            delegate: delegate,
            attemptVersion: 1,
            dispatcher: dispatcher,
            protocolClasses: [MockURLProtocol.self]
        )
        defer { source.stop() }
        
        wait(for: [exp], timeout: 2.0)
        
        XCTAssertEqual(interceptedRequest?.httpMethod, "POST")
        let sentContentType = interceptedRequest?.value(forHTTPHeaderField: "Content-Type")
        XCTAssertEqual(sentContentType, "application/x-www-form-urlencoded")
    }

    // MARK: - SseEventParser abort semantics

    private class RecordingParserDelegate: SseEventParserDelegate {
        var failErrors: [NSError] = []
        var receivedEvents: [String] = []
        func parserDidReceiveEvent(id: String?, type: String?, data: String) { receivedEvents.append(data) }
        func parserDidReceiveComment(_ comment: String) {}
        func parserDidReceiveRetry(retryMs: Int64) {}
        func parserDidFail(error: Error) { failErrors.append(error as NSError) }
    }

    func testParserStopsProcessingAfterEventDataLimitExceeded() {
        let parser = SseEventParser(initialLastEventId: nil)
        let delegate = RecordingParserDelegate()
        parser.delegate = delegate

        // Two ~9 MB lines (each below the line limit) exceed the 16 MB event-data limit together.
        let bigLine = "data: " + String(repeating: "x", count: 9 * 1024 * 1024) + "\n"
        parser.feed(data: bigLine.data(using: .utf8)!)
        XCTAssertTrue(delegate.failErrors.isEmpty)

        // The trailing complete event in the SAME chunk must be ignored once the parser has aborted.
        parser.feed(data: (bigLine + "data: after_abort\n\n").data(using: .utf8)!)
        XCTAssertEqual(delegate.failErrors.count, 1)
        XCTAssertEqual(delegate.failErrors.first?.code, -2003)
        XCTAssertTrue(delegate.receivedEvents.isEmpty, "No event may be dispatched after a limit violation")

        // Subsequent chunks are ignored too: failure is reported exactly once.
        parser.feed(data: "data: later\n\n".data(using: .utf8)!)
        XCTAssertEqual(delegate.failErrors.count, 1)
        XCTAssertTrue(delegate.receivedEvents.isEmpty)
    }

    func testParserResetClearsAbortedState() {
        let parser = SseEventParser(initialLastEventId: nil)
        let delegate = RecordingParserDelegate()
        parser.delegate = delegate

        let bigLine = "data: " + String(repeating: "x", count: 9 * 1024 * 1024) + "\n"
        parser.feed(data: (bigLine + bigLine).data(using: .utf8)!)
        XCTAssertEqual(delegate.failErrors.count, 1)

        parser.reset()
        parser.feed(data: "data: ok\n\n".data(using: .utf8)!)
        XCTAssertEqual(delegate.receivedEvents, ["ok"])
    }

    func testStalledErrorBodyPreservesHttpStatusAndPartialBodyOnConnectionTimeout() {
        let delegate = TestDelegate()
        let dispatcher = MockSseDispatcher()
        let url = URL(string: TEST_URL)!
        let source = RealSseEventSource(
            delegate: delegate,
            attemptVersion: 1,
            dispatcher: dispatcher
        )
        let sessionConfig = URLSessionConfiguration.ephemeral
        let dummySession = URLSession(configuration: sessionConfig)
        let dummyTask = dummySession.dataTask(with: url)
        defer {
            source.stop()
            dummySession.invalidateAndCancel()
        }

        source.start(request: URLRequest(url: url), sessionConfig: sessionConfig, connectionTimeout: 15.0)

        let response = HTTPURLResponse(
            url: url,
            statusCode: 500,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "text/plain"]
        )!
        var disposition: URLSession.ResponseDisposition?
        source.urlSession(dummySession, dataTask: dummyTask, didReceive: response) { disposition = $0 }
        XCTAssertEqual(disposition, .allow)

        source.urlSession(dummySession, dataTask: dummyTask, didReceive: "partial error".data(using: .utf8)!)

        // Fire the existing connectionTimeout timer while error body collection is still active
        dispatcher.executeDelayedBlocks()

        XCTAssertTrue(delegate.didFailCalled)
        XCTAssertEqual(delegate.failedResponse?.statusCode, 500)
        XCTAssertEqual(delegate.failedErrorBody, "partial error")
        let nsError = delegate.failedError as NSError?
        XCTAssertEqual(nsError?.domain, "NitroSse")
        XCTAssertEqual(nsError?.code, 500)
    }

    func testBoundedErrorBodyCapturedOnHttp403WithUtf8Json() {
        let config = createTestConfig()
        let delegate = TestDelegate()
        let dispatcher = MockSseDispatcher()

        let failExp = expectation(description: "Fail connection on HTTP 403 with UTF-8 JSON body")
        delegate.onFail = { failExp.fulfill() }

        let jsonError = "{\"code\":\"input_rejected\",\"message\":\"输入包含违规内容\",\"risk\":100}"
        MockURLProtocol.setHandler { request in
            let response = HTTPURLResponse(
                url: request.url!,
                statusCode: 403,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "application/json"]
            )!
            let chunk = jsonError.data(using: .utf8)!
            return (response, [chunk], 0.0)
        }

        let source = SseConnectionHandler.createEventSource(
            url: URL(string: config.url)!,
            config: config,
            lastProcessedId: nil,
            delegate: delegate,
            attemptVersion: 1,
            dispatcher: dispatcher,
            protocolClasses: [MockURLProtocol.self]
        )
        defer { source.stop() }

        wait(for: [failExp], timeout: 2.0)

        XCTAssertTrue(delegate.didFailCalled)
        XCTAssertEqual(delegate.failedResponse?.statusCode, 403)
        XCTAssertEqual(delegate.failedErrorBody, jsonError)
    }

    func testErrorBodyBoundarySizesUtf8EmptyAndLessThan400() {
        func fetchErrorBody(statusCode: Int, data: Data, headers: [String: String] = [:]) -> String? {
            let config = createTestConfig()
            let delegate = TestDelegate()
            let dispatcher = MockSseDispatcher()
            let failExp = expectation(description: "Fail \(statusCode)")
            delegate.onFail = { failExp.fulfill() }

            MockURLProtocol.setHandler { request in
                let response = HTTPURLResponse(
                    url: request.url!,
                    statusCode: statusCode,
                    httpVersion: "HTTP/1.1",
                    headerFields: headers
                )!
                let chunks = data.isEmpty ? [] : [data]
                return (response, chunks, 0.0)
            }

            let source = SseConnectionHandler.createEventSource(
                url: URL(string: config.url)!,
                config: config,
                lastProcessedId: nil,
                delegate: delegate,
                attemptVersion: 1,
                dispatcher: dispatcher,
                protocolClasses: [MockURLProtocol.self]
            )
            defer { source.stop() }
            wait(for: [failExp], timeout: 2.0)
            XCTAssertTrue(delegate.didFailCalled)
            return delegate.failedErrorBody
        }

        // Exact 8192 bytes intact; 8193 bytes truncated to 8192
        let exact8192 = String(repeating: "A", count: 8192)
        XCTAssertEqual(fetchErrorBody(statusCode: 403, data: exact8192.data(using: .utf8)!), exact8192)

        let over8193 = String(repeating: "A", count: 8193)
        let captured8193 = fetchErrorBody(statusCode: 403, data: over8193.data(using: .utf8)!)
        XCTAssertEqual(captured8193?.utf8.count, 8192)

        // Multi-byte UTF-8 boundary: 3-byte Chinese ('中') & 4-byte emoji ('😀') straddling 8192
        let exactChinese = String(repeating: "A", count: 8189) + "中"
        XCTAssertEqual(exactChinese.utf8.count, 8192)
        XCTAssertEqual(fetchErrorBody(statusCode: 403, data: exactChinese.data(using: .utf8)!), exactChinese)

        let straddleChinese = String(repeating: "A", count: 8190) + "中"
        XCTAssertEqual(straddleChinese.utf8.count, 8193)
        XCTAssertEqual(
            fetchErrorBody(statusCode: 403, data: straddleChinese.data(using: .utf8)!),
            String(repeating: "A", count: 8190) + "\u{FFFD}"
        )

        let straddleEmoji = String(repeating: "A", count: 8190) + "😀"
        XCTAssertEqual(straddleEmoji.utf8.count, 8194)
        XCTAssertEqual(
            fetchErrorBody(statusCode: 403, data: straddleEmoji.data(using: .utf8)!),
            String(repeating: "A", count: 8190) + "\u{FFFD}"
        )

        // Empty body via Content-Length: 0 and chunked/unspecified Content-Length -> nil
        XCTAssertNil(fetchErrorBody(statusCode: 403, data: Data(), headers: ["Content-Length": "0"]))
        XCTAssertNil(fetchErrorBody(statusCode: 403, data: Data()))

        // Status < 400 (e.g. 201 Created) must not collect error body
        XCTAssertNil(fetchErrorBody(statusCode: 201, data: "created".data(using: .utf8)!))
    }

    func testStalled403ErrorBodyPreservesPartialBodyAndStopMidReadSuppressesFailure() {
        let delegate = TestDelegate()
        let dispatcher = MockSseDispatcher()
        let url = URL(string: TEST_URL)!
        let source = RealSseEventSource(
            delegate: delegate,
            attemptVersion: 1,
            dispatcher: dispatcher
        )
        let sessionConfig = URLSessionConfiguration.ephemeral
        let dummySession = URLSession(configuration: sessionConfig)
        let dummyTask = dummySession.dataTask(with: url)
        defer {
            source.stop()
            dummySession.invalidateAndCancel()
        }

        source.start(request: URLRequest(url: url), sessionConfig: sessionConfig, connectionTimeout: 15.0)

        let response = HTTPURLResponse(
            url: url,
            statusCode: 403,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"]
        )!
        var disposition: URLSession.ResponseDisposition?
        source.urlSession(dummySession, dataTask: dummyTask, didReceive: response) { disposition = $0 }
        XCTAssertEqual(disposition, .allow)

        source.urlSession(dummySession, dataTask: dummyTask, didReceive: "{\"partial\":".data(using: .utf8)!)
        dispatcher.executeDelayedBlocks()

        XCTAssertTrue(delegate.didFailCalled)
        XCTAssertEqual(delegate.failedResponse?.statusCode, 403)
        XCTAssertEqual(delegate.failedErrorBody, "{\"partial\":")

        // stop() mid-read of 403 body suppresses connectionDidFail
        let stopDelegate = TestDelegate()
        let stopSource = RealSseEventSource(
            delegate: stopDelegate,
            attemptVersion: 1,
            dispatcher: dispatcher
        )
        let stopTask = dummySession.dataTask(with: url)
        stopSource.start(request: URLRequest(url: url), sessionConfig: sessionConfig, connectionTimeout: 15.0)
        stopSource.urlSession(dummySession, dataTask: stopTask, didReceive: response) { _ in }
        stopSource.urlSession(dummySession, dataTask: stopTask, didReceive: "{\"partial\":".data(using: .utf8)!)
        stopSource.stop()
        dispatcher.executeDelayedBlocks()
        XCTAssertFalse(stopDelegate.didFailCalled)
    }

    func testRealSseEventSourceDeliversFinalBareCrEventBeforeCloseAtEof() {
        let delegate = TestDelegate()
        let dispatcher = MockSseDispatcher()
        let url = URL(string: TEST_URL)!
        let source = RealSseEventSource(
            delegate: delegate,
            attemptVersion: 1,
            dispatcher: dispatcher
        )
        let sessionConfig = URLSessionConfiguration.ephemeral
        let dummySession = URLSession(configuration: sessionConfig)
        let dummyTask = dummySession.dataTask(with: url)
        defer {
            source.stop()
            dummySession.invalidateAndCancel()
        }

        source.start(request: URLRequest(url: url), sessionConfig: sessionConfig, connectionTimeout: 15.0)
        let response = HTTPURLResponse(
            url: url,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "text/event-stream"]
        )!
        source.urlSession(dummySession, dataTask: dummyTask, didReceive: response) { _ in }
        source.urlSession(dummySession, dataTask: dummyTask, didReceive: "data: final-cr\r\r".data(using: .utf8)!)
        source.urlSession(dummySession, task: dummyTask, didCompleteWithError: nil)

        XCTAssertEqual(delegate.receivedMessages.map { $0.data }, ["final-cr"])
        XCTAssertTrue(delegate.didCloseCalled)
    }
}
