package com.margelo.nitro.nitrosse

import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody
import okhttp3.ResponseBody.Companion.toResponseBody
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import okio.Buffer
import okio.BufferedSource
import okio.Source
import okio.Timeout
import okio.buffer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Unit tests for [SseReconnectStrategy], [SseEventBuffer], and [SseConnectionHandler] core logic.
 *
 * Verifies exponential backoff delay bounds, full jitter calculation, HTTP Retry-After header parsing,
 * event buffer capacity/timer flushing, multi-threaded event submission, and OkHttp listener delivery.
 */
class NitroSseLogicTest {
    companion object {
        private const val TEST_URL = "http://localhost:33333/events"
    }

    /** A hostile or misconfigured server must not be able to freeze reconnects with a huge `retry:` (parity with Web). */
    @Test
    fun testServerRetryIsCappedByMaxRetryIntervalOnCleanClose() {
        val strategy = SseReconnectStrategy()
        strategy.configure(1000.0, 30000.0, 0.0, -1, 10000.0)

        strategy.updateRetryInterval(120_000.0)
        assertEquals(30_000L, strategy.nextDelay(isError = false))

        strategy.updateRetryInterval(Long.MAX_VALUE.toDouble()) // accepted by the parser
        assertEquals(30_000L, strategy.nextDelay(isError = false))

        // Values below the cap are still honored.
        strategy.updateRetryInterval(5_000.0)
        assertEquals(5_000L, strategy.nextDelay(isError = false))
    }

    /** Before the cap, `retry: Long.MAX_VALUE` produced delays that overflow Handler.postDelayed and fire instantly. */
    @Test
    fun testServerRetryCapAppliesBeforeJitter() {
        val strategy = SseReconnectStrategy()
        strategy.configure(1000.0, 30000.0, 0.5, -1, 10000.0)
        strategy.updateRetryInterval(Long.MAX_VALUE.toDouble())
        val delays = List(50) { strategy.nextDelay(isError = false) }
        assertTrue("$delays", delays.all { it in 15_000L..45_000L })
        assertTrue("Jitter must be applied: $delays", delays.any { it < 30_000L })
        assertTrue("The cap must not cut the jitter off: $delays", delays.any { it > 30_000L })
    }

    @Test
    fun testReconnectStrategyRecordAttempt() {
        val strategy = SseReconnectStrategy()
        strategy.configure(
            retryIntervalMs = 1000.0,
            maxRetryIntervalMs = 30000.0,
            jitterFactor = 0.0,
            maxReconnectAttempts = 2,
            minStableConnectionMs = 10000.0
        )

        assertEquals(0, strategy.currentReconnectAttempts)
        assertEquals(1, strategy.recordAttempt())
        assertEquals(1, strategy.currentReconnectAttempts)
        assertFalse(strategy.hasReachedMaxAttempts())

        assertEquals(2, strategy.recordAttempt())
        assertTrue(strategy.hasReachedMaxAttempts())

        strategy.reset()
        assertEquals(0, strategy.currentReconnectAttempts)
        assertFalse(strategy.hasReachedMaxAttempts())
    }

    private fun stableSessionStrategy(minStableConnectionMs: Double) =
        SseReconnectStrategy().apply { configure(1000.0, 30000.0, 0.0, -1, minStableConnectionMs) }

