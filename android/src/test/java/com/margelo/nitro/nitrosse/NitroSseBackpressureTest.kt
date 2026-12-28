package com.margelo.nitro.nitrosse

import android.os.Build
import com.facebook.soloader.SoLoader
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okio.Buffer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.util.concurrent.atomic.AtomicInteger

/** A JS thread that is blocked is simulated by not acknowledging batches. Uses real threads and sockets. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [Build.VERSION_CODES.O], shadows = [ShadowHybridNitroSseSpecCxxPart::class])
class NitroSseBackpressureTest {
    private lateinit var server: MockWebServer
    private val batches = AtomicInteger()
    private val messages = AtomicInteger()
    private val sse = NitroSse()

    @Before
    fun setUp() {
        SoLoader.setInTestMode()
        server = MockWebServer()
        server.start()
    }

    @After
    fun tearDown() {
        sse.dispose()
        server.shutdown()
    }

    private fun startStream(batchingIntervalMs: Double = 0.0, readTimeoutMs: Double = 300000.0) {
        val event = "data: ${"x".repeat(EVENT_SIZE)}\n\n"
        val body = Buffer().apply { repeat(EVENT_COUNT) { writeUtf8(event) } }
        server.enqueue(MockResponse().setHeader("Content-Type", "text/event-stream").setBody(body))
        val config = SseConfig(
            server.url("/events").toString(), HttpMethod.GET, emptyMap(), null, false, batchingIntervalMs, 1000.0,
            15000.0, readTimeoutMs, 60000.0, 60000.0, 0.0, 3.0, 3.0, false, null
        )
        sse.setup(config) { events ->
            messages.addAndGet(events.count { it.type == SseEventType.MESSAGE })
            batches.incrementAndGet()
        }
        sse.start()
    }

    private fun waitUntil(what: String, timeoutMs: Long = 20_000, condition: () -> Boolean) {
        val deadline = System.nanoTime() + timeoutMs * 1_000_000
        while (!condition()) {
            assertTrue("Timed out waiting until $what", System.nanoTime() < deadline)
            Thread.sleep(5)
        }
    }

    /** Waits until no message arrived for [quietMs] and returns how many did. */
    private fun messagesOnceQuiet(quietMs: Long = 700): Int {
        waitUntil("the stream delivers") { messages.get() > 0 }
        while (true) {
            val before = messages.get()
            Thread.sleep(quietMs)
            if (messages.get() == before) return before
        }
    }

    private fun assertPausedNearLimit() {
        val received = messagesOnceQuiet()
        val limit = (SseDeliveryGate.HIGH_WATER_MARK / EVENT_SIZE).toInt()
        assertTrue("Expected about $limit messages while JS is blocked, got $received", received in limit - 5..limit + 5)
        assertEquals("Reading is paused, not disconnected", SseState.OPEN, sse.getState())
    }

    private fun acknowledgeUntilComplete() {
        var acknowledged = 0
        waitUntil("every message arrived") {
            while (acknowledged < batches.get()) {
                sse.acknowledgeBatch()
                acknowledged++
            }
            messages.get() == EVENT_COUNT
        }
    }

    @Test
    fun readingPausesWhileJsIsBlockedAndResumesWithoutLosingEvents() {
        startStream()
        assertPausedNearLimit()
        acknowledgeUntilComplete()
    }

    /** The buffer must not hold the paused stream back until its batching interval ends. */
    @Test
    fun reachingTheLimitFlushesTheBatchBuffer() {
        startStream(batchingIntervalMs = 600_000.0)
        assertPausedNearLimit()
        val before = messages.get()
        repeat(batches.get()) { sse.acknowledgeBatch() }
        waitUntil("the stream resumes") { messages.get() > before }
    }

    @Test
    fun aPauseDoesNotCountAsAReadTimeout() {
        startStream(readTimeoutMs = 300.0)
        assertPausedNearLimit()
        acknowledgeUntilComplete()
        assertEquals(1, server.requestCount)
    }

    @Test
    fun stoppingAPausedStreamFreesItsReaderThread() {
        startStream()
        assertPausedNearLimit()
        assertTrue(pausedReaders() > 0)
        sse.stop()
        waitUntil("the reader thread is released") { pausedReaders() == 0 }
        waitUntil("the stream is closed") { sse.getState() == SseState.CLOSED }
    }

    /** The reader is ahead of JS, so the restart drops events; the server has to send exactly those again. */
    @Test
    fun aRestartDuringABacklogResumesAfterTheLastDeliveredEvent() {
        val body = Buffer().apply { repeat(500) { writeUtf8("id: ${it + 1}\ndata: x\n\n") } }
        repeat(2) {
            server.enqueue(MockResponse().setHeader("Content-Type", "text/event-stream").setBody(body.clone()))
        }
        val config = SseConfig(
            server.url("/events").toString(), HttpMethod.GET, emptyMap(), null, false, 0.0, 1000.0,
            15000.0, 300000.0, 60000.0, 60000.0, 0.0, 3.0, 3.0, false, null
        )
        val restarted = AtomicInteger()
        sse.setup(config) { events ->
            if (events.any { it.id == "100" } && restarted.getAndIncrement() == 0) {
                Thread.sleep(500) // lets the reader parse the rest of the body
                sse.restart()
            }
            sse.acknowledgeBatch()
        }
        sse.start()

        waitUntil("the stream restarts") { server.requestCount == 2 }
        server.takeRequest()
        assertEquals("100", server.takeRequest().getHeader("Last-Event-ID"))
    }

    @Test
    fun aServerIdOutsideAsciiIsSentBack() {
        val stream = MockResponse().setHeader("Content-Type", "text/event-stream")
        repeat(2) { server.enqueue(stream.clone().setBody("id: msg-\u2192-\u00e9\ndata: x\n\n")) }
        val config = SseConfig(
            server.url("/events").toString(), HttpMethod.GET, emptyMap(), null, false, 0.0, 1000.0,
            15000.0, 300000.0, 60000.0, 60000.0, 0.0, 3.0, 3.0, false, null
        )
        val restarted = AtomicInteger()
        sse.setup(config) { events ->
            if (events.any { it.type == SseEventType.MESSAGE } && restarted.getAndIncrement() == 0) sse.restart()
            sse.acknowledgeBatch()
        }
        sse.start()

        waitUntil("the stream restarts with that id") { server.requestCount == 2 }
        server.takeRequest()
        assertEquals("msg-\u2192-\u00e9", server.takeRequest().getHeader("Last-Event-ID"))
    }

    private fun pausedReaders(): Int = Thread.getAllStackTraces().values.count { stack ->
        stack.any { it.className.endsWith("SseDeliveryGate") && it.methodName == "awaitCapacity" }
    }

    private companion object {
        const val EVENT_SIZE = 100 * 1024
        const val EVENT_COUNT = 480
    }
}
