package com.margelo.nitro.nitrosse

import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.net.SocketTimeoutException

class SseFailureClassifierTest {
    private val testUrl = "http://localhost:33333/events"

    private fun makeResponse(code: Int, headers: Map<String, String> = emptyMap()): Response {
        val builder = Response.Builder()
            .request(Request.Builder().url(testUrl).build())
            .protocol(Protocol.HTTP_1_1)
            .code(code)
            .message("HTTP $code")
        headers.forEach { (k, v) -> builder.header(k, v) }
        return builder.build()
    }

    @Test
    fun `isEventStreamContentType matches exact mime and rejects spoofed content types`() {
        assertTrue(SseFailureClassifier.isEventStreamContentType("text/event-stream"))
        assertTrue(SseFailureClassifier.isEventStreamContentType("TEXT/EVENT-STREAM; charset=utf-8"))
        assertTrue(SseFailureClassifier.isEventStreamContentType("  text/event-stream ; charset=utf-8 "))

        assertFalse(SseFailureClassifier.isEventStreamContentType(null))
        assertFalse(SseFailureClassifier.isEventStreamContentType(""))
        assertFalse(SseFailureClassifier.isEventStreamContentType("application/json"))
        assertFalse(SseFailureClassifier.isEventStreamContentType("application/text/event-stream"))
        assertFalse(SseFailureClassifier.isEventStreamContentType("text/event-stream-v2"))
    }

    @Test
    fun `disconnectReason maps server, parser, timeout, and network errors`() {
        val parserCtx = SseFailureClassifier.buildContext(SseParserLimitException("Too large"), null, null)
        assertEquals(SseDisconnectReason.PARSER_ERROR, SseFailureClassifier.disconnectReason(parserCtx))

        val timeoutCtx = SseFailureClassifier.buildContext(SocketTimeoutException("Read timed out"), null, null)
        assertEquals(SseDisconnectReason.TIMEOUT, SseFailureClassifier.disconnectReason(timeoutCtx))

        val badMimeResp = makeResponse(200, mapOf("Content-Type" to "application/text/event-stream"))
        val badMimeCtx = SseFailureClassifier.buildContext(null, badMimeResp, null)
        assertEquals(SseDisconnectReason.SERVER_ERROR, SseFailureClassifier.disconnectReason(badMimeCtx))

        val netCtx = SseFailureClassifier.buildContext(IOException("Reset"), null, null)
        assertEquals(SseDisconnectReason.NETWORK_ERROR, SseFailureClassifier.disconnectReason(netCtx))
    }

    /** A response that is not an event stream is the server's doing, whatever its status (same on Web and iOS). */
    @Test
    fun `disconnectReason of a non-stream response is server_error`() {
        for (status in listOf(201, 202, 304)) {
            val response = makeResponse(status, mapOf("Content-Type" to "text/event-stream"))
            val context = SseFailureClassifier.buildContext(null, response, null)
            assertEquals(
                "HTTP $status",
                SseDisconnectReason.SERVER_ERROR,
                SseFailureClassifier.disconnectReason(context)
            )
        }
    }

    @Test
    fun `disconnectReason of a stream that drops after HTTP 200 is network_error`() {
        val response = makeResponse(200, mapOf("Content-Type" to "text/event-stream"))
        val context = SseFailureClassifier.buildContext(IOException("Reset"), response, null)
        assertEquals(SseDisconnectReason.NETWORK_ERROR, SseFailureClassifier.disconnectReason(context))
    }