    @Test
    fun testSettleSessionResetsBackoffOnlyForStableSessions() {
        val strategy = stableSessionStrategy(10000.0)

        assertFalse("Never opened", strategy.settleSession(0L))
        assertEquals(1000L, strategy.nextDelay(isError = true))
        assertEquals(2000L, strategy.nextDelay(isError = true))

        strategy.markSessionOpened(100_000L)
        assertTrue(strategy.hasOpenSession)
        assertFalse("9,999 ms without data", strategy.settleSession(109_999L))
        assertFalse(strategy.hasOpenSession)
        assertEquals("Counter kept", 4000L, strategy.nextDelay(isError = true))

        strategy.markSessionOpened(200_000L)
        assertTrue("Exactly 10,000 ms", strategy.settleSession(210_000L))
        assertEquals("Counter reset", 1000L, strategy.nextDelay(isError = true))
        assertEquals(2000L, strategy.nextDelay(isError = true))

        strategy.markSessionOpened(300_000L)
        strategy.markDataReceived()
        assertTrue("Data makes the session stable immediately", strategy.settleSession(300_001L))
        assertEquals(1000L, strategy.nextDelay(isError = true))

        assertFalse("Settle consumed the session", strategy.settleSession(999_999L))
        strategy.markDataReceived() // no-op without an open session
        assertFalse(strategy.settleSession(0L))
        strategy.markSessionOpened(400_000L)
        assertFalse("The no-op must not leak into the next session", strategy.settleSession(400_001L))

        strategy.markSessionOpened(500_000L)
        strategy.markDataReceived()
        strategy.reset()
        assertFalse(strategy.hasOpenSession)
        assertFalse("reset() clears the session marks", strategy.settleSession(999_999L))
    }

    @Test
    fun testSettleSessionTreatsEveryOpenedSessionAsStableWhenMinStableConnectionMsIsZero() {
        val strategy = stableSessionStrategy(0.0)
        strategy.markSessionOpened(5L)
        assertTrue(strategy.settleSession(5L))
    }

    @Test
    fun testInvalidMinStableConnectionMsFallsBackTo10000() {
        for (value in listOf(Double.NaN, -1.0, Double.POSITIVE_INFINITY)) {
            val strategy = stableSessionStrategy(value)
            strategy.markSessionOpened(0L)
            assertFalse("value: $value", strategy.settleSession(9_999L))
            strategy.markSessionOpened(0L)
            assertTrue("value: $value", strategy.settleSession(10_000L))
        }
    }

    @Test
    fun testRetryAfterDateParsing() {
        fun createResponse(headerValue: String?): Response {
            val request = Request.Builder().url(TEST_URL).build()
            val builder = Response.Builder()
                .request(request)
                .protocol(Protocol.HTTP_1_1)
                .code(429)
                .message("Too Many Requests")
                .body("".toResponseBody(null))
            
            if (headerValue != null) {
                builder.header("Retry-After", headerValue)
            }
            return builder.build()
        }

        // Verify parser extracts numeric Retry-After seconds (5 seconds -> 5000ms)
        val res1 = createResponse("5")
        assertEquals(5000L, SseReconnectStrategy.extractRetryAfterMillis(res1))

        // Verify parser handles HTTP-date string format targeting future timestamps
        val formatter = SimpleDateFormat("EEE, dd MMM yyyy HH:mm:ss z", Locale.US)
        formatter.timeZone = TimeZone.getTimeZone("GMT")
        val futureDate = formatter.format(Date(System.currentTimeMillis() + 3600000))
        val res2 = createResponse(futureDate)

        val extracted = SseReconnectStrategy.extractRetryAfterMillis(res2)
        assertNotNull(extracted)
        assertTrue(extracted!! > 3500000L)
        assertTrue(extracted <= 3600000L)

        // Missing header returns null to signal default backoff strategy
        val res3 = createResponse(null)
        assertNull(SseReconnectStrategy.extractRetryAfterMillis(res3))

        // Huge delay-seconds saturate instead of overflowing to a negative value (which collapsed the delay to ~1s)
        assertEquals(Long.MAX_VALUE, SseReconnectStrategy.extractRetryAfterMillis(createResponse("31536000000000000")))
        assertEquals(Long.MAX_VALUE, SseReconnectStrategy.extractRetryAfterMillis(createResponse("99999999999999999999999999")))

        // Only 1*DIGIT is valid delay-seconds (RFC 7231 §7.1.3), matching iOS and Web
        assertEquals(5000L, SseReconnectStrategy.extractRetryAfterMillis(createResponse(" 5 ")))
        assertNull(SseReconnectStrategy.extractRetryAfterMillis(createResponse("-5")))
    }

