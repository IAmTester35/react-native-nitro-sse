package com.margelo.nitro.nitrosse

import android.net.NetworkCapabilities
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import androidx.lifecycle.ProcessLifecycleOwner
import com.facebook.proguard.annotations.DoNotStrip
import com.margelo.nitro.NitroModules
import com.margelo.nitro.core.Promise
import java.lang.ref.WeakReference
import java.util.Locale
import java.util.UUID
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import okhttp3.OkHttpClient
import okhttp3.Response
import okio.utf8Size

/**
 * Core Android implementation of [HybridNitroSseSpec] managing Server-Sent Events (SSE).
 *
 * Coordinates OkHttp SSE connection state, exponential backoff retries, event buffering,
 * network interface transitions, and Android app lifecycle hibernation.
 *
 * Threading & Synchronization Model:
 * - [SseDispatcher] (dedicated [HandlerThread]): Serializes asynchronous connection workflows,
 *   reconnection scheduling, backoff timers, and event buffering/flushing.
 * - Intrinsic Monitor ([synchronized]): Guards shared mutable state (metrics, active config,
 *   timestamps) to enable thread-safe synchronous reads from the JS/JSI thread (e.g. [getStats])
 *   and high-throughput in-line metric updates from OkHttp network callbacks without creating
 *   excessive Runnable allocations on the dispatcher.
 * - Lock-free & Atomic Primitives ([AtomicBoolean], [AtomicInteger], [@Volatile]): Guarantee immediate
 *   cross-thread visibility and atomic state transitions for lifecycle flags ([isRunning], [requestId]).
 */
@DoNotStrip
@Suppress("TooManyFunctions", "LargeClass")
class NitroSse @DoNotStrip constructor() : HybridNitroSseSpec(), SseConnectionDelegate {

    // Secondary constructor for unit testing to inject virtual-time dispatchers without spawning HandlerThreads
    internal constructor(dispatcher: SseDispatcher) : this() {
        this.sseDispatcher = dispatcher
    }
    @Volatile
    private var client: OkHttpClient? = null
    private var eventSource: SseEventSource? = null
    private var config: SseConfig? = null
    // Marked @Volatile to guarantee cross-thread memory visibility between calling thread stop()/dispose()
    // and sseDispatcher/OkHttp callback execution threads without stale reads.
    @Volatile
    private var requestId: String? = null
    
    private val isRunning = AtomicBoolean(false)
    /**
     * Indicates whether the underlying React Native JS Dispatcher/CallInvoker has been destroyed
     * (e.g. during Fast Refresh, bundle reload, or host teardown).
     * Marked @Volatile to guarantee cross-thread memory visibility between sseDispatcher background
     * thread, network callbacks, and JS/Main threads without stale CPU cache reads.
     */
    @Volatile
    private var isDispatcherDestroyed = false
    /** Whether comments are forwarded to JS as `heartbeat` events; written on the JS thread, read on OkHttp's. */
    @Volatile
    private var heartbeatEventsEnabled = false
    /** Resume after the app returns to the foreground. Guarded by the instance monitor. */
    private var wasRunningBeforePaused = false
    private val consecutiveAuthErrors = AtomicInteger(0)
    
    private var sseDispatcherThread: HandlerThread? = null
    internal var sseDispatcher: SseDispatcher? = null
    internal val metrics = SseMetrics()

    private val connectionAttemptVersion = AtomicInteger(0)
    private var lastCleanupVersion = 0
    private var lastProcessedId: String? = null
    private var currentState = AtomicReference(SseState.IDLE)
    /**
     * Reason carried by the last emitted `state` event, or null once [restart] made it obsolete.
     * Guarded by the instance monitor (see [updateState]).
     */
    private var lastEmittedStateReason: SseEventReason? = null
    /** Resume after the network returns. Guarded by the instance monitor. */
    private var wasRunningBeforeNetworkLoss = false
    /** The network monitor reported a loss and no return yet. Guarded by the instance monitor. */
    private var isNetworkLost = false
    private var interceptorTimeoutRunnable: Runnable? = null
    private var networkRestartRunnable: Runnable? = null
    private val isDisposed = AtomicBoolean(false)
    /// Dynamic request interceptor decoupled from SseConfig (v3.0)
    private var requestInterceptor: (() -> Promise<Promise<Map<String, String>>>)? = null

    private lateinit var eventBuffer: SseEventBuffer
    private val eventInbox = SseEventInbox(::deliverStreamItem)
    private val reconnectStrategy = SseReconnectStrategy()
    private var networkMonitor: SseNetworkMonitor? = null
    private var lifecycleManager: SseLifecycleManager? = null
    private val deliveryGate = SseDeliveryGate()
    private val connectionHandler = SseConnectionHandler(this, deliveryGate)
    private val mainDispatcher = AndroidSseDispatcher(Handler(Looper.getMainLooper()))

    companion object {
        private const val NETWORK_CHANGE_DEBOUNCE_MS = 1000L
        private const val DEFAULT_MAX_AUTH_RETRIES = 3
        private const val DEFAULT_MAX_BUFFER_SIZE = 1000
        private const val DEFAULT_RETRY_INTERVAL_MS = 1000.0
        private const val DEFAULT_MAX_RETRY_INTERVAL_MS = 30000.0
        private const val DEFAULT_JITTER_FACTOR = 0.5
        private const val DEFAULT_MIN_STABLE_CONNECTION_MS = 10000.0
        private const val NANOS_PER_MILLI = 1_000_000L
        private const val DEFAULT_CONNECT_TIMEOUT_MS = 15000.0
        private const val DEFAULT_READ_TIMEOUT_MS = 300000.0
    }

