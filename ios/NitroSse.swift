import Foundation
import NitroModules

/// NitroSse implements a high-performance SSE client for iOS using native Foundation URLSession.
///
/// Architectural Principles:
/// 1. Threading Serialization: All mutable state and operations are strictly serialized on a dedicated
///    background dispatcher (`SseDispatcher`) to eliminate data races and prevent blocking JS/UI threads.
/// 2. Mobile Lifecycle Hibernation: When entering background without background execution enabled,
///    the connection is gracefully hibernated (flushing pending events and stopping sockets)
///    to comply with iOS background execution limits and conserve battery.
/// 3. Event Batching: Events are buffered and flushed in batches to minimize JSI bridge overhead.
/// 4. Versioned Connection Attempts: Reconnection attempts use `connectionAttemptVersion` counters
///    to discard stale async callbacks.
class NitroSse: HybridNitroSseSpec {
    private let dispatcher: SseDispatcher
    private let protocolClasses: [AnyClass]?

    public override init() {
        let queue = DispatchQueue(label: "com.margelo.nitro.sse", qos: .utility)
        let key = DispatchSpecificKey<Void>()
        queue.setSpecific(key: key, value: ())
        self.dispatcher = SseDispatchQueueDispatcher(queue: queue, queueKey: key)
        self.protocolClasses = nil
        super.init()
    }

    /// For tests. `protocolClasses` has no default, so a test cannot reach the network by accident; `nil` allows it.
    internal init(dispatcher: SseDispatcher, protocolClasses: [AnyClass]?) {
        self.dispatcher = dispatcher
        self.protocolClasses = protocolClasses
        super.init()
    }

    // MARK: - State

    private var eventSource: SseEventSource?
    private var config: SseConfig?
    /// Dynamic request interceptor decoupled from SseConfig (v3.0) to prevent closure re-wrapping and retain leaks.
    private var requestInterceptor: (() -> Promise<Promise<[String: String]>>)?
    private var isRunning: Bool = false
    private var isDisposed: Bool = false
    /// Indicates whether the JS Dispatcher/CallInvoker has been destroyed to prevent invoking dead callbacks.
    private var isDispatcherDestroyed: Bool = false
    internal var connectionAttemptVersion: Int = 0
    private var requestId: String?
    internal var lastProcessedId: String?
    private var currentState: SseState = .idle
    /// Reason carried by the last emitted `state` event, or nil once `restart()` made it obsolete; confined to the
    /// dispatcher like `currentState`.
    private var lastEmittedStateReason: SseEventReason?
    /// Whether comments are forwarded to JS as `heartbeat` events; confined to the dispatcher.
    private var heartbeatEventsEnabled: Bool = false

    private var consecutiveAuthErrors: Int = 0
    private static let defaultMaxAuthRetries: Int = 3

    // MARK: - Metrics & Connection Attempt Flags
    private var metrics = SseMetrics()
    private var isReconnecting: Bool = false
    private var currentAttemptHasParseError: Bool = false

    private var wasRunningBeforeHibernation: Bool = false
    private var wasRunningBeforeNetworkLoss: Bool = false

    private var interceptorTimeoutCancellable: SseCancellable?

    private var networkChangeDebounceCancellable: SseCancellable?
    private static let networkChangeDebounceInterval: TimeInterval = 1.0

    // MARK: - Collaborators

    private let eventBuffer = SseEventBuffer()
    private let deliveryGate = SseDeliveryGate()
    private let reconnectStrategy = SseReconnectStrategy()
    private var networkMonitor: SseNetworkMonitor?
    private var lifecycleManager: SseLifecycleManager?

    // MARK: - Lifecycle

    /// Synchronously cleans up all active network sockets, timers, and lifecycle observers.
    func dispose() {
        let cleanup = {
            // Note: Thread safety on isDisposed is guaranteed without atomics because cleanup is serialized
            // on the underlying serial DispatchQueue (`dispatcher.sync`), acting as a mutex.
            guard !self.isDisposed else { return }
            self.isDisposed = true
            self.stopInternal(emitClosed: false)
            self.requestInterceptor = nil
            self.config = nil
            self.eventBuffer.clearCallback()
            self.eventBuffer.clear()
            self.deliveryGate.reset()
            self.networkMonitor?.stop()
            self.networkMonitor = nil
            // Serialized on dispatcher to prevent race conditions with background execution
            self.lifecycleManager?.stopObserving()
            self.lifecycleManager = nil
        }
        if dispatcher.isCurrentDispatcher() {
            cleanup()
        } else {
            dispatcher.sync(cleanup)
        }
    }