    /** A negative jitterFactor is not tested: the JS client raises it to 0 before it gets here. */
    @Test
    fun testInvalidReconnectOptionsFallBackToDefaults() {
        val strategy = SseReconnectStrategy()
        strategy.configure(Double.NaN, Double.POSITIVE_INFINITY, 0.0, -50, 10000.0)
        assertEquals(
            listOf(1000L, 2000L, 4000L, 8000L, 16000L, 30000L, 30000L),
            List(7) { strategy.nextDelay(isError = true) }
        )
        assertFalse("A negative limit means no limit", strategy.hasReachedMaxAttempts())

        strategy.configure(10000.0, 30000.0, 2.5, -1, 10000.0)
        val delays = List(50) { strategy.nextDelay(isError = false) }
        assertTrue("jitterFactor must be clamped to 1: $delays", delays.all { it <= 20_000L })
    }

    @Test
    fun testInvalidEventBufferOptionsFallBackToDefaults() {
        val flushed = mutableListOf<Int>()
        val dispatcher = TestSseDispatcher()
        val buffer = SseEventBuffer(onFlush = { events -> flushed.add(events.size) }, dispatcher = dispatcher)
        val mockEvent = SseEvent(SseEventType.MESSAGE, "test", "1", "message", null, null, null, null, null, null, null)

        buffer.configure(batchingIntervalMs = Double.NaN, maxBufferSize = 10)
        buffer.push(mockEvent)
        dispatcher.executePending()
        assertEquals("An invalid interval disables batching", listOf(1), flushed)

        flushed.clear()
        buffer.configure(batchingIntervalMs = 10000.0, maxBufferSize = -10)
        repeat(1000) { buffer.push(mockEvent) }
        dispatcher.executePending()
        assertEquals("An invalid size falls back to 1000", listOf(1000), flushed)
    }

    @Test
    fun testEventBufferBatchingByCapacity() {
        val flushedBatches = mutableListOf<Array<SseEvent>>()
        val dispatcher = TestSseDispatcher()
        val buffer = SseEventBuffer(onFlush = { events ->
            flushedBatches.add(events)
        }, dispatcher = dispatcher)

        buffer.configure(batchingIntervalMs = 10000.0, maxBufferSize = 3)

        val mockEvent = SseEvent(SseEventType.MESSAGE, "test", "1", "message", null, null, null, null, null, null, null)

        // Pushing events under max capacity should hold events without flushing
        buffer.push(mockEvent)
        buffer.push(mockEvent)
        assertEquals(0, flushedBatches.size)

        // Reaching capacity threshold must trigger buffer flush immediately
        buffer.push(mockEvent)
        dispatcher.executePending()
        assertEquals(1, flushedBatches.size)
        assertEquals(3, flushedBatches.first().size)
    }

    @Test
    fun testEventBufferCapsMaxBufferSizeAtHardLimit() {
        val flushedBatches = mutableListOf<Array<SseEvent>>()
        val dispatcher = TestSseDispatcher()
        val buffer = SseEventBuffer(onFlush = { events -> flushedBatches.add(events) }, dispatcher = dispatcher)
        buffer.configure(batchingIntervalMs = 1000.0, maxBufferSize = 15000)

        val mockEvent = SseEvent(SseEventType.MESSAGE, "test", "1", "message", null, null, null, null, null, null, null)

        repeat(10_000) { buffer.push(mockEvent) }
        dispatcher.executePending()

        assertEquals(1, flushedBatches.size)
        assertEquals(10_000, flushedBatches.first().size)
        assertEquals(1L, buffer.getBufferOverflowCount())
        assertEquals(0, buffer.getEventsBuffered())
    }