    override fun setup(
        config: SseConfig,
        onEvent: (events: Array<SseEvent>) -> Unit,
        onBeforeRequest: (() -> Promise<Promise<Map<String, String>>>)?
    ) {
        synchronized(this) {
            this.config = config
            this.requestInterceptor = onBeforeRequest
            // Resume from the first Last-Event-ID header, if any (empty -> null).
            this.lastProcessedId = config.headers?.entries?.firstOrNull {
                it.key.equals("Last-Event-ID", ignoreCase = true)
            }?.value?.takeIf { it.isNotEmpty() }

            ensureDispatcherAndEventBuffer(config) { events -> sendBatchToJs(events, onEvent) }

            // Custom backoff guarantees cross-platform parity and lifecycle coordination.
            reconnectStrategy.configure(
                config.retryIntervalMs ?: DEFAULT_RETRY_INTERVAL_MS,
                config.maxRetryIntervalMs ?: DEFAULT_MAX_RETRY_INTERVAL_MS,
                config.jitterFactor ?: DEFAULT_JITTER_FACTOR,
                (config.maxReconnectAttempts ?: SseHttpStatus.UNKNOWN_DOUBLE).toInt(),
                config.minStableConnectionMs ?: DEFAULT_MIN_STABLE_CONNECTION_MS
            )

            configureHttpClient(config)
            configureLifecycleAndNetwork(config)
        }
    }

    private fun ensureDispatcherAndEventBuffer(
        config: SseConfig,
        onEvent: (events: Array<SseEvent>) -> Unit
    ) {
        if (sseDispatcher == null) {
            sseDispatcherThread = HandlerThread("NitroSseThread").apply { start() }
            sseDispatcher = AndroidSseDispatcher(Handler(sseDispatcherThread!!.looper))
        }

        eventBuffer = SseEventBuffer(onEvent, sseDispatcher!!)
        eventBuffer.onFlushError = { e -> handleRuntimeOrFlushError(e) }
        eventBuffer.configure(
            config.batchingIntervalMs ?: 0.0,
            config.maxBufferSize?.toInt() ?: DEFAULT_MAX_BUFFER_SIZE
        )
    }

    /** Tracks the batch until [acknowledgeBatch]; a batch that could not be sent will never be acknowledged. */
    @Suppress("TooGenericExceptionCaught")
    private fun sendBatchToJs(events: Array<SseEvent>, onEvent: (events: Array<SseEvent>) -> Unit) {
        deliveryGate.batchSent(events)
        try {
            onEvent(events)
        } catch (e: Exception) {
            deliveryGate.batchDelivered()
            throw e
        }
    }

    private fun configureHttpClient(config: SseConfig) {
        this.client = OkHttpClient.Builder()
            .addNetworkInterceptor(InspectorNetworkInterceptor())
            .connectTimeout(
                (config.connectionTimeoutMs ?: DEFAULT_CONNECT_TIMEOUT_MS).toLong(),
                TimeUnit.MILLISECONDS
            )
            .readTimeout(
                (config.readTimeoutMs ?: DEFAULT_READ_TIMEOUT_MS).toLong(),
                TimeUnit.MILLISECONDS
            )
            .retryOnConnectionFailure(true)
            .build()
    }

    private fun configureLifecycleAndNetwork(config: SseConfig) {
        val weakThis = WeakReference(this)
        val manager = SseLifecycleManager(
            lifecycleProvider = { ProcessLifecycleOwner.get().lifecycle },
            mainDispatcher = mainDispatcher,
            sseDispatcher = sseDispatcher!!,
            onBackground = { weakThis.get()?.handleAppBackground() },
            onForeground = { weakThis.get()?.handleAppForeground() }
        )
        lifecycleManager = manager
        manager.startObserving()

        if (config.monitorNetwork != false) {
            sseDispatcher?.post { startNetworkMonitoring() }
        }
    }

    private fun startNetworkMonitoring() {
        val context = NitroModules.applicationContext ?: return
        val dispatcher = sseDispatcher ?: return
        val monitor = networkMonitor ?: run {
            val weakThis = WeakReference(this)
            SseNetworkMonitor(context, dispatcher) { isAvailable, interfaceChanged, capabilities ->
                weakThis.get()?.handleNetworkChange(isAvailable, interfaceChanged, capabilities)
            }.also { networkMonitor = it }
        }
        monitor.start()
    }

    internal fun handleNetworkChange(
        isAvailable: Boolean,
        interfaceChanged: Boolean,
        capabilities: NetworkCapabilities? = null
    ) {
        if (isAvailable && capabilities != null) synchronized(this) {
            isNetworkLost = false
            if (wasRunningBeforeNetworkLoss) {
                cancelNetworkRestartDebounce()
                wasRunningBeforeNetworkLoss = false
                if (lifecycleManager?.isAppInBackground == true && !isBackgroundExecutionEnabled()) {
                    wasRunningBeforePaused = true
                } else {
                    // Does nothing if the app called start() while offline and that attempt is still connecting
                    // (iOS restarts it). Not worth a restart: it connects, or fails and is retried.
                    start()
                }
            } else if (isRunning.get() && interfaceChanged) {
                cancelNetworkRestartDebounce()
                val runnable = Runnable {
                    networkRestartRunnable = null
                    synchronized(this) { if (isRunning.get()) restart() }
                }
                networkRestartRunnable = runnable
                sseDispatcher?.postDelayed(runnable, NETWORK_CHANGE_DEBOUNCE_MS)
            }
        } else if (!isAvailable) {
            cancelNetworkRestartDebounce()
            // Not one lock with hibernate(): a start() in between is paused by it, as any running stream.
            synchronized(this) { isNetworkLost = true }
            hibernate { wasRunningBeforeNetworkLoss = true }
        }
    }