    deinit {
        // Synchronous cleanup is required during deallocation to avoid executing callbacks on deallocated instances.
        dispose()
    }

    // MARK: - HybridNitroSseSpec

    /// Configures the SSE client parameters, event buffer, backoff strategy, and lifecycle observers.
    /// In v3.0, `onBeforeRequest` is decoupled from `SseConfig` to keep `SseConfig` as a pure data struct,
    /// preventing closure re-wrapping and retain leaks across `copyWith` calls.
    func setup(
        config: SseConfig,
        onEvent: @escaping ((_ events: [SseEvent]) -> Void),
        onBeforeRequest: (() -> Promise<Promise<[String: String]>>)? = nil
    ) throws {
        dispatcher.async {
            self.config = config
            self.requestInterceptor = onBeforeRequest
            self.metrics.resetSessionByteCounters()
            // Each setup() starts a new session: seed from the config header (empty -> nil),
            // never carry over the previous session's id.
            let headerId = config.headers?.first {
                $0.key.caseInsensitiveCompare("Last-Event-Id") == .orderedSame
            }?.value
            self.lastProcessedId = (headerId?.isEmpty ?? true) ? nil : headerId

            self.eventBuffer.configure(
                batchingIntervalMs: config.batchingIntervalMs ?? 0,
                maxBufferSize: config.maxBufferSize ?? 1000,
                dispatcher: self.dispatcher,
                onFlush: { [deliveryGate = self.deliveryGate] events in
                    deliveryGate.batchSent(events)
                    onEvent(events)
                }
            )

            self.reconnectStrategy.configure(
                retryIntervalMs: config.retryIntervalMs,
                maxRetryIntervalMs: config.maxRetryIntervalMs,
                jitterFactor: config.jitterFactor,
                maxReconnectAttempts: config.maxReconnectAttempts,
                minStableConnectionMs: config.minStableConnectionMs
            )

            self.lifecycleManager?.stopObserving()
            let manager = SseLifecycleManager(
                dispatcher: self.dispatcher,
                onBackground: { [weak self] in self?.handleAppDidEnterBackground() },
                onForeground: { [weak self] in self?.handleAppWillEnterForeground() }
            )
            self.lifecycleManager = manager
            manager.startObserving()

            if config.monitorNetwork != false {
                self.startNetworkMonitoring()
            } else {
                self.stopNetworkMonitoring()
            }
        }
    }

    /// Sets the Last-Event-ID header to resume streaming from a specific event boundary.
    func setLastProcessedId(id: String) {
        dispatcher.async {
            self.lastProcessedId = id.isEmpty ? nil : id
        }
    }

    /// Replaces the static request headers; applies from the next connection attempt (including
    /// automatic reconnects and an attempt whose `onBeforeRequest` is still pending).
    func setHeaders(headers: [String: String]) throws {
        dispatcher.async {
            guard let config = self.config else { return }
            self.config = config.copyWith(headers: headers)
        }
    }

    /// Turns forwarding of `heartbeat` events (SSE `:` comments) to JS on or off.
    func setHeartbeatEventsEnabled(enabled: Bool) {
        dispatcher.async {
            self.heartbeatEventsEnabled = enabled
        }
    }

    /// Called on the JS thread after it has processed one `onEvent` batch.
    func acknowledgeBatch() {
        guard deliveryGate.batchDelivered() else { return }
        dispatcher.async {
            self.eventSource?.resumeReading()
        }
    }

    /// Fetches runtime metrics synchronously on the dispatcher to avoid data races.
    func getStats() throws -> SseStats {
        return dispatcher.sync {
            return metrics.toSseStats(eventBuffer: eventBuffer)
        }
    }

    /// Fetches the current connection state synchronously on the dispatcher to avoid data races.
    func getState() throws -> SseState {
        return dispatcher.sync {
            return currentState
        }
    }

    /// Begins connection establishment and resets retry counters.
    /// If the client is currently in a backoff reconnection delay, start() acts as an immediate "Retry Now",
    /// resetting the retry strategy and establishing connection immediately.
    func start() throws {
        let startBody = {
            if self.isRunning {
                if self.currentState == .reconnecting {
                    // Note: Incrementing connectionAttemptVersion invalidates in-flight callbacks from prior attempt.
                    // `establishConnection` cancels `interceptorTimeoutCancellable`; stale JS promises drop on check.
                    self.startConnectionAttempt(state: .connecting, resetRetryState: true)
                }
                return
            }

            guard self.config != nil else {
                throw RuntimeError("NitroSse not configured. Call setup() first.")
            }

            self.isRunning = true
            self.isDispatcherDestroyed = false
            self.startConnectionAttempt(state: .connecting, resetRetryState: true)
        }

        if dispatcher.isCurrentDispatcher() {
            try startBody()
        } else {
            try dispatcher.sync(startBody)
        }
    }

