package com.margelo.nitro.nitrosse

import okhttp3.Call
import okhttp3.Callback
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.ResponseBody
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.ForwardingSource
import okio.buffer
import java.io.IOException
import java.util.concurrent.TimeUnit

/**
 * Maximum bytes to read from HTTP error responses to prevent Out-Of-Memory errors.
 */
const val MAX_ERROR_BODY_BYTES = 8192L

/**
 * Fallback deadline for reading an HTTP error body when the client has no connect timeout.
 */
private const val DEFAULT_ERROR_BODY_TIMEOUT_MS = 15_000L

/**
 * Exception indicating the HTTP response did not have 'text/event-stream' Content-Type per WHATWG SSE specification.
 */
class InvalidContentTypeException(message: String) : IOException(message)

/**
 * Interface representing an active SSE stream connection that can be cancelled.
 */
interface SseEventSource {
    fun cancel()
}

/**
 * Interface for delegating OkHttp SSE event callbacks to the connection manager.
 */
interface SseConnectionDelegate {
    fun connectionDidOpen(response: Response, requestId: String)
    /** [updatesLastEventId] is true if the message itself has an `id:` field, rather than an earlier one. */
    fun connectionDidReceiveMessage(
        id: String?,
        type: String?,
        data: String,
        requestId: String,
        updatesLastEventId: Boolean = false
    )
    fun connectionDidReceiveComment(comment: String, requestId: String) {}
    fun connectionDidReceiveRetry(retryMs: Long, requestId: String) {}
    /** The stream changed the last event ID without a message. */
    fun connectionDidUpdateLastEventId(id: String?, requestId: String) {}
    fun connectionDidReceiveDataChunk(decompressedBytes: Long, requestId: String) {}
    fun connectionDidParseLines(count: Int, requestId: String) {}
    fun connectionDidEncounterParseError(requestId: String) {}
    fun connectionDidFail(t: Throwable?, response: Response?, errorBody: String?, requestId: String) {}
    fun connectionDidClose(requestId: String)
}

private fun dispatchInvalidContentType(
    response: Response,
    body: ResponseBody?,
    isCancelled: () -> Boolean,
    delegate: SseConnectionDelegate,
    requestId: String
) {
    response.use { res ->
        val receivedType = body?.contentType()?.toString() ?: "none"
        val error = InvalidContentTypeException(
            "Invalid Content-Type: expected text/event-stream but received '$receivedType'"
        )
        if (!isCancelled()) {
            delegate.connectionDidFail(error, res, null, requestId)
        }
    }
}

private fun dispatchNonOkResponse(
    response: Response,
    errorBody: String?,
    isCancelled: () -> Boolean,
    delegate: SseConnectionDelegate,
    requestId: String
) {
    if (!isCancelled()) {
        delegate.connectionDidFail(null, response, errorBody, requestId)
    }
}

/**
 * Thread-safe EventSource implementation backed by OkHttp [Call] and sequential [SseEventReader].
 */
