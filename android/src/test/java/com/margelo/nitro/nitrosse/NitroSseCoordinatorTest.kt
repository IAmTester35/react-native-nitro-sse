package com.margelo.nitro.nitrosse

import android.os.Build
import android.os.Looper
import com.facebook.soloader.SoLoader
import com.margelo.nitro.core.Promise
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.util.concurrent.atomic.AtomicBoolean

/**
 * End-to-end unit tests for [NitroSse] state machine transitions, lifecycle events,
 * and HTTP failure response code handling (400, 204, 401, 429).
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [Build.VERSION_CODES.O], shadows = [ShadowHybridNitroSseSpecCxxPart::class])
class NitroSseCoordinatorTest {
    private val TEST_URL = "http://localhost:33333/events"

    private fun createMockConfig(): SseConfig {
        return SseConfig(
            TEST_URL,
            null,
            emptyMap(),
            null,
            false,
            0.0,
            1000.0,
            15000.0,
            300000.0,
            100.0,
            30000.0,
            0.0,
            2.0,
            3.0,
            false,
            null
        )
    }

    private fun createResponse(code: Int, message: String, contentType: String? = null): Response {
        val request = Request.Builder().url(TEST_URL).build()
        val builder = Response.Builder()
            .request(request)
            .protocol(Protocol.HTTP_1_1)
            .code(code)
            .message(message)
            .body("".toResponseBody(null))
        if (contentType != null) {
            builder.header("Content-Type", contentType)
        }
        return builder.build()
    }

    private lateinit var dispatcher: TestSseDispatcher

    @Before
    fun setUp() {
        SoLoader.setInTestMode()
        dispatcher = TestSseDispatcher()
    }

    private fun drainLoopers() {
        dispatcher.executePending()
        shadowOf(Looper.getMainLooper()).idle()
    }

    @Test
    fun testCoordinatorLifecycleStartStop() {
        val sse = NitroSse(dispatcher)
        val config = createMockConfig()
        
        sse.setup(config) { _ -> }
        drainLoopers()

        assertFalse(sse.isActive())
        assertEquals(SseState.IDLE, sse.getState())
        
        val stats = sse.getStats()
        assertEquals(0.0, stats.totalBytesReceived, 0.0)
        
        sse.start()
        drainLoopers()
        assertTrue(sse.isActive())
        assertEquals(SseState.CONNECTING, sse.getState())
        
        sse.stop()
        drainLoopers()
        assertFalse(sse.isActive())
        assertEquals(SseState.CLOSED, sse.getState())
    }

    @Test
    fun testStopAndRestartBeforeSetupDoesNotThrow() {
        val sse = NitroSse(dispatcher)
        assertEquals(SseState.IDLE, sse.getState())

        sse.stop()
        drainLoopers()
        assertEquals(SseState.CLOSED, sse.getState())

        sse.restart()
        drainLoopers()
        assertEquals(SseState.CLOSED, sse.getState())
    }

    @Test
    fun testCoordinatorStateTransitions() {
        val sse = NitroSse(dispatcher)
        val config = createMockConfig()
        
        val emittedStates = mutableListOf<SseState>()
        sse.setup(config) { events ->
            for (event in events) {
                if (event.type == SseEventType.STATE && event.state != null) {
                    emittedStates.add(event.state)
                }
            }
        }
        detachRealNetwork(sse)
        drainLoopers()
        
        assertEquals(SseState.IDLE, sse.getState())
        
        sse.start()
        drainLoopers()
        assertEquals(SseState.CONNECTING, emittedStates.last())
        
        // Retrieve active request ID dynamically generated during start phase
        val reqIdField = NitroSse::class.java.getDeclaredField("requestId")
        reqIdField.isAccessible = true
        val actualReqId = reqIdField.get(sse) as String
        
        // Simulate OkHttp onOpen event callback to trigger state transition to OPEN
        sse.connectionDidOpen(createResponse(200, "OK"), actualReqId)
        drainLoopers()
        assertEquals("Emitted states: $emittedStates", SseState.OPEN, emittedStates.last())
        assertEquals(SseState.OPEN, sse.getState())
        
        sse.stop()
        drainLoopers()
        assertEquals(SseState.CLOSED, emittedStates.last())
        assertEquals(SseState.CLOSED, sse.getState())
    }

    @Test
    fun testStopAfterQueuedRestartWins() {
        val sse = NitroSse(dispatcher)
        sse.setup(createMockConfig()) { _ -> }
        detachRealNetwork(sse)
        drainLoopers()
        sse.start()
        drainLoopers()

        // Both calls originate from the JS thread before the dispatcher drains: the queued restart task
        // must not resurrect the stream after stop() has been issued.
        sse.restart()
        sse.stop()
        drainLoopers()

        assertFalse("stop() issued after restart() must leave the client stopped", sse.isActive())
        assertEquals(SseState.CLOSED, sse.getState())

        // No delayed reconnect may revive the stream either.
        dispatcher.advanceTimeBy(60000)
        drainLoopers()
        assertFalse(sse.isActive())
        assertEquals(SseState.CLOSED, sse.getState())
    }

    @Test
    fun testRestartDetachesActiveRequestImmediately() {
        val sse = NitroSse(dispatcher)
        val emittedEvents = mutableListOf<SseEvent>()
        sse.setup(createMockConfig()) { events -> emittedEvents.addAll(events) }
        drainLoopers()
        sse.start()
        drainLoopers()

        val reqIdField = NitroSse::class.java.getDeclaredField("requestId").apply { isAccessible = true }
        val oldReqId = reqIdField.get(sse) as String

        sse.restart()
        assertNull("restart must clear the active requestId synchronously", reqIdField.get(sse))
        // Late failure from the retired socket must be rejected as stale and not hijack the restart.
        sse.connectionDidFail(java.io.IOException("stale-socket-failure"), null, null, oldReqId)
        drainLoopers()

        assertTrue(sse.isActive())
        assertTrue(
            "Stale socket failure must not surface as an ERROR event",
            emittedEvents.none { it.type == SseEventType.ERROR && it.message == "stale-socket-failure" }
        )
        sse.stop()
        drainLoopers()
    }

    @Test
    fun testCoordinatorHandlesFatalError400() {
        val sse = NitroSse(dispatcher)
        val config = createMockConfig()
        
        val emittedEvents = mutableListOf<SseEvent>()
        sse.setup(config) { events ->
            emittedEvents.addAll(events)
        }
        detachRealNetwork(sse)
        drainLoopers()
        
        sse.start()
        drainLoopers()
        
        val reqIdField = NitroSse::class.java.getDeclaredField("requestId")
        reqIdField.isAccessible = true
        val actualReqId = reqIdField.get(sse) as String
        
        // Simulate HTTP 400 Bad Request error to verify non-retryable state transition to FAILED
        val errorResponse = createResponse(400, "Bad Request")
        sse.connectionDidFail(Exception("Fatal Error"), errorResponse, actualReqId)
        drainLoopers()
        
        assertFalse(sse.isActive())
        assertEquals(SseState.FAILED, sse.getState())
        
        val errorEvent = emittedEvents.find { it.type == SseEventType.ERROR }
        assertNotNull(errorEvent)
        assertTrue(errorEvent?.message?.contains("Fatal Error") == true || errorEvent?.message?.contains("400") == true)
    }

    @Test
    fun testCoordinatorHandlesFatalError404() {
        val sse = NitroSse(dispatcher)
        val config = createMockConfig()
        
        val emittedEvents = mutableListOf<SseEvent>()
        sse.setup(config) { events ->
            emittedEvents.addAll(events)
        }
        detachRealNetwork(sse)
        drainLoopers()
        
        sse.start()
        drainLoopers()
        
        val reqIdField = NitroSse::class.java.getDeclaredField("requestId")
        reqIdField.isAccessible = true
        val actualReqId = reqIdField.get(sse) as String
        
        val errorResponse = createResponse(404, "Not Found")
        sse.connectionDidFail(Exception("Not Found"), errorResponse, actualReqId)
        drainLoopers()
        
        assertFalse(sse.isActive())
        assertEquals(SseState.FAILED, sse.getState())
        
        val errorEvent = emittedEvents.find { it.type == SseEventType.ERROR }
        assertNotNull(errorEvent)
        assertTrue(errorEvent?.message?.contains("Fatal Error") == true || errorEvent?.message?.contains("404") == true)
    }

    @Test
    fun testCoordinatorHandlesFatalError405MethodNotAllowed() {
        val sse = NitroSse(dispatcher)
        val config = createMockConfig()
        
        sse.setup(config) { _ -> }
        detachRealNetwork(sse)
        drainLoopers()
        sse.start()
        drainLoopers()
        
        val reqIdField = NitroSse::class.java.getDeclaredField("requestId")
        reqIdField.isAccessible = true
        val actualReqId = reqIdField.get(sse) as String
        
        val errorResponse = createResponse(405, "Method Not Allowed")
        sse.connectionDidFail(Exception("Method Not Allowed"), errorResponse, actualReqId)
        drainLoopers()
        
        assertFalse(sse.isActive())
        assertEquals(SseState.FAILED, sse.getState())
    }

    @Test
    fun testCoordinatorHandlesFatalError410Gone() {
        val sse = NitroSse(dispatcher)
        val config = createMockConfig()
        
        sse.setup(config) { _ -> }
        detachRealNetwork(sse)
        drainLoopers()
        sse.start()
        drainLoopers()
        
        val reqIdField = NitroSse::class.java.getDeclaredField("requestId")
        reqIdField.isAccessible = true
        val actualReqId = reqIdField.get(sse) as String
        
        val errorResponse = createResponse(410, "Gone")
        sse.connectionDidFail(Exception("Gone"), errorResponse, actualReqId)
        drainLoopers()
        
        assertFalse(sse.isActive())
        assertEquals(SseState.FAILED, sse.getState())
    }

    @Test
    fun testCoordinatorHandlesFatalError422UnprocessableEntity() {
        val sse = NitroSse(dispatcher)
        val config = createMockConfig()
        
        sse.setup(config) { _ -> }
        detachRealNetwork(sse)
        drainLoopers()
        sse.start()
        drainLoopers()
        
        val reqIdField = NitroSse::class.java.getDeclaredField("requestId")
        reqIdField.isAccessible = true
        val actualReqId = reqIdField.get(sse) as String
        
        val errorResponse = createResponse(422, "Unprocessable Entity")
        sse.connectionDidFail(Exception("Unprocessable Entity"), errorResponse, actualReqId)
        drainLoopers()
        
        assertFalse(sse.isActive())
        assertEquals(SseState.FAILED, sse.getState())
    }

    @Test
    fun testCoordinatorHandlesTimeout408Reconnecting() {
        val sse = NitroSse(dispatcher)
        val config = createMockConfig()
        
        sse.setup(config) { _ -> }
        detachRealNetwork(sse)
        drainLoopers()
        sse.start()
        drainLoopers()
        
        val reqIdField = NitroSse::class.java.getDeclaredField("requestId")
        reqIdField.isAccessible = true
        val actualReqId = reqIdField.get(sse) as String
        
        val errorResponse = createResponse(408, "Request Timeout")
        sse.connectionDidFail(Exception("Request Timeout"), errorResponse, actualReqId)
        drainLoopers()
        
        // 408 is recoverable, should transition to RECONNECTING
        assertEquals(SseState.RECONNECTING, sse.getState())
    }

    @Test
    fun testCoordinatorHandlesServerError500Reconnecting() {
        val sse = NitroSse(dispatcher)
        val config = createMockConfig()
        
        sse.setup(config) { _ -> }
        detachRealNetwork(sse)
        drainLoopers()
        sse.start()
        drainLoopers()
        
        val reqIdField = NitroSse::class.java.getDeclaredField("requestId")
        reqIdField.isAccessible = true
        val actualReqId = reqIdField.get(sse) as String
        
        val errorResponse = createResponse(500, "Internal Server Error")
        sse.connectionDidFail(Exception("Server Error"), errorResponse, actualReqId)
        drainLoopers()
        
        // 500 is recoverable, should transition to RECONNECTING
        assertEquals(SseState.RECONNECTING, sse.getState())
    }

    @Test
    fun testCoordinatorEmitsHeartbeatWithCommentPayload() {
        val sse = NitroSse(dispatcher)
        val config = createMockConfig()
        
        val emittedEvents = mutableListOf<SseEvent>()
        sse.setup(config) { events ->
            emittedEvents.addAll(events)
        }
        detachRealNetwork(sse)
        sse.setHeartbeatEventsEnabled(true)
        drainLoopers()
        sse.start()
        drainLoopers()
        
        val reqIdField = NitroSse::class.java.getDeclaredField("requestId")
        reqIdField.isAccessible = true
        val actualReqId = reqIdField.get(sse) as String
        
        // 4. Push heartbeat comment via connectionDidReceiveComment
        sse.connectionDidReceiveComment("keepalive-text-payload", actualReqId)
        sse.flush()
        drainLoopers()
        
        val heartbeatEvent = emittedEvents.find { it.type == SseEventType.HEARTBEAT }
        assertNotNull(heartbeatEvent)
        assertEquals("keepalive-text-payload", heartbeatEvent?.message)
    }

    @Test
    fun testHeartbeatNotForwardedByDefault() {
        val sse = NitroSse(dispatcher)
        val emittedEvents = mutableListOf<SseEvent>()
        sse.setup(createMockConfig()) { events ->
            emittedEvents.addAll(events)
        }
        detachRealNetwork(sse)
        drainLoopers()
        sse.start()
        drainLoopers()

        val reqIdField = NitroSse::class.java.getDeclaredField("requestId").apply { isAccessible = true }
        sse.connectionDidReceiveComment("ping", reqIdField.get(sse) as String)
        sse.flush()
        drainLoopers()

        assertTrue("Lifecycle events must still be delivered", emittedEvents.isNotEmpty())
        assertFalse(emittedEvents.any { it.type == SseEventType.HEARTBEAT })
        val stats = sse.getStats()
        assertEquals(1.0, stats.commentsReceived, 0.0)
        assertNotNull(stats.lastHeartbeatTime)
        assertEquals(4.0, stats.totalBytesReceived, 0.0)
        sse.stop()
        drainLoopers()
    }

    @Test
    fun testHeartbeatForwardedWhenEnabled() {
        val sse = NitroSse(dispatcher)
        val emittedEvents = mutableListOf<SseEvent>()
        sse.setup(createMockConfig()) { events ->
            emittedEvents.addAll(events)
        }
        detachRealNetwork(sse)
        drainLoopers()
        sse.setHeartbeatEventsEnabled(true)
        sse.start()
        drainLoopers()

        val reqIdField = NitroSse::class.java.getDeclaredField("requestId").apply { isAccessible = true }
        sse.connectionDidReceiveComment("ping", reqIdField.get(sse) as String)
        sse.flush()
        drainLoopers()

        assertEquals(
            listOf("ping"),
            emittedEvents.filter { it.type == SseEventType.HEARTBEAT }.map { it.message }
        )
        sse.stop()
        drainLoopers()
    }

    private class CountingDispatcher(private val delegate: TestSseDispatcher) : SseDispatcher by delegate {
        var posts = 0
        override fun post(runnable: Runnable) {
            posts++
            delegate.post(runnable)
        }
    }

    /** Starts a stream whose real network is detached and returns its request id. */
    private fun startDetached(sse: NitroSse, onEvents: (Array<SseEvent>) -> Unit): String {
        sse.setup(createMockConfig(), onEvents, null)
        detachRealNetwork(sse)
        sse.setHeartbeatEventsEnabled(true)
        sse.start()
        drainLoopers()
        return currentRequestId(sse)
    }

    private fun currentRequestId(sse: NitroSse): String =
        NitroSse::class.java.getDeclaredField("requestId").apply { isAccessible = true }.get(sse) as String

    @Test
    fun testBacklogUsesOneDispatcherTaskAndKeepsStreamOrder() {
        val counting = CountingDispatcher(dispatcher)
        val sse = NitroSse(counting)
        val batches = mutableListOf<List<String?>>()
        val requestId = startDetached(sse) { events ->
            events.filter { it.type == SseEventType.MESSAGE || it.type == SseEventType.HEARTBEAT }
                .takeIf { it.isNotEmpty() }
                ?.let { batch -> batches.add(batch.map { it.data ?: it.message }) }
        }

        counting.posts = 0
        for (i in 0 until 100) {
            sse.connectionDidReceiveMessage("$i", null, "m$i", requestId)
            sse.connectionDidReceiveComment("h$i", requestId)
        }
        assertEquals("A backlog must not add one Handler message per event", 1, counting.posts)

        drainLoopers()
        assertEquals(
            "Without batching each event is still delivered on its own, in stream order",
            (0 until 100).flatMap { listOf(listOf("m$it"), listOf("h$it")) },
            batches
        )
        sse.stop()
        drainLoopers()
    }

    @Test
    fun testStopDuringBacklogDropsTheRemainingEvents() {
        val sse = NitroSse(dispatcher)
        val received = mutableListOf<String?>()
        val requestId = startDetached(sse) { events ->
            for (event in events) {
                if (event.type != SseEventType.MESSAGE) continue
                received.add(event.data)
                if (event.data == "m1") sse.stop()
            }
        }

        for (i in 0 until 5) sse.connectionDidReceiveMessage("$i", null, "m$i", requestId)
        drainLoopers()

        assertEquals(listOf("m0", "m1"), received)
        assertEquals(SseState.CLOSED, sse.getState())
    }

    @Test
    fun testDisposeDiscardsTheBacklog() {
        val sse = NitroSse(dispatcher)
        val received = mutableListOf<String?>()
        val requestId = startDetached(sse) { events -> events.forEach { received.add(it.data) } }
        received.clear()

        sse.connectionDidReceiveMessage("1", null, "late", requestId)
        sse.dispose()
        drainLoopers()

        assertTrue(received.isEmpty())
    }

    @Test
    fun testCoordinatorHandlesNoContent204() {
        val sse = NitroSse(dispatcher)
        val config = createMockConfig()
        
        sse.setup(config) { _ -> }
        detachRealNetwork(sse)
        drainLoopers()
        
        sse.start()
        drainLoopers()
        
        val reqIdField = NitroSse::class.java.getDeclaredField("requestId")
        reqIdField.isAccessible = true
        val actualReqId = reqIdField.get(sse) as String
        
        val errorResponse = createResponse(204, "No Content")
        sse.connectionDidFail(Exception("No Content"), errorResponse, actualReqId)
        drainLoopers()
        
        assertFalse(sse.isActive())
        assertEquals(SseState.FAILED, sse.getState())
    }

    @Test
    fun testCoordinatorHandlesAuthError401WithoutInterceptor() {
        val sse = NitroSse(dispatcher)
        val config = createMockConfig()
        
        sse.setup(config) { _ -> }
        detachRealNetwork(sse)
        drainLoopers()
        
        sse.start()
        drainLoopers()
        
        val reqIdField = NitroSse::class.java.getDeclaredField("requestId")
        reqIdField.isAccessible = true
        val actualReqId = reqIdField.get(sse) as String
        
        val errorResponse = createResponse(401, "Unauthorized")
        sse.connectionDidFail(Exception("Auth Error"), errorResponse, actualReqId)
        drainLoopers()
        
        assertFalse(sse.isActive())
        assertEquals(SseState.FAILED, sse.getState())
    }

    @Test
    fun testCoordinatorRateLimit429() {
        val sse = NitroSse(dispatcher)
        val config = createMockConfig()
        
        sse.setup(config) { _ -> }
        detachRealNetwork(sse)
        drainLoopers()
        
        sse.start()
        drainLoopers()
        
        val reqIdField = NitroSse::class.java.getDeclaredField("requestId")
        reqIdField.isAccessible = true
        val actualReqId = reqIdField.get(sse) as String
        
        val errorResponse = createResponse(429, "Too Many Requests")
        sse.connectionDidFail(Exception("Rate Limited"), errorResponse, actualReqId)
        drainLoopers()
        
        // 429 without Retry-After header falls back to exponential backoff reconnection
        assertTrue(sse.isActive())
        assertEquals(SseState.RECONNECTING, sse.getState())
        sse.stop()
        drainLoopers()
    }

    @Test
    fun testHeartbeatGuardedByRequestId() {
        val sse = NitroSse(dispatcher)
        val config = createMockConfig()
        
        val emittedEvents = mutableListOf<SseEvent>()
        sse.setup(config) { events ->
            emittedEvents.addAll(events)
        }
        detachRealNetwork(sse)
        sse.setHeartbeatEventsEnabled(true)
        drainLoopers()
        
        sse.start()
        drainLoopers()
        
        // Simulates stale RID mismatch: heartbeat should not be pushed
        val staleRid = "stale-rid-999"
        sse.connectionDidReceiveComment("keep-alive", staleRid)
        sse.flush()
        drainLoopers()
        
        assertFalse(emittedEvents.any { it.type == SseEventType.HEARTBEAT })
    }

    @Test
    fun testRetryAfterReconnectionStopsAtMaxAttempts() {
        val sse = NitroSse(dispatcher)
        val config = createMockConfig().copy(maxReconnectAttempts = 1.0)
        
        val emittedEvents = mutableListOf<SseEvent>()
        sse.setup(config) { events ->
            emittedEvents.addAll(events)
        }
        detachRealNetwork(sse)
        drainLoopers()
        
        sse.start()
        drainLoopers()
        
        val reqIdField = NitroSse::class.java.getDeclaredField("requestId")
        reqIdField.isAccessible = true
        
        // Attempt 1: 429 with Retry-After (1 second) -> schedules 1st reconnect
        var currentReqId = reqIdField.get(sse) as String
        val response1 = Response.Builder()
            .request(Request.Builder().url(config.url).build())
            .protocol(Protocol.HTTP_1_1)
            .code(429)
            .message("Too Many Requests")
            .header("Retry-After", "1")
            .body("".toResponseBody(null))
            .build()
        sse.connectionDidFail(Exception("Rate Limited"), response1, currentReqId)
        drainLoopers()
        assertEquals(SseState.RECONNECTING, sse.getState())
        
        // Advance time to execute delayed reconnect (Retry-After 1000ms + jitter)
        dispatcher.advanceTimeBy(3000)
        drainLoopers()
        
        // Attempt 2: 429 with Retry-After (reaches maxReconnectAttempts = 1) -> stops
        currentReqId = reqIdField.get(sse) as String
        val response2 = Response.Builder()
            .request(Request.Builder().url(config.url).build())
            .protocol(Protocol.HTTP_1_1)
            .code(429)
            .message("Too Many Requests")
            .header("Retry-After", "1")
            .body("".toResponseBody(null))
            .build()
        sse.connectionDidFail(Exception("Rate Limited"), response2, currentReqId)
        drainLoopers()
        
        // Max reconnection attempts (1) reached, stops scheduling and transitions to FAILED
        assertFalse(sse.isActive())
        assertEquals(SseState.FAILED, sse.getState())
    }

    @Test
    fun testEmptyIdResetsLastProcessedId() {
        val sse = NitroSse(dispatcher)
        val config = createMockConfig()
        
        sse.setup(config) { _ -> }
        detachRealNetwork(sse)
        drainLoopers()
        
        sse.start()
        drainLoopers()
        
        val reqIdField = NitroSse::class.java.getDeclaredField("requestId")
        reqIdField.isAccessible = true
        val currentReqId = reqIdField.get(sse) as String
        
        val lastIdField = NitroSse::class.java.getDeclaredField("lastProcessedId")
        lastIdField.isAccessible = true
        
        // 1. Receive event with id "event-1"
        sse.connectionDidUpdateLastEventId("event-1", currentReqId)
        sse.connectionDidReceiveMessage("event-1", "message", "hello", currentReqId)
        drainLoopers()
        assertEquals("event-1", lastIdField.get(sse))
        
        // 2. Receive event with empty id -> resets to null per WHATWG SSE spec
        sse.connectionDidUpdateLastEventId("", currentReqId)
        sse.connectionDidReceiveMessage("", "message", "world", currentReqId)
        drainLoopers()
        assertNull(lastIdField.get(sse))
        
        // 3. Receive event with null id -> maintains previous state (null)
        sse.connectionDidReceiveMessage(null, "message", "test", currentReqId)
        drainLoopers()
        assertNull(lastIdField.get(sse))
        
        // 4. Receive event with new id -> sets new id
        sse.connectionDidUpdateLastEventId("event-2", currentReqId)
        sse.connectionDidReceiveMessage("event-2", "message", "foo", currentReqId)
        drainLoopers()
        assertEquals("event-2", lastIdField.get(sse))
    }

    private fun eventStreamResponse(body: String): okhttp3.mockwebserver.MockResponse =
        okhttp3.mockwebserver.MockResponse()
            .setResponseCode(200)
            .addHeader("Content-Type", "text/event-stream")
            .setBody(body)

    /**
     * Runs a MockWebServer-backed session: serves [firstResponse] then empty streams, waits until an
     * emitted event satisfies [trigger], runs [action], then [afterAction] (e.g. advancing virtual
     * time) until the coordinator has sent a second request. Returns the first two requests.
     */
    private fun captureTwoRequests(
        config: SseConfig,
        firstResponse: okhttp3.mockwebserver.MockResponse,
        trigger: (SseEvent) -> Boolean,
        action: (NitroSse) -> Unit,
        afterAction: (NitroSse) -> Unit = {}
    ): List<okhttp3.mockwebserver.RecordedRequest> {
        val server = okhttp3.mockwebserver.MockWebServer()
        server.enqueue(firstResponse)
        server.enqueue(eventStreamResponse(""))
        server.enqueue(eventStreamResponse(""))
        server.start()
        val sse = NitroSse(dispatcher)
        try {
            val events = java.util.Collections.synchronizedList(mutableListOf<SseEvent>())
            sse.setup(config.copy(url = server.url("/events").toString())) { events.addAll(it) }
            drainLoopers()
            sse.start()
            waitForCondition { synchronized(events) { events.any(trigger) } }
            action(sse)
            afterAction(sse)
            waitForCondition { server.requestCount >= 2 }
            val first = server.takeRequest(1, java.util.concurrent.TimeUnit.SECONDS)
            val second = server.takeRequest(1, java.util.concurrent.TimeUnit.SECONDS)
            return listOf(checkNotNull(first), checkNotNull(second))
        } finally {
            sse.dispose()
            drainLoopers()
            server.shutdown()
        }
    }

    @Test
    fun `setHeaders replaces static headers on the next attempt`() {
        val requests = captureTwoRequests(
            config = createMockConfig().copy(
                headers = mapOf("Authorization" to "a", "X-Tenant" to "t"),
                retryIntervalMs = 10000.0
            ),
            firstResponse = eventStreamResponse("data: x\n\n"),
            trigger = { it.type == SseEventType.MESSAGE },
            action = { sse ->
                sse.setHeaders(mapOf("X-Tenant" to "u"))
                sse.restart()
            }
        )

        assertEquals("t", requests[0].getHeader("X-Tenant"))
        assertEquals("u", requests[1].getHeader("X-Tenant"))
        assertNull(requests[1].getHeader("Authorization"))
    }

    @Test
    fun `setHeaders with an empty object clears static headers`() {
        val requests = captureTwoRequests(
            config = createMockConfig().copy(
                headers = mapOf("Authorization" to "a", "X-Tenant" to "t"),
                retryIntervalMs = 10000.0
            ),
            firstResponse = eventStreamResponse("data: x\n\n"),
            trigger = { it.type == SseEventType.MESSAGE },
            action = { sse ->
                sse.setHeaders(emptyMap())
                sse.restart()
            }
        )

        val next = requests[1]
        assertEquals("text/event-stream", next.getHeader("Accept"))
        assertEquals("no-cache", next.getHeader("Cache-Control"))
        assertNull(next.getHeader("Authorization"))
        assertNull(next.getHeader("X-Tenant"))
        assertNull(next.getHeader("Last-Event-ID"))
    }

    @Test
    fun `setHeaders does not change Last-Event-ID`() {
        val requests = captureTwoRequests(
            config = createMockConfig().copy(retryIntervalMs = 10000.0),
            firstResponse = eventStreamResponse("id: 7\ndata: x\n\n"),
            trigger = { it.type == SseEventType.MESSAGE },
            action = { sse ->
                sse.setHeaders(mapOf("Last-Event-ID" to "1"))
                sse.restart()
            }
        )

        assertEquals("7", requests[1].getHeader("Last-Event-ID"))
    }

    @Test
    fun `setHeaders applies to automatic reconnects`() {
        // The second request is the one the coordinator issues by itself after the server's clean
        // close: no start()/restart() call from the test, only virtual time advancing the backoff.
        val requests = captureTwoRequests(
            config = createMockConfig().copy(
                headers = mapOf("Authorization" to "a"),
                retryIntervalMs = 100.0,
                jitterFactor = 0.0
            ),
            firstResponse = eventStreamResponse("data: x\n\n")
                .setBodyDelay(500, java.util.concurrent.TimeUnit.MILLISECONDS),
            trigger = { it.type == SseEventType.STATE && it.state == SseState.OPEN },
            action = { sse -> sse.setHeaders(mapOf("X-Tenant" to "u")) },
            afterAction = { sse ->
                waitForCondition { sse.getState() == SseState.RECONNECTING }
                dispatcher.advanceTimeBy(1000L)
            }
        )

        assertEquals("a", requests[0].getHeader("Authorization"))
        assertEquals("u", requests[1].getHeader("X-Tenant"))
        assertNull(requests[1].getHeader("Authorization"))
    }

    /** Runs one attempt against a MockWebServer and returns the request as it arrived. */
    private fun captureInterceptedRequest(
        config: SseConfig,
        interceptorHeaders: Map<String, String>
    ): okhttp3.mockwebserver.RecordedRequest {
        val server = okhttp3.mockwebserver.MockWebServer()
        server.enqueue(eventStreamResponse(""))
        server.start()
        val sse = NitroSse(dispatcher)
        try {
            val interceptor = { createResolvedInterceptorPromise(interceptorHeaders) }
            sse.setup(config.copy(url = server.url("/events").toString()), { _ -> }, interceptor)
            drainLoopers()
            sse.start()
            waitForCondition { server.requestCount >= 1 }
            return checkNotNull(server.takeRequest(1, java.util.concurrent.TimeUnit.SECONDS))
        } finally {
            sse.dispose()
            drainLoopers()
            server.shutdown()
        }
    }

    @Test
    fun `onBeforeRequest overrides a static header that differs only in case`() {
        val request = captureInterceptedRequest(
            config = createMockConfig().copy(headers = mapOf("authorization" to "Bearer OLD")),
            interceptorHeaders = mapOf("Authorization" to "Bearer NEW")
        )

        assertEquals(listOf("Bearer NEW"), request.headers.values("Authorization"))
    }

    @Test
    fun `onBeforeRequest overrides a static Content-Type that differs only in case`() {
        // The POST body takes its media type from the merged map, and that type becomes the header.
        val request = captureInterceptedRequest(
            config = createMockConfig().copy(
                method = HttpMethod.POST,
                body = "x",
                headers = mapOf("content-type" to "text/plain")
            ),
            interceptorHeaders = mapOf("Content-Type" to "application/xml")
        )

        assertEquals(listOf("application/xml; charset=utf-8"), request.headers.values("Content-Type"))
    }

    @Test
    fun testLogicalBytesReceivedAccounting() {
        val sse = NitroSse(dispatcher)
        val config = createMockConfig()
        
        sse.setup(config) { _ -> }
        detachRealNetwork(sse)
        drainLoopers()

        sse.start()
        drainLoopers()
        
        val reqIdField = NitroSse::class.java.getDeclaredField("requestId")
        reqIdField.isAccessible = true
        val currentReqId = reqIdField.get(sse) as String
        
        assertEquals(0.0, sse.getStats().totalBytesReceived, 0.001)
        
        // 1. Push message with data (12 B), id (4 B), type (6 B) -> total 22 B
        sse.connectionDidUpdateLastEventId("id-1", currentReqId)
        sse.connectionDidReceiveMessage("id-1", "custom", "payload-data", currentReqId)
        drainLoopers()
        
        assertEquals(22.0, sse.getStats().totalBytesReceived, 0.001)

        // 2. Push default message with type="message" and retained id="id-1" -> only data (5 B)
        sse.connectionDidReceiveMessage("id-1", "message", "hello", currentReqId)
        drainLoopers()

        assertEquals(27.0, sse.getStats().totalBytesReceived, 0.001)

        // 3. Push message with a newly updated id ("id-2" = 4 B) and default type="message" -> 4 B (new id) + 5 B (data) = 9 B
        sse.connectionDidUpdateLastEventId("id-2", currentReqId)
        sse.connectionDidReceiveMessage("id-2", "message", "world", currentReqId)
        drainLoopers()

        assertEquals(36.0, sse.getStats().totalBytesReceived, 0.001)

        // 4. Push heartbeat comment ("ping" = 4 B) via connectionDidReceiveComment
        sse.connectionDidReceiveComment("ping", currentReqId)
        drainLoopers()

        assertEquals(40.0, sse.getStats().totalBytesReceived, 0.001)

        // 5. Push message with empty id ("" = 0 B) resetting lastProcessedId per WHATWG SSE -> only data (5 B)
        sse.connectionDidUpdateLastEventId("", currentReqId)
        sse.connectionDidReceiveMessage("", "message", "reset", currentReqId)
        drainLoopers()

        assertEquals(45.0, sse.getStats().totalBytesReceived, 0.001)

        // 6. Push message re-using "id-2" (4 B) after reset -> counts as new id because lastProcessedId was cleared -> 4 B + 5 B = 9 B
        sse.connectionDidUpdateLastEventId("id-2", currentReqId)
        sse.connectionDidReceiveMessage("id-2", "message", "after", currentReqId)
        drainLoopers()

        assertEquals(54.0, sse.getStats().totalBytesReceived, 0.001)

        // 7. Push message with null id and null type -> only data (6 B)
        sse.connectionDidReceiveMessage(null, null, "nullid", currentReqId)
        drainLoopers()

        assertEquals(60.0, sse.getStats().totalBytesReceived, 0.001)
    }

    @Suppress("UNCHECKED_CAST")
    private fun <T> anyLambda(): T =
        org.mockito.Mockito.any<T>() ?: ({ _: Any? -> } as T)
    @Test
    fun testConnectionFailureDoesNotLeakPlainHttpBytesIntoSessionRawBytesOffset() {
        val sse = NitroSse(dispatcher)
        val config = createMockConfig()
        sse.setup(config) {}
        detachRealNetwork(sse)
        drainLoopers()

        sse.start()
        drainLoopers()

        val reqIdField = NitroSse::class.java.getDeclaredField("requestId").apply { isAccessible = true }
        val currentReqId = reqIdField.get(sse) as String

        // Simulate receiving 100 bytes over plain HTTP (non-gzip)
        SseNetworkMetricsTracker.recordRawBytes(currentReqId, 100L, isGzip = false)
        sse.connectionDidReceiveDataChunk(100L, currentReqId)
        drainLoopers()

        // Fail connection
        sse.connectionDidFail(java.io.IOException("Transient drop"), null, null, currentReqId)
        drainLoopers()

        // Non-gzip bytes must NOT be accumulated into sessionRawBytesOffset
        assertEquals(0.0, sse.metrics.getSessionRawBytesOffset(), 0.001)

        sse.stop()
        drainLoopers()
    }

    @Test
    fun testSseNetworkMetricsTrackerDropsTrailingReadsAfterClearAndDoesNotLeak() {
        SseNetworkMetricsTracker.reset()
        val testReqId = "test-req-leak-prevention"
        SseNetworkMetricsTracker.recordRawBytes(testReqId, 500L, isGzip = true)
        assertEquals(500L, SseNetworkMetricsTracker.getRawBytes(testReqId))
        assertTrue(SseNetworkMetricsTracker.isGzip(testReqId))

        // Clear request (simulate stream teardown/failure)
        SseNetworkMetricsTracker.clear(testReqId)
        assertNull(SseNetworkMetricsTracker.getRawBytes(testReqId))
        assertFalse(SseNetworkMetricsTracker.isGzip(testReqId))

        // Simulate trailing socket read arriving from OkHttp AFTER clear()
        SseNetworkMetricsTracker.recordRawBytes(testReqId, 250L, isGzip = true)

        // Trailing read MUST be dropped and must NOT resurrect the request in memory
        assertNull(SseNetworkMetricsTracker.getRawBytes(testReqId))
        assertFalse(SseNetworkMetricsTracker.isGzip(testReqId))

        // Verify FIFO eviction past MAX_CLEARED_ENTRIES (200) never evicts the newly cleared requestId
        for (i in 1..250) {
            val id = "req-fifo-$i"
            SseNetworkMetricsTracker.recordRawBytes(id, 100L, isGzip = false)
            SseNetworkMetricsTracker.clear(id)
            // Immediately test trailing read right after clear when size exceeds 200
            SseNetworkMetricsTracker.recordRawBytes(id, 50L, isGzip = true)
            assertNull("Newly cleared request $id must not be evicted by its own insertion", SseNetworkMetricsTracker.getRawBytes(id))
        }
    }

    @Test
    fun testOnBeforeRequestHeadersDoNotMutateBaseConfig() {
        val sse = NitroSse(dispatcher)
        val initialHeaders = mapOf("X-Base" to "base-val")
        val config = createMockConfig().copy(headers = initialHeaders)
        
        @Suppress("UNCHECKED_CAST")
        val p1 = org.mockito.Mockito.mock(Promise::class.java) as Promise<Promise<Map<String, String>>>
        @Suppress("UNCHECKED_CAST")
        val p2 = org.mockito.Mockito.mock(Promise::class.java) as Promise<Map<String, String>>
        
        org.mockito.Mockito.`when`(p1.then(anyLambda())).thenAnswer { invocation ->
            @Suppress("UNCHECKED_CAST")
            val cb = invocation.getArgument<(Promise<Map<String, String>>) -> Unit>(0)
            cb(p2)
            p1
        }
        org.mockito.Mockito.`when`(p1.catch(anyLambda())).thenReturn(p1)

        org.mockito.Mockito.`when`(p2.then(anyLambda())).thenAnswer { invocation ->
            @Suppress("UNCHECKED_CAST")
            val cb = invocation.getArgument<(Map<String, String>) -> Unit>(0)
            cb(mapOf("Authorization" to "Bearer dynamic-token", "X-Temp" to "temp-val"))
            p2
        }
        org.mockito.Mockito.`when`(p2.catch(anyLambda())).thenReturn(p2)
        
        val interceptor = { p1 }
        sse.setup(config, { _ -> }, interceptor)
        detachRealNetwork(sse)
        drainLoopers()
        
        sse.start()
        drainLoopers()
        
        val configField = NitroSse::class.java.getDeclaredField("config")
        configField.isAccessible = true
        val storedConfig = configField.get(sse) as SseConfig
        
        // Base config headers should remain strictly untouched
        assertEquals(mapOf("X-Base" to "base-val"), storedConfig.headers)
        assertFalse(storedConfig.headers?.containsKey("Authorization") == true)
        assertFalse(storedConfig.headers?.containsKey("X-Temp") == true)
        
        sse.stop()
        drainLoopers()
    }

    @Test
    fun testCoordinatorRetriesUpToMaxAuthRetries() {
        val sse = NitroSse(dispatcher)
        val config = createMockConfig().copy(maxAuthRetries = 3.0, maxReconnectAttempts = 10.0)
        
        @Suppress("UNCHECKED_CAST")
        val p1 = org.mockito.Mockito.mock(Promise::class.java) as Promise<Promise<Map<String, String>>>
        val interceptor = { p1 }
        
        sse.setup(config, { _ -> }, interceptor)
        detachRealNetwork(sse)
        drainLoopers()
        
        sse.start()
        drainLoopers()
        
        val reqIdField = NitroSse::class.java.getDeclaredField("requestId")
        reqIdField.isAccessible = true

        val errorResponse = createResponse(401, "Unauthorized")
        
        // 1st error -> Retry 1
        reqIdField.set(sse, "test-req-id")
        sse.connectionDidFail(Exception("Auth Error 1"), errorResponse, "test-req-id")
        drainLoopers()
        assertEquals(SseState.RECONNECTING, sse.getState())
        
        // 2nd error -> Retry 2
        reqIdField.set(sse, "test-req-id")
        sse.connectionDidFail(Exception("Auth Error 2"), errorResponse, "test-req-id")
        drainLoopers()
        assertEquals(SseState.RECONNECTING, sse.getState())
        
        // 3rd error -> Retry 3 (MUST still be RECONNECTING because maxAuthRetries=3 allows 3 retries)
        reqIdField.set(sse, "test-req-id")
        sse.connectionDidFail(Exception("Auth Error 3"), errorResponse, "test-req-id")
        drainLoopers()
        assertEquals(SseState.RECONNECTING, sse.getState())
        
        // 4th error -> Exceeded 3 retries, now FAILED
        reqIdField.set(sse, "test-req-id")
        sse.connectionDidFail(Exception("Auth Error 4"), errorResponse, "test-req-id")
        drainLoopers()
        assertEquals(SseState.FAILED, sse.getState())
        
        sse.stop()
        drainLoopers()
    }

    @Test
    fun testStopThenImmediateStartPreservesConnectingState() {
        val sse = NitroSse(dispatcher)
        val config = createMockConfig()
        sse.setup(config) { _ -> }
        detachRealNetwork(sse)
        drainLoopers()

        // 1. Start client
        sse.start()
        drainLoopers()
        assertTrue("Client should be running", sse.isActive())
        assertEquals(SseState.CONNECTING, sse.getState())

        // 2. Caller thread calls stop() then immediately start() (e.g. React component re-render)
        sse.stop()
        sse.start()

        // 3. Process dispatcher queue
        drainLoopers()

        assertTrue("Client should remain connected after stop() then immediate start()", sse.isActive())
        assertEquals("State should be CONNECTING after stop() then immediate start()", SseState.CONNECTING, sse.getState())

        sse.stop()
        drainLoopers()
    }

    @Test
    fun testOkHttpClientDispatcherShutdownOnDispose() {
        val sse = NitroSse(dispatcher)
        val config = createMockConfig()
        sse.setup(config) { _ -> }
        drainLoopers()

        val clientField = NitroSse::class.java.getDeclaredField("client").apply { isAccessible = true }
        val okHttpClient = clientField.get(sse) as okhttp3.OkHttpClient

        assertFalse(okHttpClient.dispatcher.executorService.isShutdown)

        sse.dispose()

        assertTrue("OkHttpClient Dispatcher executorService must be shutdown on dispose()", okHttpClient.dispatcher.executorService.isShutdown)
    }

    @Test
    fun testConsecutiveAuthErrorsHaltAfterMaxRetriesOnInterceptorException() {
        val sse = NitroSse(dispatcher)
        val config = createMockConfig().copy(
            maxAuthRetries = 2.0,
            maxReconnectAttempts = -1.0
        )

        val failingInterceptor: () -> com.margelo.nitro.core.Promise<com.margelo.nitro.core.Promise<Map<String, String>>> = {
            throw RuntimeException("Refresh token permanently revoked")
        }

        sse.setup(config, { _ -> }, failingInterceptor)
        detachRealNetwork(sse)
        drainLoopers()

        sse.start()
        drainLoopers()

        val authErrorsField = NitroSse::class.java.getDeclaredField("consecutiveAuthErrors").apply { isAccessible = true }
        val consecutiveAuth = authErrorsField.get(sse) as java.util.concurrent.atomic.AtomicInteger

        // Advance through multiple reconnect cycles
        for (i in 1..5) {
            dispatcher.advanceTimeBy(35000)
            drainLoopers()
        }

        assertEquals("consecutiveAuthErrors must halt at maxAuthRetries + 1 (3 attempts)", 3, consecutiveAuth.get())
        assertEquals("Client must transition to FAILED once maxAuthRetries is exceeded", SseState.FAILED, sse.getState())

        sse.stop()
        drainLoopers()
    }

    @Test
    fun testRestartResetsAuthRetryCounter() {
        val sse = NitroSse(dispatcher)
        sse.setup(createMockConfig().copy(maxAuthRetries = 1.0)) { _ -> }
        detachRealNetwork(sse)
        drainLoopers()

        val authErrorsField = NitroSse::class.java.getDeclaredField("consecutiveAuthErrors").apply { isAccessible = true }
        val consecutiveAuth = authErrorsField.get(sse) as java.util.concurrent.atomic.AtomicInteger
        // Simulate a session that has exhausted its auth retry budget.
        consecutiveAuth.set(2)

        // restart() is an explicit user action and must grant a fresh auth retry budget (parity with Web and start()).
        sse.restart()
        assertEquals("restart() must reset consecutiveAuthErrors", 0, consecutiveAuth.get())

        sse.stop()
        drainLoopers()
    }

    @Test
    fun testStopCancelsSocketImmediatelyEvenWhenDispatcherQueued() {
        val sse = NitroSse(dispatcher)
        val config = createMockConfig()

        sse.setup(config) { _ -> }
        detachRealNetwork(sse)
        drainLoopers()

        sse.start()
        drainLoopers()

        val executedTasks = mutableListOf<Int>()
        for (i in 1..10) {
            dispatcher.post { executedTasks.add(i) }
        }

        sse.stop()

        assertFalse("isRunning must be false immediately after stop() returns to caller", sse.isActive())

        drainLoopers()
        assertFalse(sse.isActive())
        assertEquals(10, executedTasks.size)
    }

    @Test
    fun testCoordinatorCapturesBoundedErrorBodyOnFatalError() {
        val sse = NitroSse(dispatcher)
        val config = createMockConfig()
        val emittedEvents = mutableListOf<SseEvent>()

        sse.setup(config) { events ->
            emittedEvents.addAll(events)
        }
        detachRealNetwork(sse)
        drainLoopers()
        sse.start()
        drainLoopers()

        val reqIdField = NitroSse::class.java.getDeclaredField("requestId")
        reqIdField.isAccessible = true
        val actualReqId = reqIdField.get(sse) as String

        val errorResponse = createResponse(400, "Bad Request")
        val jsonErrorBody = "{\"error\":\"invalid_param\",\"field\":\"user_id\"}"
        sse.connectionDidFail(Exception("Bad Request"), errorResponse, jsonErrorBody, actualReqId)
        drainLoopers()

        assertFalse(sse.isActive())
        assertEquals(SseState.FAILED, sse.getState())

        val errorEvent = emittedEvents.find { it.type == SseEventType.ERROR }
        assertNotNull(errorEvent)
        assertEquals(400.0, errorEvent?.statusCode)
        assertEquals("Fatal Error (400): $jsonErrorBody", errorEvent?.message)
        assertEquals(jsonErrorBody, errorEvent?.data)
    }

    @Test
    fun testCoordinatorMasksHtmlErrorBody() {
        val sse = NitroSse(dispatcher)
        val config = createMockConfig()
        val emittedEvents = mutableListOf<SseEvent>()

        sse.setup(config) { events ->
            emittedEvents.addAll(events)
        }
        detachRealNetwork(sse)
        drainLoopers()
        sse.start()
        drainLoopers()

        val reqIdField = NitroSse::class.java.getDeclaredField("requestId")
        reqIdField.isAccessible = true
        val actualReqId = reqIdField.get(sse) as String

        val errorResponse = createResponse(404, "Not Found")
        val htmlBody = "<html><body><h1>404 Not Found</h1><p>Cloudflare</p></body></html>"
        sse.connectionDidFail(Exception("Not Found"), errorResponse, htmlBody, actualReqId)
        drainLoopers()

        assertFalse(sse.isActive())
        assertEquals(SseState.FAILED, sse.getState())

        val errorEvent = emittedEvents.find { it.type == SseEventType.ERROR }
        assertNotNull(errorEvent)
        assertEquals("Fatal Error (404): $htmlBody", errorEvent?.message)
    }

    @Test
    fun testCoordinatorStrictContentTypeCaptivePortalFatalNoReconnect() {
        val sse = NitroSse(dispatcher)
        val config = createMockConfig()
        val emittedEvents = mutableListOf<SseEvent>()

        sse.setup(config) { events ->
            emittedEvents.addAll(events)
        }
        detachRealNetwork(sse)
        drainLoopers()
        sse.start()
        drainLoopers()

        val reqIdField = NitroSse::class.java.getDeclaredField("requestId")
        reqIdField.isAccessible = true
        val actualReqId = reqIdField.get(sse) as String

        // Captive portal returns 200 OK with text/html
        val captivePortalResponse = createResponse(200, "OK", "text/html; charset=UTF-8")
        val invalidContentTypeErr = InvalidContentTypeException("Invalid Content-Type: expected text/event-stream but received 'text/html; charset=UTF-8'")
        sse.connectionDidFail(invalidContentTypeErr, captivePortalResponse, null, actualReqId)
        drainLoopers()

        assertFalse("Client must not remain connected", sse.isActive())
        assertEquals("Client must permanently transition to FAILED state", SseState.FAILED, sse.getState())
        assertEquals(
            "Invalid Content-Type is a server/protocol error (iOS parity), not a parser error",
            SseDisconnectReason.SERVER_ERROR,
            sse.getStats().disconnectReason
        )

        val errorEvent = emittedEvents.find { it.type == SseEventType.ERROR }
        assertNotNull(errorEvent)
        assertTrue("Error message must indicate invalid content type", errorEvent?.message?.contains("Invalid Content-Type") == true)

        // Advance virtual time by 60 seconds: verify no reconnect task was scheduled
        dispatcher.advanceTimeBy(60000)
        drainLoopers()
        assertEquals("Client must remain FAILED and not reconnect", SseState.FAILED, sse.getState())
    }

    @Test
    fun testLastProcessedIdUpdatesDynamicallyOnMessage() {
        val sse = NitroSse(dispatcher)
        val config = createMockConfig()
        sse.setup(config) { _ -> }
        detachRealNetwork(sse)
        drainLoopers()

        val lastIdField = NitroSse::class.java.getDeclaredField("lastProcessedId").apply { isAccessible = true }
        val reqIdField = NitroSse::class.java.getDeclaredField("requestId").apply { isAccessible = true }
        val currentReqId = "mock-req-id"
        reqIdField.set(sse, currentReqId)

        // Initial setup has no Last-Event-ID
        assertNull(lastIdField.get(sse))

        // 1. Receive event with id="evt-100"
        sse.connectionDidUpdateLastEventId("evt-100", currentReqId)
        sse.connectionDidReceiveMessage("evt-100", "message", "payload", currentReqId)
        drainLoopers()
        assertEquals("evt-100", lastIdField.get(sse))

        // 2. Receive event with null id -> retains previous id per WHATWG SSE spec
        sse.connectionDidReceiveMessage(null, "message", "payload2", currentReqId)
        drainLoopers()
        assertEquals("evt-100", lastIdField.get(sse))

        // 3. Receive event with id="evt-101" -> updates to new id
        sse.connectionDidUpdateLastEventId("evt-101", currentReqId)
        sse.connectionDidReceiveMessage("evt-101", "message", "payload3", currentReqId)
        drainLoopers()
        assertEquals("evt-101", lastIdField.get(sse))

        // 4. Receive event with empty id="" -> resets lastProcessedId to null per WHATWG SSE spec
        sse.connectionDidUpdateLastEventId("", currentReqId)
        sse.connectionDidReceiveMessage("", "message", "reset", currentReqId)
        drainLoopers()
        assertNull(lastIdField.get(sse))

        sse.stop()
        drainLoopers()
    }

    @Test
    fun testSetupAgainClearsLastProcessedId() {
        val sse = NitroSse(dispatcher)
        sse.setup(createMockConfig()) { _ -> }
        detachRealNetwork(sse)
        drainLoopers()

        val lastIdField = NitroSse::class.java.getDeclaredField("lastProcessedId").apply { isAccessible = true }
        sse.setLastProcessedId("org-a-42")
        drainLoopers()
        assertEquals("org-a-42", lastIdField.get(sse))

        sse.setup(createMockConfig()) { _ -> }
        detachRealNetwork(sse)
        drainLoopers()
        assertNull(lastIdField.get(sse))

        sse.stop()
        drainLoopers()
    }

    @Test
    fun testSetupAgainAdoptsLastEventIdHeader() {
        val sse = NitroSse(dispatcher)
        sse.setup(createMockConfig().copy(headers = mapOf("Last-Event-ID" to "a-1"))) { _ -> }
        detachRealNetwork(sse)
        drainLoopers()

        val lastIdField = NitroSse::class.java.getDeclaredField("lastProcessedId").apply { isAccessible = true }
        assertEquals("a-1", lastIdField.get(sse))

        sse.setup(createMockConfig().copy(headers = mapOf("last-event-id" to "b-7"))) { _ -> }
        detachRealNetwork(sse)
        drainLoopers()
        assertEquals("b-7", lastIdField.get(sse))

        sse.stop()
        drainLoopers()
    }

    @Test
    fun testSetupWithEmptyLastEventIdHeaderClearsId() {
        val sse = NitroSse(dispatcher)
        sse.setup(createMockConfig().copy(headers = mapOf("Last-Event-ID" to "a-1"))) { _ -> }
        detachRealNetwork(sse)
        drainLoopers()

        val lastIdField = NitroSse::class.java.getDeclaredField("lastProcessedId").apply { isAccessible = true }
        assertEquals("a-1", lastIdField.get(sse))

        sse.setup(createMockConfig().copy(headers = mapOf("Last-Event-ID" to ""))) { _ -> }
        detachRealNetwork(sse)
        drainLoopers()
        assertNull(lastIdField.get(sse))

        sse.stop()
        drainLoopers()
    }

    @Test
    fun testCoordinatorPreservesLastEventIdFromIdUpdateWithoutData() {
        val sse = NitroSse(dispatcher)
        val config = createMockConfig()
        sse.setup(config, { _ -> })
        detachRealNetwork(sse)
        drainLoopers()

        sse.start()
        drainLoopers()

        val lastIdField = NitroSse::class.java.getDeclaredField("lastProcessedId").apply { isAccessible = true }
        val reqIdField = NitroSse::class.java.getDeclaredField("requestId").apply { isAccessible = true }
        val currentReqId = reqIdField.get(sse) as String

        // Initial setup has no Last-Event-ID
        assertNull(lastIdField.get(sse))

        // 1. Server sends id: 456 without data field -> connectionDidUpdateLastEventId called
        sse.connectionDidUpdateLastEventId("456", currentReqId)
        drainLoopers()
        assertEquals("456", lastIdField.get(sse))

        // 2. Empty or null id resets lastProcessedId per WHATWG SSE spec
        sse.connectionDidUpdateLastEventId(null, currentReqId)
        drainLoopers()
        assertNull(lastIdField.get(sse))

        // 3. Set new id again
        sse.connectionDidUpdateLastEventId("789", currentReqId)
        drainLoopers()
        assertEquals("789", lastIdField.get(sse))

        sse.stop()
        drainLoopers()
    }

    @Test
    fun testNullReturningInterceptorFailsFastSynchronously() {
        val sse = NitroSse(dispatcher)
        val config = createMockConfig()
        val emittedEvents = mutableListOf<SseEvent>()

        @Suppress("UNCHECKED_CAST")
        val p1 = org.mockito.Mockito.mock(Promise::class.java) as Promise<Promise<Map<String, String>>>

        org.mockito.Mockito.`when`(p1.then(anyLambda())).thenAnswer { invocation ->
            @Suppress("UNCHECKED_CAST")
            val cb = invocation.getArgument<(Promise<Map<String, String>>?) -> Unit>(0)
            cb(null) // promise2 is null
            p1
        }
        org.mockito.Mockito.`when`(p1.catch(anyLambda())).thenReturn(p1)

        val interceptor = { p1 }
        sse.setup(config, { events -> emittedEvents.addAll(events) }, interceptor)
        detachRealNetwork(sse)
        drainLoopers()

        sse.start()
        drainLoopers()

        // Kotlin non-null type check catches null synchronously and routes through catch(e: Throwable),
        // failing fast instead of hanging silently.
        val errorEvent = emittedEvents.find { it.type == SseEventType.ERROR }
        assertNotNull("Error must be emitted immediately upon null interceptor parameter", errorEvent)
        assertTrue(errorEvent?.message?.contains("Interceptor Error") == true)

        sse.stop()
        drainLoopers()
    }

    @Test
    fun testComprehensiveMetricsTracking() {
        val sse = NitroSse(dispatcher)
        val config = createMockConfig()
        sse.setup(config) { _ -> }
        detachRealNetwork(sse)
        drainLoopers()

        // Initial stats check
        val initialStats = sse.getStats()
        assertEquals(0.0, initialStats.rawBytesReceived, 0.0)
        assertEquals(0.0, initialStats.totalBytesReceived, 0.0)
        assertEquals(0.0, initialStats.chunksReceived, 0.0)
        assertEquals(0.0, initialStats.totalEventsReceived, 0.0)
        assertEquals(0.0, initialStats.commentsReceived, 0.0)
        assertEquals(0.0, initialStats.linesParsed, 0.0)
        assertEquals(0.0, initialStats.parseErrors, 0.0)
        assertEquals(0.0, initialStats.connectionAttempts, 0.0)
        assertEquals(0.0, initialStats.reconnectCount, 0.0)
        assertNull(initialStats.connectedAt)
        assertNull(initialStats.lastStatusCode)
        assertNull(initialStats.serverRetryDelayMs)
        assertNull(initialStats.timeToFirstByteMs)
        assertNull(initialStats.disconnectReason)

        // Start connection
        sse.start()
        drainLoopers()

        val reqIdField = NitroSse::class.java.getDeclaredField("requestId").apply { isAccessible = true }
        val currentReqId = reqIdField.get(sse) as String

        val eventSourceField = NitroSse::class.java.getDeclaredField("eventSource").apply { isAccessible = true }
        (eventSourceField.get(sse) as? SseEventSource)?.cancel()

        var stats = sse.getStats()
        assertEquals(1.0, stats.connectionAttempts, 0.0)

        // 1. Connection DidOpen
        val openResponse = createResponse(200, "OK", "text/event-stream")
        sse.connectionDidOpen(openResponse, currentReqId)
        drainLoopers()

        stats = sse.getStats()
        assertEquals(200.0, stats.lastStatusCode ?: 0.0, 0.0)
        assertNotNull(stats.connectedAt)

        // 2. Data chunk received
        sse.connectionDidReceiveDataChunk(128L, currentReqId)
        drainLoopers()

        stats = sse.getStats()
        assertEquals(1.0, stats.chunksReceived, 0.0)
        assertEquals(128.0, stats.rawBytesReceived, 0.0)
        assertNotNull(stats.timeToFirstByteMs)

        // 3. Lines parsed
        sse.connectionDidParseLines(4, currentReqId)
        drainLoopers()

        stats = sse.getStats()
        assertEquals(4.0, stats.linesParsed, 0.0)

        // 4. Message received
        sse.connectionDidReceiveMessage("evt-1", "message", "Hello World", currentReqId)
        drainLoopers()

        stats = sse.getStats()
        assertEquals(1.0, stats.totalEventsReceived, 0.0)
        assertNotNull(stats.lastEventTime)
        assertTrue(stats.totalBytesReceived > 0.0)

        // 5. Comment (heartbeat) received
        sse.connectionDidReceiveComment("keepalive", currentReqId)
        drainLoopers()

        stats = sse.getStats()
        assertEquals(1.0, stats.commentsReceived, 0.0)
        assertNotNull(stats.lastHeartbeatTime)
        assertTrue(stats.maxEventGapMs >= 0.0)

        // 6. Server retry delay received
        sse.connectionDidReceiveRetry(5000L, currentReqId)
        drainLoopers()

        stats = sse.getStats()
        assertEquals(5000.0, stats.serverRetryDelayMs ?: 0.0, 0.0)

        // 7. Parse error
        sse.connectionDidEncounterParseError(currentReqId)
        drainLoopers()

        stats = sse.getStats()
        assertEquals(1.0, stats.parseErrors, 0.0)
        assertEquals(SseDisconnectReason.PARSER_ERROR, stats.disconnectReason)

        // 8. Buffer flushes
        sse.flush()
        drainLoopers()

        stats = sse.getStats()
        assertTrue("Buffer flush count should be > 0", stats.bufferFlushCount > 0.0)

        // 9. Stop by user
        sse.stop()
        drainLoopers()

        stats = sse.getStats()
        assertEquals(SseDisconnectReason.USER_STOP, stats.disconnectReason)
        assertNull(stats.connectedAt)
    }

    @Test
    fun testDisconnectReasonsMetrics() {
        val sse = NitroSse(dispatcher)
        val config = createMockConfig()
        sse.setup(config) { _ -> }
        detachRealNetwork(sse)
        drainLoopers()

        val reqIdField = NitroSse::class.java.getDeclaredField("requestId").apply { isAccessible = true }

        // Test 1: Server Error (500)
        sse.start()
        drainLoopers()
        var currentReqId = reqIdField.get(sse) as String
        val resp500 = createResponse(500, "Internal Server Error", "text/plain")
        sse.connectionDidFail(Exception("Server down"), resp500, "Server down", currentReqId)
        drainLoopers()

        var stats = sse.getStats()
        assertEquals(SseDisconnectReason.SERVER_ERROR, stats.disconnectReason)
        assertEquals(500.0, stats.lastStatusCode ?: 0.0, 0.0)
        assertNotNull(stats.lastErrorTime)
        assertNotNull(stats.lastReconnectDelayMs)

        // Test 2: Timeout
        sse.start()
        drainLoopers()
        currentReqId = reqIdField.get(sse) as String
        sse.connectionDidFail(java.net.SocketTimeoutException("Read timed out"), null, null, currentReqId)
        drainLoopers()

        stats = sse.getStats()
        assertEquals(SseDisconnectReason.TIMEOUT, stats.disconnectReason)

        // Test 3: Network Error
        sse.start()
        drainLoopers()
        currentReqId = reqIdField.get(sse) as String
        sse.connectionDidFail(java.net.ConnectException("Connection refused"), null, null, currentReqId)
        drainLoopers()

        stats = sse.getStats()
        assertEquals(SseDisconnectReason.NETWORK_ERROR, stats.disconnectReason)

        // Test 4: Reconnect count increments when moving from RECONNECTING to OPEN
        assertEquals(SseState.RECONNECTING, sse.getState())
        dispatcher.advanceTimeBy(35000)
        drainLoopers()

        currentReqId = reqIdField.get(sse) as String
        val resp200 = createResponse(200, "OK", "text/event-stream")
        sse.connectionDidOpen(resp200, currentReqId)
        drainLoopers()

        stats = sse.getStats()
        assertEquals(1.0, stats.reconnectCount, 0.0)
        assertEquals(SseState.OPEN, sse.getState())

        sse.stop()
        drainLoopers()
    }

    @Test
    fun testRawBytesAccumulatesAcrossReconnections() {
        val sse = NitroSse(dispatcher)
        val config = createMockConfig().copy(batchingIntervalMs = 0.0, retryIntervalMs = 1000.0, jitterFactor = 0.0)

        sse.setup(config) {}
        detachRealNetwork(sse)
        drainLoopers()

        sse.start()
        drainLoopers()

        val reqIdField = NitroSse::class.java.getDeclaredField("requestId")
        reqIdField.isAccessible = true
        var currentReqId = reqIdField.get(sse) as String

        // Attempt 1 receives 150 bytes, then fails with 500
        sse.connectionDidReceiveDataChunk(150L, currentReqId)
        val resp500 = createResponse(500, "Internal Server Error", "text/plain")
        sse.connectionDidFail(null, resp500, null, currentReqId)
        drainLoopers()

        var stats = sse.getStats()
        assertEquals(150.0, stats.rawBytesReceived, 0.0)

        // Attempt 2 reconnects, receives 200 bytes
        dispatcher.advanceTimeBy(1500)
        drainLoopers()
        currentReqId = reqIdField.get(sse) as String
        sse.connectionDidReceiveDataChunk(200L, currentReqId)
        drainLoopers()

        stats = sse.getStats()
        assertEquals(350.0, stats.rawBytesReceived, 0.0)

        sse.stop()
        drainLoopers()
    }

    @Test
    fun testConnectionDidReceiveMessageOrderingAndObsoleteRequestDiscard() {
        val sse = NitroSse(dispatcher)
        val config = createMockConfig().copy(batchingIntervalMs = 0.0)
        val emittedEvents = mutableListOf<SseEvent>()

        sse.setup(config) { events ->
            emittedEvents.addAll(events)
        }
        detachRealNetwork(sse)
        drainLoopers()

        val isRunningField = NitroSse::class.java.getDeclaredField("isRunning")
        isRunningField.isAccessible = true
        (isRunningField.get(sse) as AtomicBoolean).set(true)

        val reqIdField = NitroSse::class.java.getDeclaredField("requestId")
        reqIdField.isAccessible = true
        val currentReqId = "test-req-ordering-id"
        reqIdField.set(sse, currentReqId)

        val resp200 = createResponse(200, "OK", "text/event-stream")

        // Dispatch open and message in succession
        sse.connectionDidOpen(resp200, currentReqId)
        sse.connectionDidReceiveMessage("1", "message", "first", currentReqId)

        // Dispatch a message with an obsolete / mismatched requestId
        sse.connectionDidReceiveMessage("2", "message", "obsolete", "obsolete-req-id")

        drainLoopers()

        val nonStateEvents = emittedEvents.filter { it.type != SseEventType.STATE }
        assertEquals(2, nonStateEvents.size)
        assertEquals(SseEventType.OPEN, nonStateEvents[0].type)
        assertEquals(SseEventType.MESSAGE, nonStateEvents[1].type)
        assertEquals("first", nonStateEvents[1].data)

        sse.stop()
        drainLoopers()
    }

    @Test
    fun testStateMutationRejectedWhenRequestRetiresConcurrently() {
        val sse = NitroSse(dispatcher)
        val config = createMockConfig().copy(batchingIntervalMs = 0.0)
        val emittedEvents = mutableListOf<SseEvent>()

        sse.setup(config) { events ->
            emittedEvents.addAll(events)
        }
        detachRealNetwork(sse)
        drainLoopers()

        val isRunningField = NitroSse::class.java.getDeclaredField("isRunning")
        isRunningField.isAccessible = true
        (isRunningField.get(sse) as AtomicBoolean).set(true)

        val reqIdField = NitroSse::class.java.getDeclaredField("requestId")
        reqIdField.isAccessible = true
        val initialReqId = "req-1"
        reqIdField.set(sse, initialReqId)

        val lastIdField = NitroSse::class.java.getDeclaredField("lastProcessedId")
        lastIdField.isAccessible = true

        // Simulate replacement attempt retirement by bumping requestId to req-2
        val replacementReqId = "req-2"
        reqIdField.set(sse, replacementReqId)

        // Stale callbacks entering from retired attempt req-1
        sse.connectionDidReceiveMessage("stale-msg-id", "message", "stale payload", initialReqId)
        sse.connectionDidReceiveComment("stale comment", initialReqId)
        sse.connectionDidReceiveRetry(8888L, initialReqId)
        sse.connectionDidUpdateLastEventId("stale-id-only", initialReqId)

        drainLoopers()

        // Verify state mutations from retired request are rejected
        assertNull("lastProcessedId must not be overwritten by retired request", lastIdField.get(sse))
        val stats = sse.getStats()
        assertEquals(0.0, stats.totalEventsReceived, 0.0)
        assertEquals(0.0, stats.commentsReceived, 0.0)
        assertEquals(0.0, stats.serverRetryDelayMs ?: 0.0, 0.0)

        // Verify no events delivered to buffer
        val nonStateEvents = emittedEvents.filter { it.type != SseEventType.STATE }
        assertTrue("No events should be delivered from retired request", nonStateEvents.isEmpty())

        sse.stop()
        drainLoopers()
    }

    @Test
    fun testParserResourceLimitViolationIsFatalNoReconnect() {
        val sse = NitroSse(dispatcher)
        val config = createMockConfig()
        val emittedEvents = mutableListOf<SseEvent>()

        sse.setup(config) { events ->
            emittedEvents.addAll(events)
        }
        detachRealNetwork(sse)
        drainLoopers()
        sse.start()
        drainLoopers()

        val reqIdField = NitroSse::class.java.getDeclaredField("requestId")
        reqIdField.isAccessible = true
        val actualReqId = reqIdField.get(sse) as String

        val error = SseParserLimitException("SSE line exceeded maximum limit of 16777216 bytes")
        sse.connectionDidFail(error, null, null, actualReqId)
        drainLoopers()

        assertEquals("Resource limit violation must be fatal (FAILED) rather than entering RECONNECTING", SseState.FAILED, sse.getState())
        assertEquals("Disconnect reason should be PARSER_ERROR", SseDisconnectReason.PARSER_ERROR, sse.getStats().disconnectReason)
    }

    @Test
    fun testTransportTimeoutAfter200ResponseDoesNotOverwriteWithStatusCode200() {
        val sse = NitroSse(dispatcher)
        val config = createMockConfig()
        val emittedEvents = mutableListOf<SseEvent>()

        sse.setup(config) { events ->
            emittedEvents.addAll(events)
        }
        detachRealNetwork(sse)
        drainLoopers()
        sse.start()
        drainLoopers()

        val reqIdField = NitroSse::class.java.getDeclaredField("requestId")
        reqIdField.isAccessible = true
        val actualReqId = reqIdField.get(sse) as String

        // Stream opens with HTTP 200 OK
        val response = createResponse(200, "OK", "text/event-stream")
        sse.connectionDidOpen(response, actualReqId)
        drainLoopers()

        // Socket later times out with SocketTimeoutException
        val timeoutError = java.net.SocketTimeoutException("Read timed out")
        sse.connectionDidFail(timeoutError, response, null, actualReqId)
        drainLoopers()

        val errorEvent = emittedEvents.find { it.type == SseEventType.ERROR }
        assertNotNull("Error event must be emitted on transport timeout", errorEvent)
        assertNull("Transport timeout must not report a statusCode", errorEvent?.statusCode)
    }

    @Test
    fun testNetworkInterfaceChangeIsDebounced() {
        val sse = NitroSse(dispatcher)
        val config = createMockConfig()
        sse.setup(config) { _ -> }
        detachRealNetwork(sse)
        drainLoopers()
        sse.start()
        drainLoopers()

        val reqIdField = NitroSse::class.java.getDeclaredField("requestId").apply { isAccessible = true }
        val actualReqId = reqIdField.get(sse) as String
        val eventSourceField = NitroSse::class.java.getDeclaredField("eventSource").apply { isAccessible = true }
        (eventSourceField.get(sse) as? SseEventSource)?.cancel()

        val response = createResponse(200, "OK", "text/event-stream")
        sse.connectionDidOpen(response, actualReqId)
        drainLoopers()

        val versionField = NitroSse::class.java.getDeclaredField("connectionAttemptVersion").apply { isAccessible = true }
        val versionObj = versionField.get(sse) as java.util.concurrent.atomic.AtomicInteger
        val initialVersion = versionObj.get()

        val mockCaps = org.mockito.Mockito.mock(android.net.NetworkCapabilities::class.java)

        // Rapid flapping: 3 interface changes within debounce window
        sse.handleNetworkChange(isAvailable = true, interfaceChanged = true, capabilities = mockCaps)
        sse.handleNetworkChange(isAvailable = true, interfaceChanged = true, capabilities = mockCaps)
        sse.handleNetworkChange(isAvailable = true, interfaceChanged = true, capabilities = mockCaps)
        dispatcher.executePending()

        // Before advancing virtual time by debounce window (1000ms), version must NOT have changed
        assertEquals("Debounce should prevent immediate restart", initialVersion, versionObj.get())

        // Advance virtual time by 1000ms
        dispatcher.advanceTimeBy(1000)
        drainLoopers()

        // Debounced restart executed exactly once (restart() claims a single new attempt version)
        assertEquals("Debounced restart should execute once", initialVersion + 1, versionObj.get())
        sse.stop()
        drainLoopers()
    }

    @Test
    fun testNetworkLossCancelsPendingDebouncedRestart() {
        val sse = NitroSse(dispatcher)
        val config = createMockConfig()
        sse.setup(config) { _ -> }
        detachRealNetwork(sse)
        drainLoopers()
        sse.start()
        drainLoopers()

        val reqIdField = NitroSse::class.java.getDeclaredField("requestId").apply { isAccessible = true }
        val actualReqId = reqIdField.get(sse) as String
        val eventSourceField = NitroSse::class.java.getDeclaredField("eventSource").apply { isAccessible = true }
        (eventSourceField.get(sse) as? SseEventSource)?.cancel()

        val response = createResponse(200, "OK", "text/event-stream")
        sse.connectionDidOpen(response, actualReqId)
        drainLoopers()

        val versionField = NitroSse::class.java.getDeclaredField("connectionAttemptVersion").apply { isAccessible = true }
        val versionObj = versionField.get(sse) as java.util.concurrent.atomic.AtomicInteger
        val initialVersion = versionObj.get()

        val mockCaps = org.mockito.Mockito.mock(android.net.NetworkCapabilities::class.java)

        // Trigger interface change
        sse.handleNetworkChange(isAvailable = true, interfaceChanged = true, capabilities = mockCaps)
        dispatcher.executePending()

        // Before debounce fires, network is lost
        sse.handleNetworkChange(isAvailable = false, interfaceChanged = false, capabilities = null)
        drainLoopers()
        val lostVersion = versionObj.get()

        // Advance virtual time by 1000ms
        dispatcher.advanceTimeBy(1000)
        drainLoopers()

        // The debounced restart must have been cancelled; stream remains paused
        assertEquals(SseState.PAUSED, sse.getState())
        assertEquals("Debounced restart must be cancelled on network loss", lostVersion, versionObj.get())
        sse.stop()
        drainLoopers()
    }

    /**
     * Swaps the OkHttp client for one whose dispatcher never runs real socket calls, so tests deterministically
     * drive connection callbacks without racing a real connection attempt to localhost.
     */
    private fun detachRealNetwork(sse: NitroSse) {
        val noOpExecutor = object : java.util.concurrent.AbstractExecutorService() {
            override fun shutdown() {}
            override fun shutdownNow(): MutableList<Runnable> = mutableListOf()
            override fun isShutdown(): Boolean = false
            override fun isTerminated(): Boolean = false
            override fun awaitTermination(timeout: Long, unit: java.util.concurrent.TimeUnit): Boolean = true
            override fun execute(command: Runnable) {}
        }
        val clientField = NitroSse::class.java.getDeclaredField("client").apply { isAccessible = true }
        clientField.set(sse, okhttp3.OkHttpClient.Builder().dispatcher(okhttp3.Dispatcher(noOpExecutor)).build())
    }

    @Test
    fun testStartAfterQueuedRestartStillCleansUpRetiredCycle() {
        val sse = NitroSse(dispatcher)
        sse.setup(createMockConfig()) { _ -> }
        detachRealNetwork(sse)
        drainLoopers()
        sse.start()
        drainLoopers()

        val caps = org.mockito.Mockito.mock(android.net.NetworkCapabilities::class.java)
        sse.handleNetworkChange(true, true, caps)
        val debounceField = NitroSse::class.java.getDeclaredField("networkRestartRunnable").apply { isAccessible = true }
        assertNotNull("Debounced network restart must be scheduled", debounceField.get(sse))

        // Both issued from the JS thread before the dispatcher drains: start() supersedes restart()'s version.
        sse.restart()
        sse.start()
        drainLoopers()

        assertNull("restart() task must still release the retired cycle's timers", debounceField.get(sse))
        sse.dispose()
        drainLoopers()
    }

    @Test
    fun testRestartClearsHibernationResumeFlags() {
        val sse = NitroSse(dispatcher)
        sse.setup(createMockConfig()) { _ -> }
        detachRealNetwork(sse)
        drainLoopers()
        sse.start()
        drainLoopers()

        val background = NitroSse::class.java.getDeclaredMethod("handleAppBackground").apply { isAccessible = true }
        background.invoke(sse)
        assertEquals(SseState.PAUSED, sse.getState())
        val pausedField = NitroSse::class.java.getDeclaredField("wasRunningBeforePaused").apply { isAccessible = true }
        assertTrue(pausedField.getBoolean(sse))

        sse.restart()
        drainLoopers()
        assertFalse("restart() must supersede the pending background-resume intent", pausedField.getBoolean(sse))

        // Fatal failure of the restarted stream must not be resurrected by a later foreground event.
        val reqIdField = NitroSse::class.java.getDeclaredField("requestId").apply { isAccessible = true }
        sse.connectionDidFail(null, createResponse(204, "No Content"), null, reqIdField.get(sse) as String)
        drainLoopers()
        assertEquals(SseState.FAILED, sse.getState())

        val foreground = NitroSse::class.java.getDeclaredMethod("handleAppForeground").apply { isAccessible = true }
        foreground.invoke(sse)
        drainLoopers()
        assertEquals("FAILED is terminal and must not be revived by foreground", SseState.FAILED, sse.getState())
        sse.dispose()
        drainLoopers()
    }

    @Test
    fun testRestartDeliversPriorBufferedEventsBeforeReconnectingState() {
        val batches = mutableListOf<List<SseEvent>>()
        val sse = NitroSse(dispatcher)
        val config = createMockConfig().copy(batchingIntervalMs = 500.0)
        sse.setup(config) { events -> batches.add(events.toList()) }
        detachRealNetwork(sse)
        drainLoopers()
        sse.start()
        drainLoopers()

        val reqIdField = NitroSse::class.java.getDeclaredField("requestId").apply { isAccessible = true }
        val reqId = reqIdField.get(sse) as String
        sse.connectionDidOpen(createResponse(200, "OK"), reqId)
        drainLoopers()
        sse.flush()
        batches.clear()

        sse.connectionDidReceiveMessage("1", "message", "from_old_connection", reqId)
        drainLoopers()
        assertTrue("Message must still be batched", batches.isEmpty())

        sse.restart()

        val flattened = batches.flatten()
        assertEquals(listOf(SseEventType.MESSAGE, SseEventType.STATE), flattened.map { it.type })
        assertEquals("Old message must be delivered in its own batch before the state change", 2, batches.size)
        assertEquals(SseState.RECONNECTING, flattened[1].state)
        sse.dispose()
        drainLoopers()
    }

    private fun createResolvedInterceptorPromise(
        headers: Map<String, String>
    ): Promise<Promise<Map<String, String>>> {
        @Suppress("UNCHECKED_CAST")
        val p1 = org.mockito.Mockito.mock(Promise::class.java) as Promise<Promise<Map<String, String>>>
        @Suppress("UNCHECKED_CAST")
        val p2 = org.mockito.Mockito.mock(Promise::class.java) as Promise<Map<String, String>>
        org.mockito.Mockito.`when`(p1.then(anyLambda())).thenAnswer { invocation ->
            @Suppress("UNCHECKED_CAST")
            val cb = invocation.getArgument<(Promise<Map<String, String>>) -> Unit>(0)
            cb(p2)
            p1
        }
        org.mockito.Mockito.`when`(p1.catch(anyLambda())).thenReturn(p1)
        org.mockito.Mockito.`when`(p2.then(anyLambda())).thenAnswer { invocation ->
            @Suppress("UNCHECKED_CAST")
            val cb = invocation.getArgument<(Map<String, String>) -> Unit>(0)
            cb(headers)
            p2
        }
        org.mockito.Mockito.`when`(p2.catch(anyLambda())).thenReturn(p2)
        return p1
    }

    private fun waitForCondition(timeoutMs: Long = 5000L, condition: () -> Boolean) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            drainLoopers()
            if (condition()) return
            Thread.sleep(15)
        }
        drainLoopers()
        assertTrue("Condition timed out after ${timeoutMs}ms", condition())
    }

    @Test
    fun testCoordinatorPreservesErrorBodyDataOnHttp403WithoutInterceptor() {
        val sse = NitroSse(dispatcher)
        val config = createMockConfig()
        val emittedEvents = mutableListOf<SseEvent>()

        sse.setup(config) { events ->
            emittedEvents.addAll(events)
        }
        detachRealNetwork(sse)
        drainLoopers()
        sse.start()
        drainLoopers()

        val reqIdField = NitroSse::class.java.getDeclaredField("requestId").apply { isAccessible = true }
        val actualReqId = reqIdField.get(sse) as String

        val errorResponse = createResponse(403, "Forbidden")
        val jsonErrorBody = """{"code":"input_rejected","message":"输入包含违规内容","risk":100}"""
        sse.connectionDidFail(null, errorResponse, jsonErrorBody, actualReqId)
        drainLoopers()

        assertFalse(sse.isActive())
        assertEquals(SseState.FAILED, sse.getState())

        val errorEvent = emittedEvents.find { it.type == SseEventType.ERROR }
        assertNotNull(errorEvent)
        assertEquals(403.0, errorEvent?.statusCode)
        assertEquals("Auth Error (403) - No interceptor provided. Stopping.", errorEvent?.message)
        assertEquals(jsonErrorBody, errorEvent?.data)
        sse.dispose()
        drainLoopers()
    }

    @Test
    fun testCoordinatorPreservesErrorBodyDataOnHttp403AuthRetryAndLimitReached() {
        val server = okhttp3.mockwebserver.MockWebServer()
        server.start()
        try {
            val jsonErrorBody = """{"code":"forbidden","message":"访问受限"}"""
            repeat(2) {
                server.enqueue(
                    okhttp3.mockwebserver.MockResponse()
                        .setResponseCode(403)
                        .addHeader("Content-Type", "application/json")
                        .setBody(jsonErrorBody)
                )
            }
            val sse = NitroSse(dispatcher)
            val config = createMockConfig().copy(
                url = server.url("/events").toString(),
                maxAuthRetries = 1.0,
                retryIntervalMs = 1000.0,
                jitterFactor = 0.0
            )
            val emittedEvents = mutableListOf<SseEvent>()
            var interceptorCalls = 0
            val interceptor: () -> Promise<Promise<Map<String, String>>> = {
                interceptorCalls++
                createResolvedInterceptorPromise(mapOf("Authorization" to "Bearer attempt-$interceptorCalls"))
            }

            sse.setup(config, { events -> emittedEvents.addAll(events) }, interceptor)
            drainLoopers()
            sse.start()

            waitForCondition { sse.getState() == SseState.RECONNECTING }
            assertEquals(1, interceptorCalls)

            // Trigger scheduled backoff reconnect -> hits 2nd 403 -> exceeds maxAuthRetries(1)
            dispatcher.advanceTimeBy(2000L)
            waitForCondition { sse.getState() == SseState.FAILED }
            assertEquals(2, interceptorCalls)

            val errorEvents = emittedEvents.filter { it.type == SseEventType.ERROR }
            assertEquals(2, errorEvents.size)
            assertEquals("Auth Error (403) - Retry 1/1. Refreshing token...", errorEvents[0].message)
            assertEquals(jsonErrorBody, errorEvents[0].data)
            assertEquals("Auth Error (403) - Retry limit reached (1). Stopping.", errorEvents[1].message)
            assertEquals(jsonErrorBody, errorEvents[1].data)
            sse.dispose()
            drainLoopers()
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun testCoordinatorPreservesErrorBodyDataMessagesRetryAndOrderAcrossStatuses() {
        val sse = NitroSse(dispatcher)
        val config = createMockConfig().copy(maxReconnectAttempts = 10.0)
        val emittedEvents = mutableListOf<SseEvent>()
        val interceptor: () -> Promise<Promise<Map<String, String>>> = {
            createResolvedInterceptorPromise(mapOf("Authorization" to "Bearer fresh"))
        }

        sse.setup(config, { events -> emittedEvents.addAll(events) }, interceptor)
        detachRealNetwork(sse)
        drainLoopers()
        sse.start()
        drainLoopers()

        val reqIdField = NitroSse::class.java.getDeclaredField("requestId").apply { isAccessible = true }

        // 1. 401 Auth Retry
        reqIdField.set(sse, "req-401")
        sse.connectionDidFail(null, createResponse(401, "Unauthorized"), """{"error":"unauth"}""", "req-401")
        drainLoopers()

        // 2. 408 Request Timeout
        reqIdField.set(sse, "req-408")
        sse.connectionDidFail(null, createResponse(408, "Request Timeout"), "timeout-body", "req-408")
        drainLoopers()

        // 3. 429 with Retry-After
        val resp429RetryAfter = Response.Builder()
            .request(Request.Builder().url(TEST_URL).build())
            .protocol(Protocol.HTTP_1_1)
            .code(429)
            .message("Too Many Requests")
            .header("Retry-After", "2")
            .body("".toResponseBody(null))
            .build()
        reqIdField.set(sse, "req-429-ra")
        sse.connectionDidFail(null, resp429RetryAfter, """{"error":"retry_after"}""", "req-429-ra")
        drainLoopers()
        val delayAfter429 = sse.getStats().lastReconnectDelayMs ?: 0.0

        // 4. 429 without Retry-After
        reqIdField.set(sse, "req-429")
        sse.connectionDidFail(null, createResponse(429, "Too Many Requests"), """{"error":"rate_limit"}""", "req-429")
        drainLoopers()

        // 5. 500 Server Error
        reqIdField.set(sse, "req-500")
        sse.connectionDidFail(null, createResponse(500, "Server Error"), "Gateway Down", "req-500")
        drainLoopers()

        // 6. 503 with Retry-After
        val resp503RetryAfter = Response.Builder()
            .request(Request.Builder().url(TEST_URL).build())
            .protocol(Protocol.HTTP_1_1)
            .code(503)
            .message("Service Unavailable")
            .header("Retry-After", "3")
            .body("".toResponseBody(null))
            .build()
        reqIdField.set(sse, "req-503-ra")
        sse.connectionDidFail(null, resp503RetryAfter, "<html>maintenance</html>", "req-503-ra")
        drainLoopers()

        // 7. 503 without Retry-After
        reqIdField.set(sse, "req-503")
        sse.connectionDidFail(null, createResponse(503, "Service Unavailable"), "Overloaded", "req-503")
        drainLoopers()

        // 8. Empty error body normalizes to null
        reqIdField.set(sse, "req-403-empty")
        sse.connectionDidFail(null, createResponse(403, "Forbidden"), "", "req-403-empty")
        drainLoopers()

        val errorEvents = emittedEvents.filter { it.type == SseEventType.ERROR }
        assertEquals(8, errorEvents.size)

        assertEquals(401.0, errorEvents[0].statusCode)
        assertEquals("Auth Error (401) - Retry 1/3. Refreshing token...", errorEvents[0].message)
        assertEquals("""{"error":"unauth"}""", errorEvents[0].data)

        assertEquals(408.0, errorEvents[1].statusCode)
        assertEquals("Link lost (408)", errorEvents[1].message)
        assertEquals("timeout-body", errorEvents[1].data)

        assertEquals(429.0, errorEvents[2].statusCode)
        assertTrue(errorEvents[2].retry!! in 2500.0..3500.0)
        assertEquals(errorEvents[2].retry!!, delayAfter429, 0.01)
        assertTrue(errorEvents[2].message?.startsWith("Retry-After received:") == true)
        assertEquals("""{"error":"retry_after"}""", errorEvents[2].data)

        assertEquals(429.0, errorEvents[3].statusCode)
        assertEquals("Rate Limited (429). Retrying with backoff...", errorEvents[3].message)
        assertEquals("""{"error":"rate_limit"}""", errorEvents[3].data)

        assertEquals(500.0, errorEvents[4].statusCode)
        assertEquals("Server Error (500): Gateway Down", errorEvents[4].message)
        assertEquals("Gateway Down", errorEvents[4].data)

        assertEquals(503.0, errorEvents[5].statusCode)
        assertTrue(errorEvents[5].retry!! in 3500.0..4500.0)
        assertEquals("<html>maintenance</html>", errorEvents[5].data)

        assertEquals(503.0, errorEvents[6].statusCode)
        assertEquals("Server Error (503): Overloaded", errorEvents[6].message)
        assertEquals("Overloaded", errorEvents[6].data)

        assertEquals(403.0, errorEvents[7].statusCode)
        assertNull(errorEvents[7].data)

        sse.dispose()
        drainLoopers()
    }

    @Test
    fun testEndToEndMockWebServerHttp403Utf8JsonAndAuthRecoveryAndStopMidBody() {
        val server = okhttp3.mockwebserver.MockWebServer()
        server.start()
        try {
            // 1. E2E: HTTP 403 UTF-8 JSON without interceptor reaches JS callback
            val json403 = """{"code":"input_rejected","message":"输入包含违规内容","risk":100}"""
            server.enqueue(
                okhttp3.mockwebserver.MockResponse()
                    .setResponseCode(403)
                    .addHeader("Content-Type", "application/json")
                    .setBody(json403)
            )
            val sse1 = NitroSse(dispatcher)
            val events1 = mutableListOf<SseEvent>()
            sse1.setup(
                createMockConfig().copy(
                    url = server.url("/events").toString()
                )
            ) { events1.addAll(it) }
            drainLoopers()
            sse1.start()

            waitForCondition { sse1.getState() == SseState.FAILED }
            assertEquals(
                listOf(SseEventType.STATE, SseEventType.ERROR, SseEventType.STATE),
                events1.map { it.type }
            )
            val err1 = events1.first { it.type == SseEventType.ERROR }
            assertEquals(403.0, err1.statusCode)
            assertEquals("Auth Error (403) - No interceptor provided. Stopping.", err1.message)
            assertEquals(json403, err1.data)
            server.takeRequest()
            sse1.dispose()
            drainLoopers()

            // 2. E2E: HTTP 403 with interceptor -> backoff -> 200 SSE stream -> consecutiveAuthErrors reset
            val expiredBody = """{"code":"token_expired"}"""
            server.enqueue(
                okhttp3.mockwebserver.MockResponse()
                    .setResponseCode(403)
                    .addHeader("Content-Type", "application/json")
                    .setBody(expiredBody)
            )
            server.enqueue(
                okhttp3.mockwebserver.MockResponse()
                    .setResponseCode(200)
                    .addHeader("Content-Type", "text/event-stream")
                    .setBody("data: recovered\n\n")
            )
            server.enqueue(
                okhttp3.mockwebserver.MockResponse()
                    .setResponseCode(403)
                    .addHeader("Content-Type", "application/json")
                    .setBody(expiredBody)
            )

            val sse2 = NitroSse(dispatcher)
            val events2 = mutableListOf<SseEvent>()
            var tokenIndex = 0
            val interceptor: () -> Promise<Promise<Map<String, String>>> = {
                tokenIndex++
                createResolvedInterceptorPromise(mapOf("Authorization" to "Bearer token-$tokenIndex"))
            }
            sse2.setup(
                createMockConfig().copy(
                    url = server.url("/events").toString(),
                    maxAuthRetries = 1.0,
                    maxReconnectAttempts = 5.0,
                    retryIntervalMs = 1000.0,
                    jitterFactor = 0.0
                ),
                { events2.addAll(it) },
                interceptor
            )
            drainLoopers()
            sse2.start()

            waitForCondition { sse2.getState() == SseState.RECONNECTING }
            val firstAuthErr = events2.first { it.type == SseEventType.ERROR }
            assertEquals(expiredBody, firstAuthErr.data)
            assertEquals("Auth Error (403) - Retry 1/1. Refreshing token...", firstAuthErr.message)

            // Backoff fires -> 200 stream opens -> message delivered -> EOF schedules reconnect
            dispatcher.advanceTimeBy(1500L)
            waitForCondition { events2.any { it.type == SseEventType.MESSAGE } }
            val req1 = server.takeRequest()
            val req2 = server.takeRequest()
            assertEquals("Bearer token-1", req1.getHeader("Authorization"))
            assertEquals("Bearer token-2", req2.getHeader("Authorization"))
            assertEquals("recovered", events2.first { it.type == SseEventType.MESSAGE }.data)

            // Next reconnect hits 403: because consecutiveAuthErrors reset on 200, it retries 1/1 instead of failing
            dispatcher.advanceTimeBy(1500L)
            waitForCondition { events2.count { it.type == SseEventType.ERROR } >= 2 }
            val secondAuthErr = events2.filter { it.type == SseEventType.ERROR }[1]
            assertEquals("Auth Error (403) - Retry 1/1. Refreshing token...", secondAuthErr.message)
            assertEquals(expiredBody, secondAuthErr.data)
            server.takeRequest()
            sse2.dispose()
            drainLoopers()

            // 3. E2E: stop() mid-read of stalled 403 body emits no error event
            server.enqueue(
                okhttp3.mockwebserver.MockResponse()
                    .setResponseCode(403)
                    .addHeader("Content-Type", "application/json")
                    .setBody("{\"partial\":1234567890")
                    .throttleBody(11, 5, java.util.concurrent.TimeUnit.SECONDS)
            )
            val sse3 = NitroSse(dispatcher)
            val events3 = mutableListOf<SseEvent>()
            sse3.setup(
                createMockConfig().copy(
                    url = server.url("/events").toString(),
                    connectionTimeoutMs = 5000.0
                )
            ) { events3.addAll(it) }
            drainLoopers()
            sse3.start()
            drainLoopers()
            Thread.sleep(100)
            sse3.stop()
            drainLoopers()
            Thread.sleep(50)
            drainLoopers()

            assertEquals(SseState.CLOSED, sse3.getState())
            assertFalse(
                "stop() mid-403-body must not emit ERROR event",
                events3.any { it.type == SseEventType.ERROR }
            )
            sse3.dispose()
            drainLoopers()

            // 4. E2E: stalled 403 body past connectionTimeoutMs arrives quickly with partial data
            server.enqueue(
                okhttp3.mockwebserver.MockResponse()
                    .setResponseCode(403)
                    .addHeader("Content-Type", "application/json")
                    .setBody("{\"partial\":1234567890")
                    .throttleBody(11, 2, java.util.concurrent.TimeUnit.SECONDS)
            )
            val sse4 = NitroSse(dispatcher)
            val events4 = mutableListOf<SseEvent>()
            sse4.setup(
                createMockConfig().copy(
                    url = server.url("/events").toString(),
                    connectionTimeoutMs = 300.0,
                    readTimeoutMs = 300000.0
                )
            ) { events4.addAll(it) }
            drainLoopers()
            val startMs = System.currentTimeMillis()
            sse4.start()
            waitForCondition(timeoutMs = 3000L) { sse4.getState() == SseState.FAILED }
            val elapsedMs = System.currentTimeMillis() - startMs
            assertTrue("Stalled 403 must complete near connectionTimeoutMs, not readTimeoutMs (elapsed=${elapsedMs}ms)", elapsedMs < 3000L)
            val err4 = events4.first { it.type == SseEventType.ERROR }
            assertEquals(403.0, err4.statusCode)
            assertEquals("{\"partial\":", err4.data)
            sse4.dispose()
            drainLoopers()
        } finally {
            server.shutdown()
        }
    }

    /**
     * Runs [rounds] sessions (open, [traffic], clean close) through direct delegate calls on the virtual
     * dispatcher and returns the reconnect delay in ms after each. [afterRounds] may run further sessions.
     */
    private fun reconnectDelays(
        minStableConnectionMs: Double = 60000.0,
        maxReconnectAttempts: Double = -1.0,
        maxRetryIntervalMs: Double = 30000.0,
        rounds: Int = 3,
        traffic: (NitroSse, String) -> Unit = { _, _ -> },
        afterRounds: (sse: NitroSse, errors: List<String?>, runSession: () -> Unit) -> Unit = { _, _, _ -> }
    ): List<Double?> {
        val sse = NitroSse(dispatcher)
        val errors = mutableListOf<String?>()
        sse.setup(
            createMockConfig().copy(
                retryIntervalMs = 1000.0,
                maxRetryIntervalMs = maxRetryIntervalMs,
                maxReconnectAttempts = maxReconnectAttempts,
                minStableConnectionMs = minStableConnectionMs
            )
        ) { events -> events.filter { it.type == SseEventType.ERROR }.mapTo(errors) { it.message } }
        detachRealNetwork(sse)
        drainLoopers()
        sse.start()
        drainLoopers()

        val reqIdField = NitroSse::class.java.getDeclaredField("requestId").apply { isAccessible = true }
        val runSession = {
            val requestId = reqIdField.get(sse) as String
            sse.connectionDidOpen(createResponse(200, "OK", "text/event-stream"), requestId)
            traffic(sse, requestId)
            sse.connectionDidClose(requestId)
            drainLoopers()
        }

        val delays = mutableListOf<Double?>()
        repeat(rounds) {
            runSession()
            assertEquals(SseState.RECONNECTING, sse.getState())
            val delay = sse.getStats().lastReconnectDelayMs
            delays.add(delay)
            assertNull(reqIdField.get(sse))
            dispatcher.advanceTimeBy(delay!!.toLong())
            drainLoopers()
            assertNotNull("The next attempt must start after the recorded delay", reqIdField.get(sse))
        }
        assertEquals(emptyList<String?>(), errors)
        afterRounds(sse, errors, runSession)

        sse.stop()
        drainLoopers()
        return delays
    }

    @Test
    fun testEmptySessionsBackOffExponentially() {
        assertEquals(listOf(1000.0, 2000.0, 4000.0), reconnectDelays())
    }

    @Test
    fun testCommentOnlySessionsDoNotResetBackoff() {
        val delays = reconnectDelays(traffic = { sse, id -> sse.connectionDidReceiveComment("ok", id) })
        assertEquals(listOf(1000.0, 2000.0, 4000.0), delays)
    }

    @Test
    fun testADataEventResetsBackoff() {
        val delays = reconnectDelays(traffic = { sse, id -> sse.connectionDidReceiveMessage(null, null, "hi", id) })
        assertEquals(listOf(1000.0, 1000.0, 1000.0), delays)
    }

    @Test
    fun testMinStableConnectionMs0RestoresResetOnOpen() {
        assertEquals(listOf(1000.0, 1000.0, 1000.0), reconnectDelays(minStableConnectionMs = 0.0))
    }

    @Test
    fun testEmptySessionsCountTowardMaxReconnectAttempts() {
        reconnectDelays(maxReconnectAttempts = 3.0) { sse, errors, runSession ->
            runSession() // 4th close
            assertEquals(SseState.FAILED, sse.getState())
            assertEquals(listOf("Max reconnection attempts reached (3)."), errors)
        }
    }

    @Test
    fun testEmptySessionsBackOffFromServerRetryUpToMaxRetryIntervalMs() {
        val delays = reconnectDelays(
            maxRetryIntervalMs = 12000.0,
            traffic = { sse, id -> sse.connectionDidReceiveRetry(5000L, id) }
        )
        assertEquals(listOf(5000.0, 10000.0, 12000.0), delays)
    }

    /** Records lifecycle events as `state:connecting`, `open`, `error(http_error)`, ... */
    private inner class ReasonHarness(
        config: SseConfig = createMockConfig().copy(retryIntervalMs = 1000.0, maxReconnectAttempts = -1.0),
        onBeforeRequest: (() -> Promise<Promise<Map<String, String>>>)? = null
    ) {
        val sse = NitroSse(dispatcher)
        val trace = mutableListOf<String>()
        val events = mutableListOf<SseEvent>()
        val errors get() = events.filter { it.type == SseEventType.ERROR }
        private val requestIdField =
            NitroSse::class.java.getDeclaredField("requestId").apply { isAccessible = true }
        private val requestId get() = requestIdField.get(sse) as String

        init {
            sse.setup(config, ::record, onBeforeRequest)
            detachRealNetwork(sse)
            drainLoopers()
            sse.start()
            drainLoopers()
        }

        private fun record(events: Array<SseEvent>) {
            this.events.addAll(events)
            events.filter { it.type != SseEventType.MESSAGE && it.type != SseEventType.HEARTBEAT }.mapTo(trace) {
                val state = it.state?.let { state -> ":${state.name.lowercase()}" }.orEmpty()
                val reason = it.reason?.let { reason -> "(${reason.name.lowercase()})" }.orEmpty()
                "${it.type.name.lowercase()}$state$reason"
            }
        }

        fun open() {
            sse.connectionDidOpen(createResponse(200, "OK", "text/event-stream"), requestId)
            drainLoopers()
        }

        fun message(data: String) {
            sse.connectionDidReceiveMessage(null, null, data, requestId)
            drainLoopers()
        }

        fun fail(t: Throwable?, response: Response? = null) {
            sse.connectionDidFail(t, response, null, requestId)
            drainLoopers()
        }

        fun close() {
            sse.connectionDidClose(requestId)
            drainLoopers()
        }

        fun reconnect() {
            dispatcher.advanceTimeBy(sse.getStats().lastReconnectDelayMs!!.toLong())
            drainLoopers()
        }

        fun finish() {
            sse.dispose()
            drainLoopers()
        }
    }

    @Test
    fun `read timeout reports read_timeout and never emits stale`() {
        val harness = ReasonHarness()
        harness.open()
        harness.fail(java.net.SocketTimeoutException("timeout"))

        assertEquals(
            listOf(
                "state:connecting",
                "state:open",
                "open",
                "error(read_timeout)",
                "state:reconnecting(read_timeout)"
            ),
            harness.trace
        )
        harness.finish()
    }

    @Test
    fun `connect timeout reports connect_timeout`() {
        val harness = ReasonHarness()
        harness.fail(java.net.SocketTimeoutException("timeout"))

        assertEquals(
            listOf("state:connecting", "error(connect_timeout)", "state:reconnecting(connect_timeout)"),
            harness.trace
        )
        harness.finish()
    }

    @Test
    fun `connect timeout after an earlier open session reports connect_timeout`() {
        val harness = ReasonHarness()
        harness.open()
        harness.fail(java.net.SocketTimeoutException("timeout"))
        harness.reconnect()
        harness.trace.clear()
        harness.fail(java.net.SocketTimeoutException("timeout"))

        assertEquals(
            listOf("error(connect_timeout)", "state:reconnecting(connect_timeout)"),
            harness.trace
        )
        harness.finish()
    }

    @Test
    fun `clean close reports server_closed without an error event`() {
        val harness = ReasonHarness()
        harness.open()
        harness.close()

        assertEquals(
            listOf("state:connecting", "state:open", "open", "state:reconnecting(server_closed)"),
            harness.trace
        )
        harness.finish()
    }

    @Test
    fun `fatal 404 reports http_error on error and failed`() {
        val harness = ReasonHarness()
        harness.fail(null, createResponse(404, "Not Found"))

        assertEquals(
            listOf("state:connecting", "error(http_error)", "state:failed(http_error)"),
            harness.trace
        )
        harness.finish()
    }

    @Test
    fun `auth limit reports auth_limit`() {
        val harness = ReasonHarness(
            createMockConfig().copy(retryIntervalMs = 1000.0, maxAuthRetries = 1.0),
            { createResolvedInterceptorPromise(emptyMap()) }
        )
        harness.fail(null, createResponse(401, "Unauthorized"))
        harness.reconnect()
        harness.fail(null, createResponse(401, "Unauthorized"))

        assertEquals(
            listOf(
                "state:connecting",
                "error(auth_error)",
                "state:reconnecting(auth_error)",
                "error(auth_limit)",
                "state:failed(auth_limit)"
            ),
            harness.trace
        )
        harness.finish()
    }

    @Test
    fun `restart carries no reason`() {
        val harness = ReasonHarness()
        harness.open()
        harness.trace.clear()
        harness.sse.restart()
        drainLoopers()

        assertEquals(listOf("state:reconnecting"), harness.trace)
        harness.finish()
    }

    @Test
    fun `reason follows the latest failure while reconnecting`() {
        val harness = ReasonHarness()
        harness.fail(null, createResponse(503, "Service Unavailable"))
        harness.reconnect()
        harness.fail(java.io.IOException("reset"))

        // Android does not report CONNECTING between automatic attempts.
        assertEquals(
            listOf(
                "state:connecting",
                "error(http_error)",
                "state:reconnecting(http_error)",
                "error(network_error)",
                "state:reconnecting(network_error)"
            ),
            harness.trace
        )
        harness.finish()
    }

    @Test
    fun `interceptor failure updates the reason while reconnecting`() {
        var calls = 0
        val harness = ReasonHarness(
            createMockConfig().copy(retryIntervalMs = 1000.0),
            {
                calls++
                check(calls == 1) { "token refresh failed" }
                createResolvedInterceptorPromise(emptyMap())
            }
        )
        harness.fail(null, createResponse(503, "Service Unavailable"))
        harness.reconnect()

        assertEquals(
            listOf(
                "state:connecting",
                "error(http_error)",
                "state:reconnecting(http_error)",
                "error(interceptor_error)",
                "state:reconnecting(interceptor_error)"
            ),
            harness.trace
        )
        harness.finish()
    }

    @Test
    fun `repeated failures with the same reason do not repeat the state event`() {
        val harness = ReasonHarness()
        harness.fail(java.io.IOException("reset"))
        harness.reconnect()
        harness.fail(java.io.IOException("reset"))

        assertEquals(
            listOf(
                "state:connecting",
                "error(network_error)",
                "state:reconnecting(network_error)",
                "error(network_error)"
            ),
            harness.trace
        )
        harness.finish()
    }

    @Test
    fun `restart while reconnecting lets the same reason be reported again`() {
        val harness = ReasonHarness()
        harness.fail(java.io.IOException("reset"))
        assertEquals(
            listOf("state:connecting", "error(network_error)", "state:reconnecting(network_error)"),
            harness.trace
        )

        harness.trace.clear()
        harness.sse.restart()
        drainLoopers()
        assertEquals("restart() itself must not emit a state event", emptyList<String>(), harness.trace)
        harness.fail(java.io.IOException("reset"))
        assertEquals(listOf("error(network_error)", "state:reconnecting(network_error)"), harness.trace)
        harness.finish()
    }

    @Test
    fun `max reconnect attempts reports max_reconnect_attempts`() {
        val harness = ReasonHarness(createMockConfig().copy(maxReconnectAttempts = 0.0))
        harness.fail(null, createResponse(500, "Internal Server Error"))

        assertEquals(
            listOf(
                "state:connecting",
                "error(http_error)",
                "error(max_reconnect_attempts)",
                "state:failed(max_reconnect_attempts)"
            ),
            harness.trace
        )
        harness.finish()
    }

    @Test
    fun `interceptor failures report interceptor_error, then auth_limit`() {
        val harness = ReasonHarness(
            createMockConfig().copy(retryIntervalMs = 1000.0, maxAuthRetries = 1.0),
            { throw IllegalStateException("token refresh failed") }
        )
        harness.reconnect()

        assertEquals(
            listOf(
                "state:connecting",
                "error(interceptor_error)",
                "state:reconnecting(interceptor_error)",
                "error(auth_limit)",
                "state:failed(auth_limit)"
            ),
            harness.trace
        )
        harness.finish()
    }

    @Test
    fun `an unsupported URL reports invalid_config`() {
        val harness = ReasonHarness(createMockConfig().copy(url = "ftp://localhost/events"))

        assertEquals(
            listOf("state:connecting", "error(invalid_config)", "state:failed(invalid_config)"),
            harness.trace
        )
        harness.finish()
    }

    /** An error the client raises itself has no transport code: stats record its `reason` (same on Web and iOS). */
    @Test
    fun `stats record the reason of errors the client raises itself`() {
        val interceptor = ReasonHarness(
            createMockConfig().copy(retryIntervalMs = 1000.0, maxAuthRetries = 1.0),
            { throw IllegalStateException("token refresh failed") }
        )
        assertEquals("interceptor_error", interceptor.sse.getStats().lastErrorCode)
        assertNotNull(interceptor.sse.getStats().lastErrorTime)
        interceptor.reconnect()
        assertEquals("auth_limit", interceptor.sse.getStats().lastErrorCode)
        interceptor.finish()

        val invalidUrl = ReasonHarness(createMockConfig().copy(url = "ftp://localhost/events"))
        assertEquals("invalid_config", invalidUrl.sse.getStats().lastErrorCode)
        invalidUrl.finish()

        val exhausted = ReasonHarness(createMockConfig().copy(maxReconnectAttempts = 0.0))
        exhausted.fail(null, createResponse(500, "Internal Server Error"))
        assertEquals("max_reconnect_attempts", exhausted.sse.getStats().lastErrorCode)
        exhausted.finish()
    }

    @Test
    fun `message events carry no statusCode`() {
        val harness = ReasonHarness()
        harness.open()
        harness.message("hi")

        val messages = harness.events.filter { it.type == SseEventType.MESSAGE }
        assertEquals(listOf("hi"), messages.map { it.data })
        assertNull(messages.single().statusCode)
        harness.finish()
    }

    @Test
    fun `errors without an HTTP response carry no statusCode`() {
        // onBeforeRequest fails: first a retry, then the auth limit.
        val rejecting = ReasonHarness(
            createMockConfig().copy(retryIntervalMs = 1000.0, maxAuthRetries = 1.0),
            { throw IllegalStateException("token refresh failed") }
        )
        rejecting.reconnect()
        assertEquals(
            listOf(SseEventReason.INTERCEPTOR_ERROR, SseEventReason.AUTH_LIMIT),
            rejecting.errors.map { it.reason }
        )
        assertEquals(listOf(null, null), rejecting.errors.map { it.statusCode })
        rejecting.finish()

        val invalidUrl = ReasonHarness(createMockConfig().copy(url = "ftp://localhost/events"))
        assertEquals(listOf(SseEventReason.INVALID_CONFIG), invalidUrl.errors.map { it.reason })
        assertEquals(listOf(null), invalidUrl.errors.map { it.statusCode })
        invalidUrl.finish()
    }

    @Test
    fun `http errors keep their statusCode`() {
        val harness = ReasonHarness()
        harness.fail(null, createResponse(404, "Not Found"))

        assertEquals(listOf(404.0), harness.errors.map { it.statusCode })
        harness.finish()
    }

    @Test
    fun `invalid content type keeps the response statusCode`() {
        val harness = ReasonHarness()
        harness.fail(InvalidContentTypeException("text/plain"), createResponse(200, "OK", "text/plain"))

        assertEquals(listOf(SseEventReason.INVALID_RESPONSE), harness.errors.map { it.reason })
        assertEquals(listOf(200.0), harness.errors.map { it.statusCode })
        harness.finish()
    }

    @Test
    fun `transport errors carry no statusCode`() {
        val harness = ReasonHarness()
        harness.fail(java.io.IOException("Proxy connection failed"))

        assertEquals(listOf(SseEventReason.NETWORK_ERROR), harness.errors.map { it.reason })
        assertEquals(listOf(null), harness.errors.map { it.statusCode })
        harness.finish()
    }

    @Test
    fun `SseEventReader preserves initialLastEventId for events without id field`() {
        val buffer = okio.Buffer().writeUtf8("data: resumed\n\n")
        val reader = SseEventReader(buffer, initialLastEventId = "42")
        val received = mutableListOf<Pair<String?, String>>()
        val callback = object : SseEventReader.Callback {
            override fun onEvent(id: String?, type: String?, data: String) {
                received.add(id to data)
            }
            override fun onComment(comment: String) {}
            override fun onRetryChange(retryMs: Long) {}
        }

        assertTrue(reader.processNextEvent(callback))
        assertEquals(listOf("42" to "resumed"), received)
    }

    @Test
    fun `setLastProcessedId with empty string clears lastProcessedId`() {
        val sse = NitroSse(dispatcher)
        sse.setup(createMockConfig().copy(headers = mapOf("Last-Event-ID" to "42"))) { _ -> }
        detachRealNetwork(sse)
        drainLoopers()

        val lastIdField = NitroSse::class.java.getDeclaredField("lastProcessedId").apply { isAccessible = true }
        assertEquals("42", lastIdField.get(sse))

        sse.setLastProcessedId("")
        assertNull(lastIdField.get(sse))
        sse.dispose()
    }

    @Test
    fun `start while reconnecting clears active requestId before connectWithFreshBackoff`() {
        val sse = NitroSse(dispatcher)
        sse.setup(createMockConfig().copy(retryIntervalMs = 1000.0, jitterFactor = 0.0)) { _ -> }
        detachRealNetwork(sse)
        drainLoopers()
        sse.start()
        drainLoopers()

        val reqIdField = NitroSse::class.java.getDeclaredField("requestId").apply { isAccessible = true }
        val firstReqId = reqIdField.get(sse) as String
        sse.connectionDidFail(java.io.IOException("drop"), null, null, firstReqId)
        drainLoopers()
        assertEquals(SseState.RECONNECTING, sse.getState())

        // Simulate an in-flight reconnect attempt that already has a requestId
        dispatcher.advanceTimeBy(1000)
        drainLoopers()
        val inFlightReqId = reqIdField.get(sse) as String

        // Retry Now via start(): requestId must be cleared synchronously before dispatcher runs
        sse.start()
        assertNull(reqIdField.get(sse))

        // Late failure from the retired in-flight socket must be ignored
        sse.connectionDidFail(java.io.IOException("stale"), null, null, inFlightReqId)
        drainLoopers()
        assertEquals(SseState.CONNECTING, sse.getState())
        sse.dispose()
    }
}