    /// Stops active network streaming and invalidates pending reconnection timers by incrementing attempt version.
    func stop() {
        let task = {
            if self.isRunning {
                self.metrics.recordUserStop()
            }
            self.connectionAttemptVersion += 1
            self.stopInternal()
        }
        if dispatcher.isCurrentDispatcher() {
            task()
        } else {
            dispatcher.async(task)
        }
    }

    /// Immediately flushes all buffered events to JavaScript via the bridge callback.
    func flush() {
        dispatcher.async {
            self.eventBuffer.flush()
        }
    }

    /// Teardown existing connection and initiate a new request attempt.
    func restart() {
        let task = {
            guard self.config != nil else { return }
            self.stopInternal(emitClosed: false)
            self.isRunning = true
            self.isReconnecting = true
            // An explicit restart grants a fresh retry budget (auth counter + backoff), matching start() and Web.
            self.startConnectionAttempt(state: .reconnecting, resetRetryState: true)
        }
        if dispatcher.isCurrentDispatcher() {
            task()
        } else {
            dispatcher.async(task)
        }
    }

    /// Indicates whether the client is currently running or reconnecting.
    func isActive() -> Bool {
        return dispatcher.sync {
            return isRunning
        }
    }
}

// MARK: - Network Monitoring & App Lifecycle Handling

extension NitroSse {
    private func startNetworkMonitoring() {
        dispatcher.assertOnQueue()
        guard networkMonitor == nil else { return }

        let monitor = SseNetworkMonitor(dispatcher: dispatcher) { [weak self] isSatisfied, interfaceChanged, _ in
            self?.handleNetworkChange(isSatisfied: isSatisfied, interfaceChanged: interfaceChanged)
        }
        self.networkMonitor = monitor
        monitor.start()
    }

    private func stopNetworkMonitoring() {
        dispatcher.assertOnQueue()
        networkChangeDebounceCancellable?.cancel()
        networkChangeDebounceCancellable = nil
        networkMonitor?.stop()
        networkMonitor = nil
    }

    internal func handleNetworkChange(isSatisfied: Bool, interfaceChanged: Bool) {
        dispatcher.assertOnQueue()

        if isSatisfied {
            if wasRunningBeforeNetworkLoss {
                networkChangeDebounceCancellable?.cancel()
                networkChangeDebounceCancellable = nil
                wasRunningBeforeNetworkLoss = false
                if lifecycleManager?.isAppInBackground == true && self.config?.backgroundExecution != true {
                    self.wasRunningBeforeHibernation = true
                } else if isRunning {
                    self.restart()
                } else {
                    try? self.start()
                }
            } else if isRunning && interfaceChanged {
                networkChangeDebounceCancellable?.cancel()
                let delay = Self.networkChangeDebounceInterval
                networkChangeDebounceCancellable = dispatcher.asyncAfter(delay: delay) { [weak self] in
                    guard let self = self, self.isRunning else { return }
                    self.networkChangeDebounceCancellable = nil
                    self.restart()
                }
            }
        } else {
            networkChangeDebounceCancellable?.cancel()
            networkChangeDebounceCancellable = nil
            if isRunning {
                wasRunningBeforeNetworkLoss = true
                self.updateState(.paused)
                self.hibernateConnection()
            }
        }
    }

    private func handleAppDidEnterBackground() {
        dispatcher.assertOnQueue()
        guard self.isRunning, let config = self.config else { return }

        if config.backgroundExecution == true {
            self.lifecycleManager?.beginBackgroundKeepAlive { [weak self] in
                guard let self = self, self.isRunning else { return }
                self.wasRunningBeforeHibernation = true
                self.updateState(.paused)
                self.hibernateConnection()
            }
            return
        }

        self.wasRunningBeforeHibernation = true
        self.updateState(.paused)
        self.hibernateConnection()
    }

    private func handleAppWillEnterForeground() {
        dispatcher.assertOnQueue()
        if self.wasRunningBeforeHibernation {
            self.wasRunningBeforeHibernation = false
            let isOnline = self.networkMonitor?.isPathSatisfied ?? true
            if isOnline {
                try? self.start()
            } else {
                self.wasRunningBeforeNetworkLoss = true
            }
        }
    }
}

// MARK: - Connection & Stop / Reconnect