    @Test
    fun testEventBufferClear() {
        val flushed = mutableListOf<Int>()
        val dispatcher = TestSseDispatcher()
        val buffer = SseEventBuffer(onFlush = { events -> flushed.add(events.size) }, dispatcher = dispatcher)

        buffer.configure(batchingIntervalMs = 10000.0, maxBufferSize = 5)

        val mockEvent = SseEvent(SseEventType.MESSAGE, "test", "1", "message", null, null, null, null, null, null, null)

        buffer.push(mockEvent)
        buffer.push(mockEvent)
        buffer.clear()

        buffer.push(mockEvent)
        dispatcher.advanceTimeBy(10000)
        assertEquals("Only the event pushed after clear() may be delivered", listOf(1), flushed)
    }

    /** removeCallbacks() scans the whole Handler queue, so it must not run once per unbatched event. */
    @Test
    fun testEventBufferFlushOnlyCancelsAScheduledFlush() {
        var removals = 0
        val testDispatcher = TestSseDispatcher()
        val dispatcher = object : SseDispatcher by testDispatcher {
            override fun removeCallbacks(runnable: Runnable) {
                removals++
                testDispatcher.removeCallbacks(runnable)
            }
        }
        val flushed = mutableListOf<Int>()
        val buffer = SseEventBuffer(onFlush = { events -> flushed.add(events.size) }, dispatcher = dispatcher)
        val mockEvent = SseEvent(SseEventType.MESSAGE, "test", "1", "message", null, null, null, null, null, null, null)

        buffer.configure(batchingIntervalMs = 0.0, maxBufferSize = 1000)
        testDispatcher.post { repeat(100) { buffer.push(mockEvent) } }
        testDispatcher.executePending()
        assertEquals(List(100) { 1 }, flushed)
        assertEquals("No flush was scheduled, so there is nothing to cancel", 0, removals)

        flushed.clear()
        buffer.configure(batchingIntervalMs = 50.0, maxBufferSize = 1000)
        buffer.push(mockEvent)
        buffer.flush()
        assertEquals("A manual flush must cancel the scheduled one", 1, removals)
        buffer.push(mockEvent)
        testDispatcher.advanceTimeBy(49)
        assertEquals("The next batch must get its full interval", listOf(1), flushed)
        testDispatcher.advanceTimeBy(1)
        assertEquals(listOf(1, 1), flushed)
    }

    /** JS can flush from its own thread while the dispatcher is still handing over the previous batch. */
    @Test
    fun testEventBufferDeliversConcurrentFlushesInOrder() {
        val delivered = java.util.Collections.synchronizedList(mutableListOf<String?>())
        val dispatcher = TestSseDispatcher()
        lateinit var buffer: SseEventBuffer
        var other: Thread? = null
        fun event(data: String) =
            SseEvent(SseEventType.MESSAGE, data, null, null, null, null, null, null, null, null, null)
        buffer = SseEventBuffer(onFlush = { events ->
            if (other == null) {
                other = kotlin.concurrent.thread {
                    buffer.push(event("second"))
                    buffer.flush()
                }
                // Long enough for a flush that does not wait for this one
                other!!.join(200)
            }
            events.mapTo(delivered) { it.data }
        }, dispatcher = dispatcher)
        buffer.configure(batchingIntervalMs = 10000.0, maxBufferSize = 100)

        buffer.push(event("first"))
        buffer.flush()
        other!!.join()

        assertEquals(listOf("first", "second"), delivered.toList())
    }

    // MARK: - SseConnectionHandler Tests