    @Test
    fun `classify handles terminal failures`() {
        val policy = SseFailurePolicyInput(
            hasInterceptor = false,
            nextAuthAttempt = 1,
            maxAuthRetries = 3,
            maxRetryIntervalMs = 30_000L,
            hasOpened = false,
            retryAfterJitterMs = 1_000L
        )

        val ctx204 = SseFailureClassifier.buildContext(null, makeResponse(204), null)
        assertEquals(
            SseFailureDecision.FailAndStop("No Content (204). Stopping.", 204.0, SseEventReason.INVALID_RESPONSE),
            SseFailureClassifier.classify(ctx204, policy)
        )

        val ctxMime = SseFailureClassifier.buildContext(
            InvalidContentTypeException("bad"),
            makeResponse(200, mapOf("Content-Type" to "text/plain")),
            null
        )
        assertEquals(
            SseFailureDecision.FailAndStop(
                "Invalid Content-Type: expected text/event-stream. Stopping.",
                200.0,
                SseEventReason.INVALID_RESPONSE
            ),
            SseFailureClassifier.classify(ctxMime, policy)
        )

        val ctxLimit = SseFailureClassifier.buildContext(SseParserLimitException("Line too long"), null, null)
        assertEquals(
            SseFailureDecision.FailAndStop("Line too long", null, SseEventReason.PARSER_ERROR),
            SseFailureClassifier.classify(ctxLimit, policy)
        )

        val ctx201 = SseFailureClassifier.buildContext(
            null,
            makeResponse(201, mapOf("Content-Type" to "text/event-stream")),
            null
        )
        assertEquals(
            SseFailureDecision.FailAndStop(
                "HTTP 201 is not a valid SSE response. Stopping.",
                201.0,
                SseEventReason.INVALID_RESPONSE
            ),
            SseFailureClassifier.classify(ctx201, policy)
        )

        val ctx400 = SseFailureClassifier.buildContext(null, makeResponse(400), "  Bad Request  ")
        assertEquals(
            SseFailureDecision.FailAndStop("Fatal Error (400): Bad Request", 400.0, SseEventReason.HTTP_ERROR),
            SseFailureClassifier.classify(ctx400, policy)
        )
    }

    @Test
    fun `classify stops on every client error that a retry cannot fix`() {
        val policy = SseFailurePolicyInput(
            hasInterceptor = true,
            nextAuthAttempt = 1,
            maxAuthRetries = 3,
            maxRetryIntervalMs = 30_000L,
            hasOpened = false
        )
        for (code in listOf(404, 405, 409, 410, 413, 422, 451, 499)) {
            assertEquals(
                SseFailureDecision.FailAndStop(
                    "Fatal Error ($code). Stopping.",
                    code.toDouble(),
                    SseEventReason.HTTP_ERROR
                ),
                SseFailureClassifier.classify(
                    SseFailureClassifier.buildContext(null, makeResponse(code), null),
                    policy
                )
            )
        }
    }

    @Test
    fun `classify handles auth decisions`() {
        val ctx403 = SseFailureClassifier.buildContext(null, makeResponse(403), null)

        assertEquals(
            SseFailureDecision.FailAndStop(
                "Auth Error (403) - No interceptor provided. Stopping.",
                403.0,
                SseEventReason.AUTH_ERROR
            ),
            SseFailureClassifier.classify(
                ctx403,
                SseFailurePolicyInput(false, 1, 3, 30_000L, false, 1_000L)
            )
        )

        assertEquals(
            SseFailureDecision.AuthRetry("Auth Error (403) - Retry 2/3. Refreshing token...", 403.0),
            SseFailureClassifier.classify(
                ctx403,
                SseFailurePolicyInput(true, 2, 3, 30_000L, false, 1_000L)
            )
        )

        assertEquals(
            SseFailureDecision.AuthLimitReached("Auth Error (403) - Retry limit reached (3). Stopping.", 403.0),
            SseFailureClassifier.classify(
                ctx403,
                SseFailurePolicyInput(true, 4, 3, 30_000L, false, 1_000L)
            )
        )
    }