extension NitroSse {
    /// Emits a `state` event when the state changes. `reconnecting` is repeated for every scheduled retry, which
    /// passes its `retryDelay` in seconds (automatic attempts do not report `connecting` in between), and when
    /// `restart()` replaces one: its reason is then gone.
    private func updateState(
        _ newState: SseState,
        reason: SseEventReason? = nil,
        retryDelay: TimeInterval? = nil
    ) {
        dispatcher.assertOnQueue()
        let replacesRetry = newState == .reconnecting && self.lastEmittedStateReason != nil
        guard self.currentState != newState || retryDelay != nil || replacesRetry else { return }

        self.currentState = newState
        self.lastEmittedStateReason = reason
        self.eventBuffer.push(
            SseEvent(
                type: .state,
                data: nil,
                id: nil,
                event: nil,
                message: nil,
                statusCode: nil,
                retry: nil,
                state: newState,
                reason: reason,
                retryDelayMs: retryDelay.map { $0 * 1000.0 },
                attempt: retryDelay.map { _ in Double(self.reconnectStrategy.currentReconnectAttempts) }
            )
        )
        // State events represent immediate connection lifecycle transitions and must be flushed
        // to JS immediately to prevent UI and React hook state desynchronization.
        self.eventBuffer.flush()
    }

    private func startConnectionAttempt(state: SseState, resetRetryState: Bool) {
        dispatcher.assertOnQueue()
        if resetRetryState {
            self.consecutiveAuthErrors = 0
            self.reconnectStrategy.reset()
        }
        self.connectionAttemptVersion += 1
        // start() while reconnecting ("Retry Now") can replace an attempt that is still in flight.
        self.eventSource?.stop()
        self.eventSource = nil
        self.finishActiveRequestInspector()
        self.updateState(state)
        self.establishConnection(attemptVersion: self.connectionAttemptVersion)
    }

    private func finishActiveRequestInspector() {
        if let rid = self.requestId {
            NitroSseNetworkInspector.reportResponseEnd(rid, encodedDataLength: Int(self.metrics.totalBytesReceived))
            self.requestId = nil
        }
    }

    private func teardownActiveTransport() {
        dispatcher.assertOnQueue()
        self.networkChangeDebounceCancellable?.cancel()
        self.networkChangeDebounceCancellable = nil
        self.interceptorTimeoutCancellable?.cancel()
        self.interceptorTimeoutCancellable = nil
        self.eventSource?.stop()
        self.eventSource = nil
        self.finishActiveRequestInspector()
        self.isRunning = false
        self.lifecycleManager?.cleanupBackgroundTask()
    }

    private func hibernateConnection() {
        dispatcher.assertOnQueue()
        guard self.isRunning else { return }

        self.connectionAttemptVersion += 1
        self.eventBuffer.flush()
        self.teardownActiveTransport()
    }

    /// Initiates an SSE connection attempt, invoking `onBeforeRequest` interceptor if configured.
    /// Ignores stale calls where `attemptVersion` no longer matches `self.connectionAttemptVersion`.
    private func establishConnection(attemptVersion: Int) {
        dispatcher.assertOnQueue()
        guard isRunning, let config = config, attemptVersion == self.connectionAttemptVersion else { return }

        if let interceptor = self.requestInterceptor {
            runInterceptor(interceptor, capturedConfig: config, attemptVersion: attemptVersion)
        } else {
            self.performEstablishConnection(attemptVersion: attemptVersion, connectionConfig: nil)
        }
    }

    /// 0 means no limit, as for the wait for the server's response.
    private func scheduleInterceptorTimeout(attemptVersion: Int, timeoutMs: Double) {
        self.interceptorTimeoutCancellable?.cancel()
        self.interceptorTimeoutCancellable = nil
        guard timeoutMs > 0 else { return }
        self.interceptorTimeoutCancellable = dispatcher.asyncAfter(delay: timeoutMs / 1000.0) { [weak self] in
            guard let self = self,
                  self.isRunning,
                  attemptVersion == self.connectionAttemptVersion,
                  self.interceptorTimeoutCancellable != nil else {
                return
            }
            self.interceptorTimeoutCancellable = nil
            let error = NSError(
                domain: nitroSseErrorDomain,
                code: -1,
                userInfo: [
                    NSLocalizedDescriptionKey: "onBeforeRequest interceptor timed out after \(timeoutMs) ms"
                ]
            )
            self.handleInterceptorError(error, attemptVersion: attemptVersion)
        }
    }