    @Test
    fun testConnectionHandlerStreamReadFailurePassesNullResponse() {
        val server = MockWebServer()
        server.enqueue(MockResponse()
            .setHeader("Content-Type", "text/event-stream")
            .setBody("data: initial chunk\n\n")
            .setSocketPolicy(SocketPolicy.DISCONNECT_DURING_RESPONSE_BODY))
        server.start()

        val latch = CountDownLatch(1)
        var failedThrowable: Throwable? = null
        var failedResponse: Response? = null
        var failCalled = false

        val delegate = object : SseConnectionDelegate {
            override fun connectionDidOpen(response: Response, requestId: String) {}
            override fun connectionDidReceiveMessage(id: String?, type: String?, data: String, requestId: String, updatesLastEventId: Boolean) {}
            override fun connectionDidFail(t: Throwable?, response: Response?, errorBody: String?, requestId: String) {
                failCalled = true
                failedThrowable = t
                failedResponse = response
                latch.countDown()
            }
            override fun connectionDidClose(requestId: String) {}
        }

        val client = OkHttpClient.Builder().build()
        val request = Request.Builder().url(server.url("/")).build()

        val handler = SseConnectionHandler(delegate)
        val eventSource = handler.createEventSource(client, request, "test-stream-fail-id")

        assertTrue("Timeout waiting for connectionDidFail", latch.await(5, TimeUnit.SECONDS))
        assertTrue(failCalled)
        assertNotNull(failedThrowable)
        assertNull("Response must be null on stream-read exception", failedResponse)

        eventSource.cancel()
        server.shutdown()
    }

    @Test
    fun testConnectionHandlerInvalidContentTypePassesResponse() {
        val server = MockWebServer()
        server.enqueue(MockResponse()
            .setHeader("Content-Type", "text/html")
            .setBody("<html><body>Captive Portal</body></html>"))
        server.start()

        val latch = CountDownLatch(1)
        var failedThrowable: Throwable? = null
        var failedResponse: Response? = null
        var failCalled = false

        val delegate = object : SseConnectionDelegate {
            override fun connectionDidOpen(response: Response, requestId: String) {}
            override fun connectionDidReceiveMessage(id: String?, type: String?, data: String, requestId: String, updatesLastEventId: Boolean) {}
            override fun connectionDidFail(t: Throwable?, response: Response?, errorBody: String?, requestId: String) {
                failCalled = true
                failedThrowable = t
                failedResponse = response
                latch.countDown()
            }
            override fun connectionDidClose(requestId: String) {}
        }

        val client = OkHttpClient.Builder().build()
        val request = Request.Builder().url(server.url("/")).build()

        val handler = SseConnectionHandler(delegate)
        val eventSource = handler.createEventSource(client, request, "test-invalid-ct-id")

        assertTrue("Timeout waiting for connectionDidFail", latch.await(5, TimeUnit.SECONDS))
        assertTrue(failCalled)
        assertTrue(failedThrowable is InvalidContentTypeException)
        assertNotNull("Response must be non-null on invalid Content-Type", failedResponse)
        assertEquals("text/html", failedResponse?.header("Content-Type"))

        eventSource.cancel()
        server.shutdown()
    }

    @Test
    fun testReconnectStrategyOverflowWithZeroAndNonZeroRetryIntervalNeverReturnsInvalidDelay() {
        val strategy = SseReconnectStrategy()

        strategy.configure(0.0, 30000.0, 0.5, -1, 10000.0)
        for (i in 0 until 1030) {
            assertEquals("Attempt $i with retryIntervalMs=0 must clamp to 1000ms", 1000L, strategy.nextDelay(true))
        }

        strategy.configure(1000.0, 30000.0, 0.0, -1, 10000.0)
        for (i in 0 until 1030) {
            val delay = strategy.nextDelay(true)
            assertTrue("Attempt $i delay ($delay) must stay within [1000, 30000]", delay in 1000L..30000L)
        }
    }