internal class RealSseEventSource(
    private val client: OkHttpClient,
    private val request: Request,
    private val delegate: SseConnectionDelegate,
    private val requestId: String,
    private val initialLastEventId: String? = null,
    private val deliveryGate: SseDeliveryGate = SseDeliveryGate()
) : SseEventSource, Callback {
    private var call: Call? = null
    @Volatile
    private var isCancelled = false

    fun connect() {
        val newCall = client.newCall(request)
        synchronized(this) {
            if (isCancelled) {
                newCall.cancel()
                return
            }
            call = newCall
        }
        newCall.enqueue(this)
    }

    override fun cancel() {
        synchronized(this) {
            isCancelled = true
            call?.cancel()
        }
        deliveryGate.wakeReader()
    }

    override fun onFailure(call: Call, e: IOException) {
        if (!isCancelled) {
            delegate.connectionDidFail(e, null, null, requestId)
        }
    }

    private fun shouldReadErrorBody(response: Response): Boolean =
        response.code >= SseHttpStatus.BAD_REQUEST

    private fun readBoundedErrorBody(response: Response): String? {
        val source = if (shouldReadErrorBody(response)) response.body?.source() else null
        return source?.let {
            val timeoutMs = client.connectTimeoutMillis.toLong().takeIf { it > 0L } ?: DEFAULT_ERROR_BODY_TIMEOUT_MS
            it.timeout().deadline(timeoutMs, TimeUnit.MILLISECONDS)
            try {
                try {
                    it.request(MAX_ERROR_BODY_BYTES)
                } catch (_: IOException) {
                    // Preserve any partial error body bytes already buffered before disconnect/timeout
                }
                val size = minOf(it.buffer.size, MAX_ERROR_BODY_BYTES)
                if (size > 0L) it.buffer.readUtf8(size).removePrefix("\uFEFF").ifEmpty { null } else null
            } finally {
                it.timeout().clearDeadline()
            }
        }
    }

    private fun createReaderCallback(): SseEventReader.Callback = object : SseEventReader.Callback {
        override fun onEvent(id: String?, type: String?, data: String, updatesLastEventId: Boolean) {
            if (!isCancelled) {
                delegate.connectionDidReceiveMessage(id, type, data, requestId, updatesLastEventId)
            }
        }

        override fun onComment(comment: String) {
            if (!isCancelled) {
                delegate.connectionDidReceiveComment(comment, requestId)
            }
        }

        override fun onRetryChange(retryMs: Long) {
            if (!isCancelled) {
                delegate.connectionDidReceiveRetry(retryMs, requestId)
            }
        }

        override fun onIdUpdate(id: String?) {
            if (!isCancelled) {
                delegate.connectionDidUpdateLastEventId(id, requestId)
            }
        }

        override fun onLinesParsed(count: Int) {
            if (!isCancelled) {
                delegate.connectionDidParseLines(count, requestId)
            }
        }
    }

    @Suppress("TooGenericExceptionCaught")
    private fun streamResponseEvents(response: Response, body: ResponseBody) {
        try {
            val decompressedSource = object : ForwardingSource(body.source()) {
                override fun read(sink: okio.Buffer, byteCount: Long): Long {
                    val read = super.read(sink, byteCount)
                    if (read > 0 && !isCancelled) {
                        this@RealSseEventSource.delegate.connectionDidReceiveDataChunk(read, requestId)
                    }
                    return read
                }
            }
            val reader = SseEventReader(decompressedSource.buffer(), initialLastEventId)
            val callback = createReaderCallback()

            while (deliveryGate.awaitCapacity { isCancelled } && reader.processNextEvent(callback)) {
                // Read and dispatch events sequentially
            }

            if (!isCancelled) {
                delegate.connectionDidClose(requestId)
            }
        } catch (e: SseParserLimitException) {
            if (!isCancelled) {
                delegate.connectionDidEncounterParseError(requestId)
                delegate.connectionDidFail(e, null, null, requestId)
            }
        } catch (e: Exception) {
            if (!isCancelled) {
                delegate.connectionDidFail(e, null, null, requestId)
            }
        } finally {
            response.close()
        }
    }

    override fun onResponse(call: Call, response: Response) {
        val body = response.body
        when {
            isCancelled -> response.close()
            response.code != SseHttpStatus.OK -> response.use { res ->
                // WHATWG SSE Section 9.1: Only HTTP 200 OK responses with text/event-stream establish an SSE stream.
                dispatchNonOkResponse(res, readBoundedErrorBody(res), { isCancelled }, delegate, requestId)
            }
            body == null || !isEventStream(body) ->
                // WHATWG SSE: permanently fail and stop without reconnecting on non-event-stream Content-Type.
                dispatchInvalidContentType(response, body, { isCancelled }, delegate, requestId)
            else -> {
                val emptyResponse = response.newBuilder().body("".toResponseBody(null)).build()
                delegate.connectionDidOpen(emptyResponse, requestId)
                streamResponseEvents(response, body)
            }
        }
    }

    private fun isEventStream(body: ResponseBody): Boolean {
        val contentType = body.contentType() ?: return false
        return contentType.type == "text" && contentType.subtype == "event-stream"
    }
}

/**
 * Creates OkHttp [EventSource] instances and builds sanitized SSE [Request] objects.
 */
internal class SseConnectionHandler(
    private val delegate: SseConnectionDelegate,
    private val deliveryGate: SseDeliveryGate = SseDeliveryGate()
) {

    fun createEventSource(
        client: OkHttpClient,
        request: Request,
        requestId: String,
        initialLastEventId: String? = null
    ): SseEventSource {
        val eventSource = RealSseEventSource(client, request, delegate, requestId, initialLastEventId, deliveryGate)
        eventSource.connect()
        return eventSource
    }

    companion object {
        internal fun buildRequest(
            currentConfig: SseConfig,
            currentLastId: String?,
            newRequestId: String
        ): Request {
            // Set SSE headers explicitly for Network Inspector visibility and encoding control.
            val requestBuilder = Request.Builder()
                .url(currentConfig.url)
                .header("Accept", "text/event-stream")
                .header("Cache-Control", "no-cache")

            // Populate config headers first, filtering out Last-Event-ID and Accept-Encoding
            currentConfig.headers?.forEach { (k, v) ->
                if (!k.equals("Last-Event-ID", ignoreCase = true) &&
                    !k.equals("Accept-Encoding", ignoreCase = true)
                ) {
                    requestBuilder.utf8Header(k, v)
                }
            }

            if (!currentLastId.isNullOrEmpty()) {
                // Not checked: the parser cannot produce line breaks, and the JS client strips them from an ID the
                // app sets. Any other character comes from the server and must not end the stream.
                requestBuilder.uncheckedHeader("Last-Event-ID", currentLastId)
            }

            if (currentConfig.method == HttpMethod.POST) {
                val body = currentConfig.body.orEmpty()
                val hasContentType = currentConfig.headers.orEmpty().keys.any {
                    it.equals("Content-Type", ignoreCase = true)
                }
                if (body.isNotEmpty() && !hasContentType) {
                    requestBuilder.header("Content-Type", "application/json")
                }
                // Bytes without a media type: OkHttp would add a charset to the header (iOS and Web do not).
                requestBuilder.post(body.toByteArray().toRequestBody())
            }

            requestBuilder.tag(String::class.java, newRequestId)
            return requestBuilder.build()
        }

        private val NON_ASCII = Regex("[^\\u0000-\\u007F]")

        /** Sets a header whose value may have characters outside ASCII, which `header()` refuses. */
        private fun Request.Builder.utf8Header(name: String, value: String) {
            // Checks the name, and the value for control characters
            header(name, value.replace(NON_ASCII, "?"))
            if (NON_ASCII.containsMatchIn(value)) uncheckedHeader(name, value)
        }

        /** OkHttp writes header values as UTF-8. */
        private fun Request.Builder.uncheckedHeader(name: String, value: String) {
            headers(build().headers.newBuilder().removeAll(name).addUnsafeNonAscii(name, value).build())
        }
    }
}