    private func runInterceptor(
        _ interceptor: () -> Promise<Promise<[String: String]>>,
        capturedConfig: SseConfig,
        attemptVersion: Int
    ) {
        let timeoutMs = capturedConfig.connectionTimeoutMs ?? 15000.0
        scheduleInterceptorTimeout(attemptVersion: attemptVersion, timeoutMs: timeoutMs)

        // A result that comes after the timeout is stale: the timeout has ended the attempt.
        let settleInterceptor: (@escaping (NitroSse) -> Void) -> Void = { [weak self] action in
            self?.dispatcher.async { [weak self] in
                guard let self = self,
                      self.isRunning,
                      attemptVersion == self.connectionAttemptVersion else {
                    return
                }
                self.interceptorTimeoutCancellable?.cancel()
                self.interceptorTimeoutCancellable = nil
                action(self)
            }
        }

        let safeHandleError: (Error) -> Void = { error in
            settleInterceptor { strongSelf in
                strongSelf.handleInterceptorError(error, attemptVersion: attemptVersion)
            }
        }

        interceptor().then { promise2 in
            promise2.then { newHeaders in
                settleInterceptor { strongSelf in
                    let baseConfig = strongSelf.config ?? capturedConfig
                    var mergedHeaders = baseConfig.headers ?? [:]
                    for (key, value) in newHeaders {
                        // Header names ignore case; with both keys kept, dictionary order would pick the value.
                        mergedHeaders = mergedHeaders.filter { $0.key.caseInsensitiveCompare(key) != .orderedSame }
                        mergedHeaders[key] = value
                    }
                    let connectionConfig = baseConfig.copyWith(headers: mergedHeaders)
                    strongSelf.performEstablishConnection(
                        attemptVersion: attemptVersion,
                        connectionConfig: connectionConfig
                    )
                }
            }.catch(safeHandleError)
        }.catch(safeHandleError)
    }

    private static func safeNonNegativeInt(_ value: Double?, defaultValue: Int) -> Int {
        guard let number = value, number.isFinite, number >= 0 else { return defaultValue }
        if number >= Double(Int.max) { return Int.max }
        return Int(number)
    }

    private func handleInterceptorError(_ error: Error, attemptVersion: Int) {
        dispatcher.assertOnQueue()
        guard self.isRunning, attemptVersion == self.connectionAttemptVersion else { return }
        let desc = error.localizedDescription
        // react-native-nitro-modules throws std::runtime_error from C++ when the Dispatcher is destroyed.
        // Message inspection is required as no specialized exception type is surfaced to Swift.
        if desc.contains("Dispatcher has already been destroyed") {
            self.isDispatcherDestroyed = true
            self.dispose()
            return
        }

        self.consecutiveAuthErrors += 1
        let limit = Self.safeNonNegativeInt(self.config?.maxAuthRetries, defaultValue: Self.defaultMaxAuthRetries)
        if self.consecutiveAuthErrors > limit {
            self.recordClientError(.authLimit)
            self.failAndStop(
                message: "Auth retry limit reached (\(limit)). Stopping.",
                reason: .authLimit
            )
            return
        }

        self.recordClientError(.interceptorError)
        self.pushErrorEvent(
            message: "Interceptor Error: \(error.localizedDescription)",
            reason: .interceptorError
        )
        self.scheduleAutomaticReconnect(isError: true, reason: .interceptorError, attemptVersion: attemptVersion)
    }

    private func performEstablishConnection(attemptVersion: Int, connectionConfig: SseConfig? = nil) {
        dispatcher.assertOnQueue()
        let activeConfig = connectionConfig ?? self.config
        guard isRunning, let config = activeConfig, attemptVersion == self.connectionAttemptVersion else { return }
        let targetUrlString = config.url
        let parsedUrl = URL(string: targetUrlString)
        let scheme = parsedUrl?.scheme?.lowercased()
        guard let url = parsedUrl, let validScheme = scheme, ["http", "https"].contains(validScheme) else {
            self.recordClientError(.invalidConfig)
            self.failAndStop(message: "Invalid URL: \(targetUrlString)", reason: .invalidConfig)
            return
        }

        self.metrics.recordConnectionAttemptStart(now: Date().timeIntervalSince1970 * 1000)
        self.currentAttemptHasParseError = false

        self.finishActiveRequestInspector()

        let request = SseConnectionHandler.createRequest(url: url, config: config, lastProcessedId: lastProcessedId)
        self.requestId = NitroSseNetworkInspector.reportRequestStart(request)

        self.eventSource = SseConnectionHandler.createEventSource(
            url: url,
            config: config,
            lastProcessedId: lastProcessedId,
            delegate: self,
            attemptVersion: attemptVersion,
            dispatcher: dispatcher,
            protocolClasses: self.protocolClasses
        )
    }