    private fun handleAppForeground() {
        synchronized(this) {
            if (wasRunningBeforePaused) {
                wasRunningBeforePaused = false
                // Without a network the attempt would fail: stay paused until it returns (same on iOS).
                if (isNetworkLost) wasRunningBeforeNetworkLoss = true else start()
            }
        }
    }

    private fun handleAppBackground() {
        if (isBackgroundExecutionEnabled()) return
        hibernate { wasRunningBeforePaused = true }
    }

    /**
     * Reads [SseConfig.backgroundExecution] under the instance monitor, since [config] is written
     * from the JS thread ([setup], [setHeaders], [dispose]) while this is read on [sseDispatcher].
     */
    private fun isBackgroundExecutionEnabled(): Boolean =
        synchronized(this) { config?.backgroundExecution == true }

    /**
     * Pauses the active stream (network loss or app background) and invalidates in-flight attempts.
     * [markForResume] sets the caller's resume-intent flag ([wasRunningBeforeNetworkLoss] / [wasRunningBeforePaused]).
     * It runs under the same lock as the [isRunning] check, so a concurrent [stop] is never undone by a later resume.
     * Always invoked on [sseDispatcher].
     */
    private inline fun hibernate(markForResume: () -> Unit) {
        synchronized(this) {
            if (!isRunning.getAndSet(false)) return
            markForResume()
            connectionAttemptVersion.incrementAndGet()
            performInternalCleanup()
            updateState(SseState.PAUSED)
        }
    }

    override fun setLastProcessedId(id: String) {
        synchronized(this) {
            this.lastProcessedId = id.ifEmpty { null }
        }
    }

    /**
     * Replaces the static request headers; applies from the next connection attempt (including
     * automatic reconnects and an attempt whose `onBeforeRequest` is still pending).
     */
    override fun setHeaders(headers: Map<String, String>) {
        synchronized(this) {
            this.config?.let { this.config = it.copy(headers = headers) }
        }
    }

    override fun setHeartbeatEventsEnabled(enabled: Boolean) {
        heartbeatEventsEnabled = enabled
    }

    override fun acknowledgeBatch() {
        deliveryGate.batchDelivered()
    }

    override fun getStats(): SseStats {
        val buffered: Double
        val peak: Double
        val flushes: Double
        val overflows: Double
        synchronized(this) {
            buffered = if (::eventBuffer.isInitialized) eventBuffer.getEventsBuffered().toDouble() else 0.0
            peak = if (::eventBuffer.isInitialized) eventBuffer.getPeakBufferedEvents().toDouble() else 0.0
            flushes = if (::eventBuffer.isInitialized) eventBuffer.getBufferFlushCount().toDouble() else 0.0
            overflows = if (::eventBuffer.isInitialized) eventBuffer.getBufferOverflowCount().toDouble() else 0.0
        }
        return metrics.toSseStats(buffered, peak, flushes, overflows)
    }

    override fun getState(): SseState {
        return currentState.get()
    }

    /**
     * Emits a `state` event when the state changes. RECONNECTING is repeated for every scheduled retry, which
     * passes its [retryDelayMs] (automatic attempts do not report CONNECTING in between), and when [restart]
     * replaces one: its reason is then gone.
     * Called from the JS thread and [sseDispatcher], so the state swap, the comparison, and the push happen under
     * one lock: JS receives the changes in the order they were made.
     * The flush also runs under that lock. This cannot deadlock, because Nitro calls the JS callback
     * asynchronously. Flushing after the lock would need a change in every caller and gain little: it only
     * happens when the state changes.
     * Only [sseDispatcher] passes a [retryDelayMs]: it owns the attempt counter.
     *
     * [errors] are the `error` events that cause the transition. They are sent after the swap: their listeners
     * run on the JS thread at any moment from then on, and may read the state or call [start].
     */
    private fun updateState(
        newState: SseState,
        reason: SseEventReason? = null,
        errors: List<SseEvent> = emptyList(),
        retryDelayMs: Long? = null
    ) = synchronized(this) {
        val oldState = currentState.getAndSet(newState)
        val replacesRetry = newState == SseState.RECONNECTING && lastEmittedStateReason != null
        val shouldEmit = oldState != newState || retryDelayMs != null || replacesRetry
        if (shouldEmit) lastEmittedStateReason = reason
        if (!::eventBuffer.isInitialized) return
        errors.forEach(eventBuffer::push)
        if (shouldEmit) {
            val attempt = retryDelayMs?.let { reconnectStrategy.currentReconnectAttempts.toDouble() }
            eventBuffer.push(
                SseEvent(
                    SseEventType.STATE,
                    null,
                    null,
                    null,
                    null,
                    null,
                    null,
                    newState,
                    reason,
                    retryDelayMs?.toDouble(),
                    attempt
                )
            )
            // State events represent immediate connection lifecycle transitions and must be flushed
            // to JS immediately to prevent UI and React hook state desynchronization.
            eventBuffer.flush()
        }
    }

    override fun start() {
        checkNotNull(synchronized(this) { config }) {
            "NitroSse not configured. Call setup() first."
        }

        val version: Int
        val retiredRequestId: String?
        synchronized(this) {
            // While waiting in the backoff reconnect loop, start() acts as an immediate "Retry Now": it cancels the
            // pending delay, resets the backoff counter, and attempts a connection immediately.
            if (!isRunning.compareAndSet(false, true) && currentState.get() != SseState.RECONNECTING) return
            isDispatcherDestroyed = false
            consecutiveAuthErrors.set(0)
            version = connectionAttemptVersion.incrementAndGet()
            retiredRequestId = detachActiveRequest()
            updateState(SseState.CONNECTING)
        }
        reportRequestEnd(retiredRequestId)
        sseDispatcher?.post { connectWithFreshBackoff(version) }
    }