    @Test
    fun `classify handles retry-after, rate limit, and transient errors`() {
        val policy = SseFailurePolicyInput(
            hasInterceptor = false,
            nextAuthAttempt = 1,
            maxAuthRetries = 3,
            maxRetryIntervalMs = 10_000L,
            hasOpened = false,
            retryAfterJitterMs = 1_000L
        )

        val ctx503 = SseFailureClassifier.buildContext(
            null,
            makeResponse(503, mapOf("Retry-After" to "60")),
            null
        )
        assertEquals(
            SseFailureDecision.RetryAfter("Retry-After received: 11s", 503.0, 11_000L),
            SseFailureClassifier.classify(ctx503, policy)
        )

        // Hostile Retry-After (1 billion years in seconds, or beyond Long) is still clamped to max + jitter
        for (hostile in listOf("31536000000000000", "99999999999999999999999999")) {
            val ctxHostile = SseFailureClassifier.buildContext(
                null,
                makeResponse(429, mapOf("Retry-After" to hostile)),
                null
            )
            assertEquals(
                "Retry-After: $hostile",
                SseFailureDecision.RetryAfter("Retry-After received: 11s", 429.0, 11_000L),
                SseFailureClassifier.classify(ctxHostile, policy)
            )
        }

        val ctx429 = SseFailureClassifier.buildContext(null, makeResponse(429), null)
        assertEquals(
            SseFailureDecision.TransientRetry(
                "Rate Limited (429). Retrying with backoff...",
                429.0,
                SseEventReason.HTTP_ERROR
            ),
            SseFailureClassifier.classify(ctx429, policy)
        )

        val ctx500 = SseFailureClassifier.buildContext(null, makeResponse(500), " Gateway down ")
        assertEquals(
            SseFailureDecision.TransientRetry("Server Error (500): Gateway down", 500.0, SseEventReason.HTTP_ERROR),
            SseFailureClassifier.classify(ctx500, policy)
        )

        val ctxTimeout = SseFailureClassifier.buildContext(SocketTimeoutException("Timed out"), null, null)
        assertEquals(
            SseFailureDecision.TransientRetry("Timed out", null, SseEventReason.CONNECT_TIMEOUT),
            SseFailureClassifier.classify(ctxTimeout, policy)
        )

        // Retry-After: 0 with 500ms jitter must still enforce 1000ms minimum floor
        val minFloorPolicy = SseFailurePolicyInput(
            hasInterceptor = false,
            nextAuthAttempt = 1,
            maxAuthRetries = 3,
            maxRetryIntervalMs = 10_000L,
            hasOpened = false,
            retryAfterJitterMs = 500L
        )
        val ctx429Zero = SseFailureClassifier.buildContext(
            null,
            makeResponse(429, mapOf("Retry-After" to "0")),
            null
        )
        assertEquals(
            SseFailureDecision.RetryAfter("Retry-After received: 1s", 429.0, 1_000L),
            SseFailureClassifier.classify(ctx429Zero, minFloorPolicy)
        )

        // Large 400/500 body is truncated to 256 chars in message preview
        val longBody = "A".repeat(400)
        val ctxLong400 = SseFailureClassifier.buildContext(null, makeResponse(400), longBody)
        assertEquals(
            SseFailureDecision.FailAndStop("Fatal Error (400): ${"A".repeat(256)}…", 400.0, SseEventReason.HTTP_ERROR),
            SseFailureClassifier.classify(ctxLong400, policy)
        )
    }

    private data class ReasonCase(
        val name: String,
        val expected: SseEventReason,
        val throwable: Throwable? = null,
        val response: Response? = null,
        val hasInterceptor: Boolean = false,
        val nextAuthAttempt: Int = 1,
        val hasOpened: Boolean = false
    )

    private fun httpCase(
        code: Int,
        expected: SseEventReason,
        headers: Map<String, String> = emptyMap(),
        hasInterceptor: Boolean = false,
        nextAuthAttempt: Int = 1
    ) = ReasonCase(
        name = "HTTP $code $headers interceptor=$hasInterceptor attempt=$nextAuthAttempt",
        expected = expected,
        response = makeResponse(code, headers),
        hasInterceptor = hasInterceptor,
        nextAuthAttempt = nextAuthAttempt
    )