    private func stopInternal(emitClosed: Bool = true) {
        dispatcher.assertOnQueue()
        self.metrics.recordConnectionEnded()
        self.isReconnecting = false
        self.isRunning = false
        if emitClosed && !isDispatcherDestroyed && self.currentState != .failed {
            self.updateState(.closed)
        } else if isDispatcherDestroyed && self.currentState != .failed {
            // JS callback is unusable: record the terminal state silently so getState() stays accurate.
            self.currentState = .closed
        }
        if isDispatcherDestroyed {
            self.eventBuffer.clear()
            self.deliveryGate.reset()
        }
        self.wasRunningBeforeNetworkLoss = false
        self.wasRunningBeforeHibernation = false
        self.teardownActiveTransport()
        self.reconnectStrategy.reset()
    }

    private func failAndStop(
        message: String,
        reason: SseEventReason,
        statusCode: Double? = nil,
        data: String? = nil
    ) {
        dispatcher.assertOnQueue()
        self.connectionAttemptVersion += 1
        self.pushErrorEvent(message: message, statusCode: statusCode, reason: reason, data: data)
        self.updateState(.failed, reason: reason)
        self.stopInternal()
    }

    /// Stats for an error that did not come from the transport, which records its own failures: the error
    /// code is the event's `reason` (same on Android and Web).
    private func recordClientError(_ reason: SseEventReason) {
        self.metrics.recordError(errorCode: reason.stringValue, now: Date().timeIntervalSince1970 * 1000)
    }

    /// Monotonic dispatch clock (`DispatchTime`, excludes sleep) for session stability, unaffected by wall-clock
    /// changes. Not `ProcessInfo`'s uptime: that is an Apple required-reason API every host app would have to declare.
    static func monotonicNowMs() -> Double {
        return Double(DispatchTime.now().uptimeNanoseconds) / 1_000_000
    }

    /// Reconnects with exponential backoff coordinated externally via SseDispatcher and attemptVersion.
    private func scheduleAutomaticReconnect(
        isError: Bool,
        reason: SseEventReason,
        fixedDelay: TimeInterval? = nil,
        attemptVersion: Int
    ) {
        dispatcher.assertOnQueue()
        guard isRunning, attemptVersion == self.connectionAttemptVersion else { return }

        // A session that closed before proving stable is backed off like an error, even on a clean close.
        let stable = reconnectStrategy.settleSession(nowMs: Self.monotonicNowMs())
        let effectiveIsError = isError || !stable

        if reconnectStrategy.hasReachedMaxAttempts() {
            let maxAttempts = reconnectStrategy.maxReconnectAttempts
            recordClientError(.maxReconnectAttempts)
            failAndStop(
                message: "Max reconnection attempts reached (\(maxAttempts)).",
                reason: .maxReconnectAttempts
            )
            return
        }

        let delay: TimeInterval
        if let customDelay = fixedDelay {
            reconnectStrategy.recordAttempt()
            delay = customDelay
        } else {
            delay = reconnectStrategy.nextDelay(isError: effectiveIsError)
        }
        self.metrics.recordReconnectDelay(seconds: delay)

        // Increment connectionAttemptVersion before stopping eventSource to invalidate any in-flight
        // or asynchronous onError/onClosed callbacks triggered during shutdown/teardown.
        self.connectionAttemptVersion += 1
        let newVersion = self.connectionAttemptVersion
        self.isReconnecting = true
        self.updateState(.reconnecting, reason: reason, retryDelay: delay)
        eventSource?.stop()
        eventSource = nil
        dispatcher.asyncAfter(delay: delay) { [weak self] in
            guard let self = self, self.isRunning, newVersion == self.connectionAttemptVersion else { return }
            self.establishConnection(attemptVersion: newVersion)
        }
    }
}

// MARK: - SseConnectionDelegate

private extension HTTPURLResponse {
    var stringHeaders: [String: String] {
        return allHeaderFields.reduce(into: [:]) { $0["\($1.key)"] = "\($1.value)" }
    }
}

extension NitroSse: SseConnectionDelegate {
    func connectionDidOpen(response: HTTPURLResponse, attemptVersion: Int) {
        dispatcher.assertOnQueue()
        guard attemptVersion == self.connectionAttemptVersion else { return }
        self.reconnectStrategy.markSessionOpened(nowMs: Self.monotonicNowMs())
        self.consecutiveAuthErrors = 0
        let isReconnect = self.isReconnecting || self.currentState == .reconnecting
        self.isReconnecting = false
        self.metrics.recordOpen(
            statusCode: response.statusCode,
            isReconnect: isReconnect,
            now: Date().timeIntervalSince1970 * 1000
        )
        self.updateState(.open)

        NitroSseNetworkInspector.reportResponseStart(
            self.requestId,
            response: response,
            statusCode: response.statusCode,
            headers: response.stringHeaders
        )

        // WHATWG SSE spec: response headers are not exposed to JS listeners (`open` only carries statusCode).
        self.eventBuffer.push(
            SseEvent(
                type: .open,
                data: nil,
                id: nil,
                event: nil,
                message: nil,
                statusCode: Double(response.statusCode),
                retry: nil,
                state: nil,
                reason: nil,
                retryDelayMs: nil,
                attempt: nil
            )
        )
    }