    /**
     * Resets backoff counters and performs a connection attempt for [version]. Must run on [sseDispatcher].
     * A newer cycle may already be connected when a queued call runs, so a stale one must not touch anything.
     */
    private fun connectWithFreshBackoff(version: Int) {
        if (!isRunning.get() || version != connectionAttemptVersion.get()) return
        reconnectStrategy.reset()
        performConnection(version)
    }

    private fun performConnection(version: Int) {
        // Discard attempt if state has changed or a newer connection cycle was initiated
        if (!isRunning.get() || version != connectionAttemptVersion.get()) return
        
        val (currentConfig, interceptor) = synchronized(this) {
            val cfg = config ?: return
            Pair(cfg, requestInterceptor)
        }
        
        if (interceptor != null) {
            executeWithInterceptor(interceptor, currentConfig, version)
        } else {
            executeConnection(version, null)
        }
    }

    @Suppress("TooGenericExceptionCaught")
    private fun executeWithInterceptor(
        interceptor: () -> Promise<Promise<Map<String, String>>>,
        currentConfig: SseConfig,
        version: Int
    ) {
        val interceptorCompleted = AtomicBoolean(false)
        val timeoutMs = (currentConfig.connectionTimeoutMs ?: DEFAULT_CONNECT_TIMEOUT_MS).toLong()

        val safeHandleError: (Throwable) -> Unit = { error ->
            if (interceptorCompleted.compareAndSet(false, true)) {
                handleInterceptorError(error, version)
            }
        }

        // Proactively cancel any previous in-flight interceptor timeout runnable
        interceptorTimeoutRunnable?.let { sseDispatcher?.removeCallbacks(it) }
        val timeoutRunnable = Runnable {
            safeHandleError(Exception("onBeforeRequest timed out"))
        }
        interceptorTimeoutRunnable = timeoutRunnable

        // Enforce timeout guard on JS onBeforeRequest promise to prevent connection hangs.
        // 0 means no limit, as for OkHttp's connect timeout.
        if (timeoutMs > 0) sseDispatcher?.postDelayed(timeoutRunnable, timeoutMs)

        try {
            // Safe-calls (?.) protect against null/unmocked Promise chains in unit tests and JS bridging.
            interceptor.invoke()?.then { promise2 ->
                promise2?.then { newHeaders ->
                    sseDispatcher?.post {
                        if (!isRunning.get() || version != connectionAttemptVersion.get()) return@post
                        if (interceptorCompleted.compareAndSet(false, true)) {
                            interceptorTimeoutRunnable?.let { sseDispatcher?.removeCallbacks(it) }
                            interceptorTimeoutRunnable = null
                            val connectionConfig = synchronized(this) {
                                val base = config ?: return@post
                                // Names ignore case: a leftover static Content-Type would type the POST body.
                                val kept = base.headers.orEmpty().filterKeys { key ->
                                    newHeaders.keys.none { it.equals(key, ignoreCase = true) }
                                }
                                base.copy(headers = kept + newHeaders)
                            }
                            executeConnection(version, connectionConfig)
                        }
                    }
                }?.catch(safeHandleError)
            }?.catch(safeHandleError)
        } catch (e: Throwable) {
            safeHandleError(e)
        }
    }

    /**
     * Detects the React Native / Nitro "JS Dispatcher destroyed" runtime error (Fast Refresh, bundle reload,
     * host teardown). Originates from third-party C++ (no typed exception available), so message matching
     * is centralized here as the single source of truth.
     */
    private fun isJsDispatcherDestroyedError(t: Throwable?): Boolean =
        t?.message?.contains("Dispatcher has already been destroyed", ignoreCase = true) == true

    private fun handleRuntimeOrFlushError(t: Throwable?) {
        if (isJsDispatcherDestroyedError(t)) {
            this.isDispatcherDestroyed = true
            dispose()
        }
    }

    private fun handleInterceptorError(t: Throwable?, version: Int) {
        // May be invoked from the Promise callback thread; hop to sseDispatcher before touching
        // dispatcher-confined state (interceptorTimeoutRunnable). Stale attempts must not cancel a newer
        // attempt's timeout, which is why removal happens after the version guard.
        sseDispatcher?.post {
            if (!isRunning.get() || version != connectionAttemptVersion.get()) return@post
            interceptorTimeoutRunnable?.let { sseDispatcher?.removeCallbacks(it) }
            interceptorTimeoutRunnable = null
            
            if (isJsDispatcherDestroyedError(t)) {
                this.isDispatcherDestroyed = true
                dispose()
                return@post
            }
            
            val maxRetries = synchronized(this@NitroSse) {
                config?.maxAuthRetries?.toInt() ?: DEFAULT_MAX_AUTH_RETRIES
            }
            val retries = consecutiveAuthErrors.incrementAndGet()
            if (retries > maxRetries) {
                recordClientError(SseEventReason.AUTH_LIMIT)
                val error = errorEvent(
                    "Auth retry limit reached ($maxRetries). Stopping.",
                    null,
                    SseEventReason.AUTH_LIMIT
                )
                failAndStop(version, SseEventReason.AUTH_LIMIT, listOf(error))
                return@post
            }

            recordClientError(SseEventReason.INTERCEPTOR_ERROR)
            val error = errorEvent("Interceptor Error: ${t?.message}", null, SseEventReason.INTERCEPTOR_ERROR)
            scheduleReconnect(true, SseEventReason.INTERCEPTOR_ERROR, version, error)
        }
    }