    @Test
    fun testErrorBodyCapturedForHttpErrorStatusesSkippedFor204AndPreservesPartialBodyOnIOException() {
        val utf8Json = """{"code":"input_rejected","message":"输入包含违规内容","risk":100}"""
        val capturedCases = listOf(
            Triple(401, null, """{"error":"unauthorized"}"""),
            Triple(403, null, utf8Json),
            Triple(408, null, "Request Timeout"),
            Triple(429, null, """{"error":"rate_limited"}"""),
            Triple(503, "5", "Service Unavailable")
        )
        for ((code, retryAfter, expectedBody) in capturedCases) {
            val expectedBytes = expectedBody.toByteArray(Charsets.UTF_8)
            val body = object : ResponseBody() {
                override fun contentType() = "application/json".toMediaType()
                override fun contentLength() = expectedBytes.size.toLong()
                override fun source(): BufferedSource {
                    var offset = 0
                    val src = object : Source {
                        override fun read(sink: Buffer, byteCount: Long): Long {
                            if (offset >= expectedBytes.size) return -1L
                            val len = minOf(byteCount.toInt(), expectedBytes.size - offset)
                            sink.write(expectedBytes, offset, len)
                            offset += len
                            return len.toLong()
                        }
                        override fun timeout() = Timeout.NONE
                        override fun close() {}
                    }
                    return src.buffer()
                }
            }
            val client = OkHttpClient.Builder()
                .addInterceptor(Interceptor { chain ->
                    val builder = Response.Builder()
                        .request(chain.request())
                        .protocol(Protocol.HTTP_1_1)
                        .code(code)
                        .message("Err")
                        .body(body)
                    if (retryAfter != null) {
                        builder.header("Retry-After", retryAfter)
                    }
                    builder.build()
                })
                .build()

            val latch = CountDownLatch(1)
            var capturedBody: String? = null
            val handler = SseConnectionHandler(object : SseConnectionDelegate {
                override fun connectionDidOpen(response: Response, requestId: String) {}
                override fun connectionDidReceiveMessage(id: String?, type: String?, data: String, requestId: String, updatesLastEventId: Boolean) {}
                override fun connectionDidClose(requestId: String) {}
                override fun connectionDidFail(t: Throwable?, response: Response?, errorBody: String?, requestId: String) {
                    capturedBody = errorBody
                    latch.countDown()
                }
            })
            handler.createEventSource(client, Request.Builder().url(TEST_URL).build(), "req-capture-$code")
            assertTrue(latch.await(5, TimeUnit.SECONDS))
            assertEquals("Status $code should capture errorBody", expectedBody, capturedBody)
        }

        // HTTP 204 No Content must not attempt to read a response body
        var bodyReadAttempted204 = false
        val tracking204Body = object : ResponseBody() {
            override fun contentType() = "text/plain".toMediaType()
            override fun contentLength() = 0L
            override fun source(): BufferedSource {
                val src = object : Source {
                    override fun read(sink: Buffer, byteCount: Long): Long {
                        bodyReadAttempted204 = true
                        return -1L
                    }
                    override fun timeout() = Timeout.NONE
                    override fun close() {}
                }
                return src.buffer()
            }
        }
        val client204 = OkHttpClient.Builder()
            .addInterceptor(Interceptor { chain ->
                Response.Builder()
                    .request(chain.request())
                    .protocol(Protocol.HTTP_1_1)
                    .code(204)
                    .message("No Content")
                    .body(tracking204Body)
                    .build()
            })
            .build()
        val latch204 = CountDownLatch(1)
        var captured204Body: String? = "sentinel"
        val handler204 = SseConnectionHandler(object : SseConnectionDelegate {
            override fun connectionDidOpen(response: Response, requestId: String) {}
            override fun connectionDidReceiveMessage(id: String?, type: String?, data: String, requestId: String, updatesLastEventId: Boolean) {}
            override fun connectionDidClose(requestId: String) {}
            override fun connectionDidFail(t: Throwable?, response: Response?, errorBody: String?, requestId: String) {
                captured204Body = errorBody
                latch204.countDown()
            }
        })
        handler204.createEventSource(client204, Request.Builder().url(TEST_URL).build(), "req-204")
        assertTrue(latch204.await(5, TimeUnit.SECONDS))
        assertFalse("Status 204 should not read error body", bodyReadAttempted204)
        assertNull("Status 204 should pass null errorBody", captured204Body)

        // HTTP 500 with mid-stream IOException should preserve already-buffered partial error body
        val partialErrorBody = object : ResponseBody() {
            override fun contentType() = "text/plain".toMediaType()
            override fun contentLength() = 64L
            override fun source(): BufferedSource {
                var emitted = false
                val src = object : Source {
                    override fun read(sink: Buffer, byteCount: Long): Long {
                        if (!emitted) {
                            emitted = true
                            sink.writeUtf8("partial-500-err")
                            return 15L
                        }
                        throw IOException("stream interrupted")
                    }
                    override fun timeout() = Timeout.NONE
                    override fun close() {}
                }
                return src.buffer()
            }
        }
        val client500 = OkHttpClient.Builder()
            .addInterceptor(Interceptor { chain ->
                Response.Builder()
                    .request(chain.request())
                    .protocol(Protocol.HTTP_1_1)
                    .code(500)
                    .message("Internal Server Error")
                    .body(partialErrorBody)
                    .build()
            })
            .build()

        val latch500 = CountDownLatch(1)
        var captured500Body: String? = null
        val handler500 = SseConnectionHandler(object : SseConnectionDelegate {
            override fun connectionDidOpen(response: Response, requestId: String) {}
            override fun connectionDidReceiveMessage(id: String?, type: String?, data: String, requestId: String, updatesLastEventId: Boolean) {}
            override fun connectionDidClose(requestId: String) {}
            override fun connectionDidFail(t: Throwable?, response: Response?, errorBody: String?, requestId: String) {
                captured500Body = errorBody
                latch500.countDown()
            }
        })
        handler500.createEventSource(client500, Request.Builder().url(TEST_URL).build(), "req-500")
        assertTrue(latch500.await(5, TimeUnit.SECONDS))
        assertEquals("partial-500-err", captured500Body)
    }