    func connectionDidReceiveDataChunk(
        rawWireBytes: Int64,
        decompressedBytes: Int64?,
        attemptVersion: Int
    ) {
        dispatcher.assertOnQueue()
        guard attemptVersion == self.connectionAttemptVersion else { return }
        self.metrics.recordDataChunk(
            rawWireBytes: rawWireBytes,
            decompressedBytes: decompressedBytes,
            now: Date().timeIntervalSince1970 * 1000
        )
    }

    func connectionShouldPauseReading(attemptVersion: Int) -> Bool {
        dispatcher.assertOnQueue()
        guard attemptVersion == self.connectionAttemptVersion, self.deliveryGate.isPaused else { return false }
        // Reading goes on once JS has processed the backlog, so do not hold it until the batching interval ends.
        self.eventBuffer.flush()
        return true
    }

    func connectionDidParseLines(count: Int, attemptVersion: Int) {
        dispatcher.assertOnQueue()
        guard attemptVersion == self.connectionAttemptVersion else { return }
        self.metrics.recordLinesParsed(count)
    }

    func connectionDidEncounterParseError(attemptVersion: Int) {
        dispatcher.assertOnQueue()
        guard attemptVersion == self.connectionAttemptVersion else { return }
        self.metrics.recordParseError()
        self.currentAttemptHasParseError = true
    }

    func connectionDidClose(attemptVersion: Int) {
        dispatcher.assertOnQueue()
        guard attemptVersion == self.connectionAttemptVersion else { return }
        self.metrics.recordConnectionEnded()
        self.finishActiveRequestInspector()
        if self.isRunning {
            self.scheduleAutomaticReconnect(isError: false, reason: .serverClosed, attemptVersion: attemptVersion)
        }
    }

    func connectionDidReceiveMessage(eventType: String?, data: String, lastEventId: String?, attemptVersion: Int) {
        dispatcher.assertOnQueue()
        guard attemptVersion == self.connectionAttemptVersion else { return }
        self.reconnectStrategy.markDataReceived()
        let now = Date().timeIntervalSince1970 * 1000
        self.metrics.recordMessage(eventType: eventType, data: data, now: now)

        self.pushStreamEvent(
            SseEvent(
                type: .message,
                data: data,
                id: lastEventId,
                event: eventType,
                message: nil,
                statusCode: nil,
                retry: nil,
                state: nil,
                reason: nil,
                retryDelayMs: nil,
                attempt: nil
            )
        )
    }

    /// Buffers an event the server sent; unlike lifecycle events, these can pause reading.
    private func pushStreamEvent(_ event: SseEvent) {
        self.deliveryGate.received(event)
        self.eventBuffer.push(event)
    }

    func connectionDidReceiveComment(_ comment: String, attemptVersion: Int) {
        dispatcher.assertOnQueue()
        guard attemptVersion == self.connectionAttemptVersion else { return }
        let now = Date().timeIntervalSince1970 * 1000
        self.metrics.recordComment(comment, now: now)
        guard self.heartbeatEventsEnabled else { return }
        self.pushStreamEvent(
            SseEvent(
                type: .heartbeat,
                data: nil,
                id: nil,
                event: nil,
                message: comment,
                statusCode: nil,
                retry: nil,
                state: nil,
                reason: nil,
                retryDelayMs: nil,
                attempt: nil
            )
        )
    }

    func connectionDidReceiveRetry(retryMs: Int64, attemptVersion: Int) {
        dispatcher.assertOnQueue()
        guard attemptVersion == self.connectionAttemptVersion else { return }
        self.metrics.recordServerRetryDelay(retryMs)
        self.reconnectStrategy.updateRetryInterval(Double(retryMs))
    }

    func connectionDidUpdateLastEventId(id: String?, attemptVersion: Int) {
        dispatcher.assertOnQueue()
        guard self.isRunning, attemptVersion == self.connectionAttemptVersion else { return }
        let newId = (id?.isEmpty == false) ? id : nil
        if let idStr = newId, idStr != self.lastProcessedId {
            self.metrics.recordLastEventIdBytes(idStr)
        }
        self.lastProcessedId = newId
    }