    @Test
    fun `classify attaches reason`() {
        val timeout = SocketTimeoutException("Timed out")
        val reset = IOException("Reset")
        val timeoutWithInterceptor = ReasonCase(
            "timeout with status 403 and interceptor",
            SseEventReason.AUTH_ERROR,
            timeout,
            makeResponse(403),
            hasInterceptor = true
        )
        val eventStream = mapOf("Content-Type" to "text/event-stream")
        val cases = listOf(
            ReasonCase("timeout before open", SseEventReason.CONNECT_TIMEOUT, timeout, hasOpened = false),
            ReasonCase("timeout after open", SseEventReason.READ_TIMEOUT, timeout, hasOpened = true),
            ReasonCase(
                "timeout after open with the 200 response",
                SseEventReason.READ_TIMEOUT,
                timeout,
                makeResponse(200, eventStream),
                hasOpened = true
            ),
            ReasonCase("transport before open", SseEventReason.NETWORK_ERROR, reset, hasOpened = false),
            ReasonCase("transport after open", SseEventReason.NETWORK_ERROR, reset, hasOpened = true),
            httpCase(408, SseEventReason.HTTP_ERROR),
            httpCase(429, SseEventReason.HTTP_ERROR),
            httpCase(429, SseEventReason.HTTP_ERROR, mapOf("Retry-After" to "2")),
            httpCase(503, SseEventReason.HTTP_ERROR),
            httpCase(503, SseEventReason.HTTP_ERROR, mapOf("Retry-After" to "2")),
            httpCase(500, SseEventReason.HTTP_ERROR),
            httpCase(400, SseEventReason.HTTP_ERROR),
            httpCase(404, SseEventReason.HTTP_ERROR),
            httpCase(401, SseEventReason.AUTH_ERROR, hasInterceptor = true),
            httpCase(403, SseEventReason.AUTH_ERROR, hasInterceptor = true),
            httpCase(401, SseEventReason.AUTH_ERROR),
            httpCase(403, SseEventReason.AUTH_ERROR),
            httpCase(401, SseEventReason.AUTH_LIMIT, hasInterceptor = true, nextAuthAttempt = 4),
            httpCase(403, SseEventReason.AUTH_LIMIT, hasInterceptor = true, nextAuthAttempt = 4),
            httpCase(204, SseEventReason.INVALID_RESPONSE),
            httpCase(201, SseEventReason.INVALID_RESPONSE, eventStream),
            httpCase(304, SseEventReason.INVALID_RESPONSE),
            httpCase(200, SseEventReason.INVALID_RESPONSE, mapOf("Content-Type" to "text/html")),
            ReasonCase(
                "parser limit",
                SseEventReason.PARSER_ERROR,
                SseParserLimitException("Line too long"),
                hasOpened = true
            ),
            // A timeout with an HTTP status keeps the reason of the status, also when only the message says so.
            ReasonCase("timeout with status 408", SseEventReason.HTTP_ERROR, timeout, makeResponse(408)),
            ReasonCase("message with status 408", SseEventReason.HTTP_ERROR, Exception("timeout"), makeResponse(408)),
            timeoutWithInterceptor
        )

        fun classify(case: ReasonCase) = SseFailureClassifier.classify(
            SseFailureClassifier.buildContext(case.throwable, case.response, null),
            SseFailurePolicyInput(
                hasInterceptor = case.hasInterceptor,
                nextAuthAttempt = case.nextAuthAttempt,
                maxAuthRetries = 3,
                maxRetryIntervalMs = 30_000L,
                hasOpened = case.hasOpened
            )
        )

        for (case in cases) {
            assertEquals(case.name, case.expected, classify(case).reason)
        }
        assertTrue(classify(timeoutWithInterceptor) is SseFailureDecision.AuthRetry)
    }

    @Test
    fun `classify stops on a redirect status that was not followed`() {
        assertEquals(
            SseFailureDecision.FailAndStop(
                "HTTP 304 is not a valid SSE response. Stopping.",
                304.0,
                SseEventReason.INVALID_RESPONSE
            ),
            SseFailureClassifier.classify(
                SseFailureClassifier.buildContext(null, makeResponse(304), null),
                SseFailurePolicyInput(false, 1, 3, 30_000L, false, 1_000L)
            )
        )
    }
}