    @Suppress("TooGenericExceptionCaught")
    private fun executeConnection(version: Int, connectionConfig: SseConfig? = null) {
        val currentConfig: SseConfig
        val currentLastId: String?
        val oldRequestId: String?
        val newRequestId = UUID.randomUUID().toString()
        val safeClient: OkHttpClient

        synchronized(this) {
            if (!isRunning.get() || config == null || version != connectionAttemptVersion.get()) return
            currentConfig = connectionConfig ?: config!!
            currentLastId = lastProcessedId
            safeClient = client ?: return

            oldRequestId = requestId
            metrics.accumulateGzipRawBytesOffset(oldRequestId)
            requestId = newRequestId

            eventSource?.cancel()
            eventSource = null

            metrics.recordConnectionAttemptStart(System.currentTimeMillis().toDouble())
        }

        oldRequestId?.let {
            NetworkInspector.reportResponseEnd(it, metrics.getTotalBytesReceived())
            SseNetworkMetricsTracker.clear(it)
        }

        try {
            val request = SseConnectionHandler.buildRequest(currentConfig, currentLastId, newRequestId)
            NetworkInspector.reportRequestStart(newRequestId, request)

            val newEventSource = connectionHandler.createEventSource(
                safeClient,
                request,
                newRequestId,
                currentLastId
            )
            synchronized(this) {
                // Ensure socket is cancelled if stop() or dispose() raced with socket initialization
                if (!isRunning.get() || version != connectionAttemptVersion.get()) {
                    newEventSource.cancel()
                } else {
                    eventSource = newEventSource
                }
            }
        } catch (e: Exception) {
            // Handles IllegalArgumentException (URL/headers), NullPointerException, and IllegalStateException
            // without catching/suppressing fatal JVM errors (e.g. OutOfMemoryError, VirtualMachineError).
            recordClientError(SseEventReason.INVALID_CONFIG)
            failAndStop(
                version,
                SseEventReason.INVALID_CONFIG,
                listOf(errorEvent("Invalid connection request: ${e.message}", null, SseEventReason.INVALID_CONFIG))
            )
        }
    }

    override fun connectionDidOpen(response: Response, requestId: String) {
        sseDispatcher?.post {
            // Checked and applied together: JS must not stop or restart the client in between.
            synchronized(this@NitroSse) {
                if (requestId == this@NitroSse.requestId) handleOpen(response)
            }
        }
    }

    /** Must be called with the instance monitor held. */
    private fun handleOpen(response: Response) {
        consecutiveAuthErrors.set(0)
        reconnectStrategy.markSessionOpened(monotonicNowMs())
        metrics.recordOpen(
            statusCode = response.code,
            isReconnect = currentState.get() == SseState.RECONNECTING,
            now = System.currentTimeMillis().toDouble()
        )
        updateState(SseState.OPEN)
        val statusCode = response.code.toDouble()
        eventBuffer.push(
            SseEvent(SseEventType.OPEN, null, null, null, null, statusCode, null, null, null, null, null)
        )
    }

    override fun connectionDidReceiveDataChunk(decompressedBytes: Long, requestId: String) {
        synchronized(this) {
            if (requestId != this.requestId) return
            metrics.recordDataChunk(decompressedBytes, requestId, System.currentTimeMillis().toDouble())
        }
    }

    override fun connectionDidParseLines(count: Int, requestId: String) {
        synchronized(this) {
            if (requestId != this.requestId) return
            metrics.recordLinesParsed(count)
        }
    }

    override fun connectionDidEncounterParseError(requestId: String) {
        synchronized(this) {
            if (requestId != this.requestId) return
            metrics.recordParseError()
        }
    }

    override fun connectionDidReceiveMessage(
        id: String?,
        type: String?,
        data: String,
        requestId: String,
        updatesLastEventId: Boolean
    ) {
        if (requestId != this@NitroSse.requestId) return
        // Spec-compliant logical byte accounting (UTF-8 payload: data + event + id + comment).
        // Matches iOS (NitroSse.swift) and Web (FetchSseDriver.ts). Raw wire headers/framing
        // are intentionally excluded to maintain cross-platform parity.
        val encodedDataSize = data.utf8Size()
        val eventTypeSize = if (type != null && type != "message") type.utf8Size() else 0L

        synchronized(this@NitroSse) {
            if (requestId != this@NitroSse.requestId) return
            metrics.recordMessage(encodedDataSize, eventTypeSize, System.currentTimeMillis().toDouble())
        }
        val event = SseEvent(SseEventType.MESSAGE, data, id, type, null, null, null, null, null, null, null)
        enqueueStreamItem(requestId, SseStreamItem(event, updatesLastEventId, id))
    }

    /** Messages, heartbeats, and ID updates share one inbox so that they take effect in stream order. */
    private fun enqueueStreamItem(requestId: String, item: SseStreamItem) {
        sseDispatcher?.let {
            val pausesReader = item.event != null && deliveryGate.received(item.event)
            eventInbox.add(requestId, item, it)
            // Reading goes on once JS has processed the backlog, so do not hold it until the batching interval ends.
            if (pausesReader) it.post { eventBuffer.flush() }
        }
    }