    @Test
    fun testErrorBodyBoundarySizesUtf8EmptyAndCancelMidRead() {
        fun executeHandlerWithBytes(
            statusCode: Int,
            bytes: ByteArray,
            reportedContentLength: Long = bytes.size.toLong()
        ): String? {
            val body = object : ResponseBody() {
                override fun contentType() = "application/json".toMediaType()
                override fun contentLength() = reportedContentLength
                override fun source(): BufferedSource {
                    var offset = 0
                    val src = object : Source {
                        override fun read(sink: Buffer, byteCount: Long): Long {
                            if (offset >= bytes.size) return -1L
                            val len = minOf(byteCount.toInt(), bytes.size - offset)
                            sink.write(bytes, offset, len)
                            offset += len
                            return len.toLong()
                        }
                        override fun timeout() = Timeout.NONE
                        override fun close() {}
                    }
                    return src.buffer()
                }
            }
            val client = OkHttpClient.Builder()
                .addInterceptor(Interceptor { chain ->
                    Response.Builder()
                        .request(chain.request())
                        .protocol(Protocol.HTTP_1_1)
                        .code(statusCode)
                        .message("Err")
                        .body(body)
                        .build()
                })
                .build()
            val latch = CountDownLatch(1)
            var captured: String? = "sentinel"
            val handler = SseConnectionHandler(object : SseConnectionDelegate {
                override fun connectionDidOpen(response: Response, requestId: String) {}
                override fun connectionDidReceiveMessage(id: String?, type: String?, data: String, requestId: String, updatesLastEventId: Boolean) {}
                override fun connectionDidClose(requestId: String) {}
                override fun connectionDidFail(t: Throwable?, response: Response?, errorBody: String?, requestId: String) {
                    captured = errorBody
                    latch.countDown()
                }
            })
            handler.createEventSource(client, Request.Builder().url(TEST_URL).build(), "req-boundary-$statusCode")
            assertTrue(latch.await(5, TimeUnit.SECONDS))
            return captured
        }

        // Exact 8192 bytes intact; 8193 bytes truncated to 8192
        val exact8192 = ByteArray(8192) { 'A'.code.toByte() }
        assertEquals(String(exact8192, Charsets.UTF_8), executeHandlerWithBytes(403, exact8192))

        val over8193 = ByteArray(8193) { 'A'.code.toByte() }
        val captured8193 = executeHandlerWithBytes(403, over8193)
        assertEquals(8192, captured8193?.toByteArray(Charsets.UTF_8)?.size)

        // Multi-byte UTF-8 boundary: 3-byte Chinese ('中') & 4-byte emoji ('😀') straddling 8192
        val exactChinese = ("A".repeat(8189) + "中").toByteArray(Charsets.UTF_8)
        assertEquals(8192, exactChinese.size)
        assertEquals("A".repeat(8189) + "中", executeHandlerWithBytes(403, exactChinese))

        val straddleChinese = ("A".repeat(8190) + "中").toByteArray(Charsets.UTF_8)
        assertEquals(8193, straddleChinese.size)
        assertEquals("A".repeat(8190) + "\uFFFD", executeHandlerWithBytes(403, straddleChinese))

        val straddleEmoji = ("A".repeat(8190) + "😀").toByteArray(Charsets.UTF_8)
        assertEquals(8194, straddleEmoji.size)
        assertEquals("A".repeat(8190) + "\uFFFD", executeHandlerWithBytes(403, straddleEmoji))

        // Empty bodies through handler: Content-Length 0 and chunked empty (-1)
        assertNull(executeHandlerWithBytes(403, ByteArray(0), 0L))
        assertNull(executeHandlerWithBytes(403, ByteArray(0), -1L))

        // Cancel mid-read of hanging 403 body must suppress connectionDidFail and close response
        val readingStarted = CountDownLatch(1)
        val bodyClosed = CountDownLatch(1)
        val failInvoked = java.util.concurrent.atomic.AtomicBoolean(false)
        val hangingBody = object : ResponseBody() {
            override fun contentType() = "application/json".toMediaType()
            override fun contentLength() = -1L
            override fun source(): BufferedSource {
                val src = object : Source {
                    override fun read(sink: Buffer, byteCount: Long): Long {
                        readingStarted.countDown()
                        try {
                            bodyClosed.await(2, TimeUnit.SECONDS)
                        } catch (_: InterruptedException) {}
                        throw IOException("cancelled")
                    }
                    override fun timeout() = Timeout.NONE
                    override fun close() {
                        bodyClosed.countDown()
                    }
                }
                return src.buffer()
            }
        }
        val cancelClient = OkHttpClient.Builder()
            .addInterceptor(Interceptor { chain ->
                Response.Builder()
                    .request(chain.request())
                    .protocol(Protocol.HTTP_1_1)
                    .code(403)
                    .message("Forbidden")
                    .body(hangingBody)
                    .build()
            })
            .build()
        val cancelHandler = SseConnectionHandler(object : SseConnectionDelegate {
            override fun connectionDidOpen(response: Response, requestId: String) {}
            override fun connectionDidReceiveMessage(id: String?, type: String?, data: String, requestId: String, updatesLastEventId: Boolean) {}
            override fun connectionDidClose(requestId: String) {}
            override fun connectionDidFail(t: Throwable?, response: Response?, errorBody: String?, requestId: String) {
                failInvoked.set(true)
            }
        })
        val source = cancelHandler.createEventSource(cancelClient, Request.Builder().url(TEST_URL).build(), "req-cancel-403")
        assertTrue(readingStarted.await(5, TimeUnit.SECONDS))
        source.cancel()
        assertTrue("Response body must be closed on cancel", bodyClosed.await(5, TimeUnit.SECONDS))
        Thread.sleep(100)
        assertFalse("connectionDidFail must not be called after cancel", failInvoked.get())
    }
}