    func connectionDidFail(error: Error, response: HTTPURLResponse?, errorBody: String?, attemptVersion: Int) {
        dispatcher.assertOnQueue()
        guard self.isRunning, attemptVersion == self.connectionAttemptVersion else { return }

        let context = SseFailureClassifier.buildContext(error: error, response: response, errorBody: errorBody)
        let category = SseFailureClassifier.disconnectCategory(
            for: context,
            hasAttemptParseError: self.currentAttemptHasParseError
        )
        let reason: SseDisconnectReason
        switch category {
        case .parserError: reason = .parserError
        case .serverError: reason = .serverError
        case .timeout: reason = .timeout
        case .networkError: reason = .networkError
        }
        self.metrics.recordFailure(
            statusCode: context.response?.statusCode,
            disconnectReason: reason,
            errorCode: SseFailureClassifier.errorCodeString(for: context),
            now: Date().timeIntervalSince1970 * 1000
        )
        reportFailureToInspector(response: response, httpStatusCode: context.httpStatusCode)

        let normalizedErrorBody = (errorBody?.isEmpty == false) ? errorBody : nil
        let policy = SseFailurePolicyInput(
            hasInterceptor: self.requestInterceptor != nil,
            nextAuthAttempt: self.consecutiveAuthErrors + 1,
            maxAuthRetries: Self.safeNonNegativeInt(
                self.config?.maxAuthRetries,
                defaultValue: Self.defaultMaxAuthRetries
            ),
            maxRetryIntervalSeconds: (self.config?.maxRetryIntervalMs ?? 30000.0) / 1000.0,
            // Read before scheduling a reconnect, which settles (consumes) the session.
            hasOpened: self.reconnectStrategy.hasOpenSession
        )
        applyFailureDecision(
            SseFailureClassifier.classify(context: context, policy: policy),
            errorBody: normalizedErrorBody,
            attemptVersion: attemptVersion
        )
    }

    private func applyFailureDecision(_ decision: SseFailureDecision, errorBody: String?, attemptVersion: Int) {
        let reason = decision.reason
        switch decision {
        case let .failAndStop(message, statusCode, _):
            self.failAndStop(message: message, reason: reason, statusCode: statusCode, data: errorBody)
        case let .authLimitReached(message, statusCode):
            self.consecutiveAuthErrors += 1
            self.failAndStop(message: message, reason: reason, statusCode: statusCode, data: errorBody)
        case let .authRetry(message, statusCode):
            self.consecutiveAuthErrors += 1
            pushErrorEvent(message: message, statusCode: statusCode, reason: reason, data: errorBody)
            self.scheduleAutomaticReconnect(isError: true, reason: reason, attemptVersion: attemptVersion)
        case let .retryAfter(message, statusCode, delaySeconds):
            pushErrorEvent(
                message: message,
                statusCode: statusCode,
                reason: reason,
                retry: delaySeconds * 1000.0,
                data: errorBody
            )
            self.scheduleAutomaticReconnect(
                isError: true,
                reason: reason,
                fixedDelay: delaySeconds,
                attemptVersion: attemptVersion
            )
        case let .transientRetry(message, statusCode, _):
            pushErrorEvent(message: message, statusCode: statusCode, reason: reason, data: errorBody)
            self.scheduleAutomaticReconnect(isError: true, reason: reason, attemptVersion: attemptVersion)
        }
    }

    /// `statusCode` reaches JS only when it is a real HTTP status: a non-positive value becomes `nil`.
    private func pushErrorEvent(
        message: String,
        statusCode: Double? = nil,
        reason: SseEventReason,
        retry: Double? = nil,
        data: String? = nil
    ) {
        self.eventBuffer.push(
            SseEvent(
                type: .error,
                data: data,
                id: nil,
                event: nil,
                message: message,
                statusCode: statusCode.flatMap { $0 > 0 ? $0 : nil },
                retry: retry,
                state: nil,
                reason: reason,
                retryDelayMs: nil,
                attempt: nil
            )
        )
    }

    private func reportFailureToInspector(response: HTTPURLResponse?, httpStatusCode: Int?) {
        // Only report response start if an actual HTTP error response arrived (200 is reported in connectionDidOpen)
        if let response = response, let http = httpStatusCode {
            NitroSseNetworkInspector.reportResponseStart(
                self.requestId,
                response: response,
                statusCode: http,
                headers: response.stringHeaders
            )
        }
        NitroSseNetworkInspector.reportRequestFailed(self.requestId)
        self.requestId = nil
    }
}