    /** Runs on [sseDispatcher]. Checked per item: a listener can stop or restart the stream mid-batch. */
    private fun deliverStreamItem(requestId: String, item: SseStreamItem) {
        // Checked and committed together: from here on this event is delivered, whatever JS does meanwhile.
        val isCurrent = synchronized(this) {
            val matches = requestId == this.requestId
            if (matches && item.updatesLastEventId) commitLastEventId(item.lastEventId)
            matches
        }
        val event = item.event ?: return
        if (!isCurrent) {
            deliveryGate.dropped(event)
            return
        }
        if (event.type == SseEventType.MESSAGE) {
            reconnectStrategy.markDataReceived()
        }
        eventBuffer.push(event)
    }

    /** Must be called with the instance monitor held. */
    private fun commitLastEventId(id: String?) {
        val newId = id?.takeIf { it.isNotEmpty() }
        if (newId != null && newId != lastProcessedId) {
            metrics.recordLastEventIdBytes(newId.utf8Size())
        }
        lastProcessedId = newId
    }

    override fun connectionDidReceiveComment(comment: String, requestId: String) {
        if (requestId != this@NitroSse.requestId) return
        val commentBytes = comment.utf8Size()
        synchronized(this@NitroSse) {
            if (requestId != this@NitroSse.requestId) return
            metrics.recordComment(commentBytes, System.currentTimeMillis().toDouble())
        }
        if (heartbeatEventsEnabled) {
            val event =
                SseEvent(SseEventType.HEARTBEAT, null, null, null, comment, null, null, null, null, null, null)
            enqueueStreamItem(requestId, SseStreamItem(event))
        }
    }

    override fun connectionDidReceiveRetry(retryMs: Long, requestId: String) {
        synchronized(this@NitroSse) {
            if (requestId != this@NitroSse.requestId) return
            metrics.recordServerRetryDelay(retryMs)
        }
        // reconnectStrategy is confined to sseDispatcher (nextDelay/reset run there); FIFO ordering
        // guarantees this update lands before any subsequent close/fail callback from the same stream.
        sseDispatcher?.post {
            if (requestId != this@NitroSse.requestId) return@post
            reconnectStrategy.updateRetryInterval(retryMs.toDouble())
        }
    }

    override fun connectionDidUpdateLastEventId(id: String?, requestId: String) {
        if (requestId != this.requestId) return
        enqueueStreamItem(requestId, SseStreamItem(event = null, updatesLastEventId = true, lastEventId = id))
    }

    private fun clearFailedRequestAndReportInspector() {
        val currentRequestId = synchronized(this) {
            val id = this.requestId
            metrics.accumulateGzipRawBytesOffset(id)
            this.requestId = null
            id
        }
        currentRequestId?.let {
            NetworkInspector.reportRequestFailed(it, false)
            SseNetworkMetricsTracker.clear(it)
        }
    }

    /** `statusCode` reaches JS only when it is a real HTTP status: a non-positive value becomes `null`. */
    private fun errorEvent(
        message: String,
        statusCode: Double?,
        reason: SseEventReason,
        retry: Double? = null,
        data: String? = null
    ): SseEvent {
        val httpStatus = statusCode?.takeIf { it > 0 }
        return SseEvent(SseEventType.ERROR, data, null, null, message, httpStatus, retry, null, reason, null, null)
    }

    private fun applyFailureDecision(decision: SseFailureDecision, errorBody: String?, attemptVersion: Int) {
        val reason = decision.reason
        val retryDelay = (decision as? SseFailureDecision.RetryAfter)?.delayMs
        val error = errorEvent(decision.message, decision.statusCode, reason, retryDelay?.toDouble(), errorBody)
        if (decision is SseFailureDecision.AuthRetry || decision is SseFailureDecision.AuthLimitReached) {
            consecutiveAuthErrors.incrementAndGet()
        }
        when (decision) {
            is SseFailureDecision.FailAndStop,
            is SseFailureDecision.AuthLimitReached -> failAndStop(attemptVersion, reason, listOf(error))
            is SseFailureDecision.AuthRetry,
            is SseFailureDecision.RetryAfter,
            is SseFailureDecision.TransientRetry -> scheduleReconnect(true, reason, attemptVersion, error, retryDelay)
        }
    }

    /**
     * The version of the attempt that owns [requestId], or null if it is no longer the active request. Calls from
     * the JS thread change the version and detach the request under the same lock, so the two always match.
     */
    private fun attemptVersionOf(requestId: String): Int? = synchronized(this) {
        if (requestId == this.requestId && isRunning.get()) connectionAttemptVersion.get() else null
    }

    override fun connectionDidFail(t: Throwable?, response: Response?, errorBody: String?, requestId: String) {
        sseDispatcher?.post {
            // Android uses a unique UUID `requestId` per attempt alongside `connectionAttemptVersion`.
            // Delayed callbacks from a previous socket are rejected by `requestId != this@NitroSse.requestId`.
            val attemptVersion = attemptVersionOf(requestId) ?: return@post

            val context = SseFailureClassifier.buildContext(t, response, errorBody)
            metrics.recordFailure(
                statusCode = context.statusCode,
                disconnectReason = SseFailureClassifier.disconnectReason(context),
                errorCode = SseFailureClassifier.errorCodeString(context),
                now = System.currentTimeMillis().toDouble()
            )
            clearFailedRequestAndReportInspector()

            val (hasInterceptor, maxAuthRetries, maxRetryIntervalMs) = synchronized(this@NitroSse) {
                Triple(
                    requestInterceptor != null,
                    config?.maxAuthRetries?.toInt() ?: DEFAULT_MAX_AUTH_RETRIES,
                    (config?.maxRetryIntervalMs ?: DEFAULT_MAX_RETRY_INTERVAL_MS).toLong()
                )
            }
            val policy = SseFailurePolicyInput(
                hasInterceptor = hasInterceptor,
                nextAuthAttempt = consecutiveAuthErrors.get() + 1,
                maxAuthRetries = maxAuthRetries,
                maxRetryIntervalMs = maxRetryIntervalMs,
                // Read before scheduling a reconnect, which settles (consumes) the session.
                hasOpened = reconnectStrategy.hasOpenSession
            )
            val normalizedErrorBody = errorBody?.takeIf { it.isNotEmpty() }
            applyFailureDecision(SseFailureClassifier.classify(context, policy), normalizedErrorBody, attemptVersion)
        }
    }

    override fun connectionDidClose(requestId: String) {
        sseDispatcher?.post {
            val attemptVersion = attemptVersionOf(requestId) ?: return@post
            metrics.clearConnectedAt()
            clearActiveRequestAndReportEnd()
            scheduleReconnect(false, SseEventReason.SERVER_CLOSED, attemptVersion)
        }
    }

    /**
     * Stats for an error that did not come from the transport, which records its own failures: the error
     * code is the event's `reason` (same on iOS and Web).
     */
    private fun recordClientError(reason: SseEventReason) {
        metrics.recordError(reason.name.lowercase(Locale.ROOT), System.currentTimeMillis().toDouble())
    }

    /**
     * Ends the cycle of [attemptVersion] with [errors], unless the JS thread has already superseded it. The client is
     * stopped before the events are sent, so [start] and [restart] called from their listeners begin a new cycle.
     */
    private fun failAndStop(attemptVersion: Int, reason: SseEventReason, errors: List<SseEvent>) {
        synchronized(this) {
            if (!isRunning.get() || attemptVersion != connectionAttemptVersion.get()) return
            isRunning.set(false)
            // FAILED is terminal: a stream started by hand while paused must not resume after it (same on iOS).
            wasRunningBeforeNetworkLoss = false
            wasRunningBeforePaused = false
            connectionAttemptVersion.incrementAndGet()
            metrics.clearConnectedAt()
            performInternalCleanup()
            updateState(SseState.FAILED, reason, errors)
        }
    }

    /**
     * Monotonic clock for session stability, unaffected by wall-clock changes. Not `SystemClock`, so it also
     * works in plain JUnit tests.
     */
    private fun monotonicNowMs(): Long = System.nanoTime() / NANOS_PER_MILLI

    private fun scheduleReconnect(
        isError: Boolean,
        reason: SseEventReason,
        attemptVersion: Int,
        error: SseEvent? = null,
        fixedDelay: Long? = null
    ) {
        if (!isRunning.get() || attemptVersion != connectionAttemptVersion.get()) return
        // A session that closed before proving stable is backed off like an error, even on a clean close.
        val stable = reconnectStrategy.settleSession(monotonicNowMs())
        val effectiveIsError = isError || !stable
        if (reconnectStrategy.hasReachedMaxAttempts()) {
            val maxAttempts = reconnectStrategy.currentReconnectAttempts
            recordClientError(SseEventReason.MAX_RECONNECT_ATTEMPTS)
            val limitReason = SseEventReason.MAX_RECONNECT_ATTEMPTS
            val limitError = errorEvent("Max reconnection attempts reached ($maxAttempts).", null, limitReason)
            failAndStop(attemptVersion, limitReason, listOfNotNull(error, limitError))
            return
        }
        val safeReconnectDelay = if (fixedDelay != null) {
            reconnectStrategy.recordAttempt()
            fixedDelay
        } else {
            reconnectStrategy.nextDelay(effectiveIsError)
        }
        metrics.recordReconnectDelay(safeReconnectDelay.toDouble())
        // Increment attempt version before scheduling to invalidate pending tasks from previous cycles
        val newAttemptVersion = attemptVersion + 1
        val isClaimed = synchronized(this) {
            val isCurrent = connectionAttemptVersion.compareAndSet(attemptVersion, newAttemptVersion)
            if (isCurrent) updateState(SseState.RECONNECTING, reason, listOfNotNull(error), safeReconnectDelay)
            isCurrent
        }
        // Not claimed: the JS thread stopped or restarted the client meanwhile
        if (isClaimed) sseDispatcher?.postDelayed({
            // Double check version and running state at trigger time to discard stale delayed callbacks
            if (isRunning.get() && newAttemptVersion == connectionAttemptVersion.get()) {
                performConnection(newAttemptVersion)
            }
        }, safeReconnectDelay)
    }

    override fun flush() {
        if (::eventBuffer.isInitialized) {
            eventBuffer.flush()
        }
    }

    override fun restart() {
        // Claim running state and a new attempt version synchronously on the caller thread (mirrors start()/stop()).
        // A subsequent stop()/dispose() bumps the version and thereby invalidates this queued restart, instead of
        // the restart task resurrecting a stream the caller has already stopped.
        val version: Int
        val retiredRequestId: String?
        synchronized(this) {
            config ?: return
            metrics.clearConnectedAt()
            // An explicit restart supersedes any pending hibernation resume intent (mirrors stop()).
            wasRunningBeforeNetworkLoss = false
            wasRunningBeforePaused = false
            isRunning.set(true)
            // An explicit restart grants a fresh auth retry budget, matching start() and Web.
            consecutiveAuthErrors.set(0)
            version = connectionAttemptVersion.incrementAndGet()
            // Detach the current socket immediately so its late callbacks are rejected as stale (requestId cleared).
            retiredRequestId = detachActiveRequest()
            // Deliver events buffered from the retired connection before announcing RECONNECTING so JS observes
            // them in chronological order (not batched together with / after the new state transition).
            eventBuffer.flush()
            updateState(SseState.RECONNECTING)
        }
        reportRequestEnd(retiredRequestId)
        val task = {
            // Run cleanup only if a newer cycle on [sseDispatcher] has not already cleaned up past `version`
            // (prevents a stale queued restart() from cancelling a connection installed inline on [sseDispatcher]),
            // while still cleaning up retired timers when JS start() supersedes a queued restart().
            if (lastCleanupVersion < version) {
                performInternalCleanup()
            }
            if (isRunning.get() && version == connectionAttemptVersion.get()) {
                connectWithFreshBackoff(version)
            }
        }
        if (sseDispatcher?.isCurrentDispatcher() == true) {
            task()
        } else {
            sseDispatcher?.post(task)
        }
    }

    override fun stop() {
        val stopVersion: Int
        val retiredRequestId: String?
        synchronized(this) {
            if (isRunning.getAndSet(false)) {
                metrics.recordUserStop()
            } else {
                metrics.clearConnectedAt()
            }
            // Not in the queued task: a resume that is already queued runs before it and would start the stream again.
            wasRunningBeforeNetworkLoss = false
            wasRunningBeforePaused = false
            stopVersion = connectionAttemptVersion.incrementAndGet()
            retiredRequestId = detachActiveRequest()
        }
        reportRequestEnd(retiredRequestId)

        val task = {
            // Checked and applied together: a start() in between must not be reported as closed.
            synchronized(this) {
                if (connectionAttemptVersion.get() == stopVersion) {
                    // Preserve FAILED as terminal state. When the JS dispatcher is destroyed, dispose() has already
                    // cleared this queue, so no state event needs to be (or can be) delivered.
                    if (!isDispatcherDestroyed && currentState.get() != SseState.FAILED) {
                        updateState(SseState.CLOSED)
                    }
                    performInternalCleanup()
                }
            }
        }
        if (sseDispatcher?.isCurrentDispatcher() == true) {
            task()
        } else {
            sseDispatcher?.post(task)
        }
    }

    private fun clearActiveRequestAndReportEnd() = reportRequestEnd(detachActiveRequest())

    /** Cancels the active request, whose late callbacks are stale from now on, and returns its id. */
    private fun detachActiveRequest(): String? = synchronized(this) {
        val id = requestId
        metrics.accumulateGzipRawBytesOffset(id)
        eventSource?.cancel()
        eventSource = null
        requestId = null
        id
    }

    private fun reportRequestEnd(requestId: String?) {
        requestId ?: return
        NetworkInspector.reportResponseEnd(requestId, metrics.getTotalBytesReceived())
        SseNetworkMetricsTracker.clear(requestId)
    }

    private fun cancelNetworkRestartDebounce() {
        networkRestartRunnable?.let { sseDispatcher?.removeCallbacks(it) }
        networkRestartRunnable = null
    }

    /**
     * Cleans up timeouts, active socket, and flushes any pending buffered events.
     * Always invoked within `sseDispatcherThread` execution context (from lifecycle, network, or stop).
     */
    private fun performInternalCleanup() {
        lastCleanupVersion = maxOf(lastCleanupVersion, connectionAttemptVersion.get())
        cancelNetworkRestartDebounce()
        interceptorTimeoutRunnable?.let { sseDispatcher?.removeCallbacks(it) }
        interceptorTimeoutRunnable = null
        reconnectStrategy.reset()
        if (!isDispatcherDestroyed) {
            if (::eventBuffer.isInitialized) eventBuffer.flush()
        } else {
            if (::eventBuffer.isInitialized) eventBuffer.clear()
        }
        clearActiveRequestAndReportEnd()
    }

    /**
     * Synchronously cleans up active network sockets, timers, and lifecycle observers.
     * Note: OkHttp Dispatcher uses ThreadPoolExecutor(corePoolSize=0, keepAliveTime=60s).
     * Idle worker threads automatically terminate after 60s, allowing full GC collection.
     */
    override fun dispose() {
        if (!isDisposed.compareAndSet(false, true)) {
            return
        }
        isRunning.set(false)
        connectionAttemptVersion.incrementAndGet()
        // The dispatcher queue is discarded below, so no queued stop() task can publish the terminal state.
        // Keep getState() accurate (silently: the JS event callback is already unusable) while preserving FAILED.
        if (isDispatcherDestroyed) {
            currentState.updateAndGet { if (it == SseState.FAILED) it else SseState.CLOSED }
        }
        
        synchronized(this) {
            requestInterceptor = null
            config = null
            // A resume may already be running on [sseDispatcher]; without a config its start() would throw there.
            wasRunningBeforeNetworkLoss = false
            wasRunningBeforePaused = false
        }
        
        cancelNetworkRestartDebounce()
        interceptorTimeoutRunnable?.let { sseDispatcher?.removeCallbacks(it) }
        interceptorTimeoutRunnable = null
        
        if (::eventBuffer.isInitialized) {
            eventBuffer.clearCallback()
            eventBuffer.clear()
        }
        
        networkMonitor?.stop()
        networkMonitor = null
        
        lifecycleManager?.stopObserving()
        lifecycleManager = null
        
        clearActiveRequestAndReportEnd()
        
        synchronized(this) {
            client?.dispatcher?.executorService?.shutdown()
            client?.connectionPool?.evictAll()
            client = null
        }
        
        sseDispatcher?.removeCallbacksAndMessages(null)
        eventInbox.clear()
        deliveryGate.reset()
        sseDispatcherThread?.quitSafely()
        sseDispatcherThread = null
        sseDispatcher = null
        
        super.dispose()
    }
}
