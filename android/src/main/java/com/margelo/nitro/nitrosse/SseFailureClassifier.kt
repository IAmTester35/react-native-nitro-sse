package com.margelo.nitro.nitrosse

import okhttp3.Response
import java.io.InterruptedIOException
import java.net.SocketTimeoutException
import kotlin.random.Random

internal object SseHttpStatus {
    const val OK = 200
    const val NO_CONTENT = 204
    const val NO_CONTENT_DOUBLE = 204.0
    const val SUCCESS_MAX = 299
    const val REDIRECT_MAX = 399
    const val BAD_REQUEST = 400
    const val UNAUTHORIZED = 401
    const val FORBIDDEN = 403
    const val REQUEST_TIMEOUT = 408
    const val TOO_MANY_REQUESTS = 429
    const val CLIENT_ERROR_MAX = 499
    const val INTERNAL_ERROR = 500
    const val SERVICE_UNAVAILABLE = 503
    const val UNKNOWN = -1
    const val UNKNOWN_DOUBLE = -1.0
}

internal data class SseFailureContext(
    val throwable: Throwable?,
    val response: Response?,
    val errorBody: String?,
    val statusCode: Int,
    val isTimeout: Boolean,
    val isParserLimit: Boolean,
    val isInvalidContentType: Boolean
)

internal data class SseFailurePolicyInput(
    val hasInterceptor: Boolean,
    val nextAuthAttempt: Int,
    val maxAuthRetries: Int,
    val maxRetryIntervalMs: Long,
    /** Whether the failed attempt had opened its stream; tells a read timeout from a connect timeout. */
    val hasOpened: Boolean,
    val retryAfterJitterMs: Long = defaultRetryAfterJitterMs()
)

private const val RETRY_AFTER_JITTER_BASE_MS = 500
private const val RETRY_AFTER_JITTER_BOUND_MS = 1001
private const val MILLIS_PER_SECOND = 1000L

private fun defaultRetryAfterJitterMs(): Long =
    (RETRY_AFTER_JITTER_BASE_MS + Random.nextInt(RETRY_AFTER_JITTER_BOUND_MS)).toLong()

private fun isTimeoutThrowable(t: Throwable?): Boolean =
    t is SocketTimeoutException ||
        t is InterruptedIOException ||
        t?.message?.contains("timeout", ignoreCase = true) == true

private const val MAX_ERROR_MESSAGE_BODY_CHARS = 256

private fun formatErrorBodyPreview(errorBody: String?): String? {
    val trimmed = errorBody?.trim()?.ifEmpty { null } ?: return null
    return if (trimmed.length > MAX_ERROR_MESSAGE_BODY_CHARS) {
        "${trimmed.take(MAX_ERROR_MESSAGE_BODY_CHARS)}…"
    } else {
        trimmed
    }
}

private fun formatTransientErrorMessage(
    t: Throwable?,
    statusCode: Int,
    reportedStatusCode: Double?,
    errorBody: String?
): String {
    val bodyPreview = if (statusCode >= SseHttpStatus.INTERNAL_ERROR) {
        formatErrorBodyPreview(errorBody)
    } else {
        null
    }
    return when {
        bodyPreview != null -> "Server Error ($statusCode): $bodyPreview"
        else -> t?.message ?: if (reportedStatusCode != null) {
            "Link lost (${reportedStatusCode.toInt()})"
        } else {
            "Link lost"
        }
    }
}

internal sealed class SseFailureDecision {
    /** Reason carried by the `error` event and the `state` event that follows it. */
    abstract val reason: SseEventReason
    abstract val message: String
    abstract val statusCode: Double?

    data class FailAndStop(
        override val message: String,
        override val statusCode: Double?,
        override val reason: SseEventReason
    ) : SseFailureDecision()
    data class AuthLimitReached(
        override val message: String,
        override val statusCode: Double
    ) : SseFailureDecision() {
        override val reason get() = SseEventReason.AUTH_LIMIT
    }
    data class AuthRetry(
        override val message: String,
        override val statusCode: Double
    ) : SseFailureDecision() {
        override val reason get() = SseEventReason.AUTH_ERROR
    }
    data class RetryAfter(
        override val message: String,
        override val statusCode: Double,
        val delayMs: Long
    ) : SseFailureDecision() {
        override val reason get() = SseEventReason.HTTP_ERROR
    }
    data class TransientRetry(
        override val message: String,
        override val statusCode: Double?,
        override val reason: SseEventReason
    ) : SseFailureDecision()
}

/**
 * Pure classifier mapping OkHttp/parser failures into disconnect metrics and reconnection decisions.
 */
internal object SseFailureClassifier {
    fun isEventStreamContentType(contentTypeHeader: String?): Boolean {
        val rawMime = contentTypeHeader?.substringBefore(';')?.trim()?.lowercase()
        return rawMime == "text/event-stream"
    }

    fun isInvalidEventStreamResponse(t: Throwable?, response: Response?): Boolean {
        val hasInvalidBodyType = response != null &&
            response.code in SseHttpStatus.OK..SseHttpStatus.SUCCESS_MAX &&
            !isEventStreamContentType(response.header("Content-Type"))
        return t is InvalidContentTypeException || hasInvalidBodyType
    }

    fun buildContext(t: Throwable?, response: Response?, errorBody: String?): SseFailureContext =
        SseFailureContext(
            throwable = t,
            response = response,
            errorBody = errorBody,
            statusCode = response?.code ?: SseHttpStatus.UNKNOWN,
            isTimeout = isTimeoutThrowable(t),
            isParserLimit = t is SseParserLimitException,
            isInvalidContentType = isInvalidEventStreamResponse(t, response)
        )

    fun disconnectReason(context: SseFailureContext): SseDisconnectReason = when {
        // Every response that is not a 200 is the server's doing; a 200 is a stream that failed later.
        (context.statusCode != SseHttpStatus.UNKNOWN && context.statusCode != SseHttpStatus.OK) ||
            context.isInvalidContentType -> SseDisconnectReason.SERVER_ERROR
        context.isParserLimit -> SseDisconnectReason.PARSER_ERROR
        context.isTimeout -> SseDisconnectReason.TIMEOUT
        else -> SseDisconnectReason.NETWORK_ERROR
    }

    fun errorCodeString(context: SseFailureContext): String =
        context.throwable?.javaClass?.simpleName ?: context.statusCode.toString()

    fun classify(context: SseFailureContext, policy: SseFailurePolicyInput): SseFailureDecision =
        classifyTerminal(context)
            ?: classifyAuth(context.statusCode, policy)
            ?: classifyRetryAfterOrRateLimit(context, policy)
            ?: buildTransientRetry(context, policy)

    private fun classifyTerminal(context: SseFailureContext): SseFailureDecision? {
        val statusCode = context.statusCode
        val statusDouble = if (statusCode != SseHttpStatus.UNKNOWN) statusCode.toDouble() else null
        val isFatalClientError = statusCode in SseHttpStatus.BAD_REQUEST..SseHttpStatus.CLIENT_ERROR_MAX &&
            statusCode != SseHttpStatus.UNAUTHORIZED &&
            statusCode != SseHttpStatus.FORBIDDEN &&
            statusCode != SseHttpStatus.REQUEST_TIMEOUT &&
            statusCode != SseHttpStatus.TOO_MANY_REQUESTS

        return when {
            statusCode == SseHttpStatus.NO_CONTENT ->
                SseFailureDecision.FailAndStop(
                    "No Content (204). Stopping.",
                    SseHttpStatus.NO_CONTENT_DOUBLE,
                    SseEventReason.INVALID_RESPONSE
                )
            context.isInvalidContentType ->
                SseFailureDecision.FailAndStop(
                    "Invalid Content-Type: expected text/event-stream. Stopping.",
                    statusDouble,
                    SseEventReason.INVALID_RESPONSE
                )
            // Other 2xx, and a 3xx that OkHttp did not follow (e.g. 304 or no Location), never open a stream.
            statusCode in SseHttpStatus.OK..SseHttpStatus.REDIRECT_MAX && statusCode != SseHttpStatus.OK ->
                SseFailureDecision.FailAndStop(
                    "HTTP $statusCode is not a valid SSE response. Stopping.",
                    statusDouble,
                    SseEventReason.INVALID_RESPONSE
                )
            context.throwable is SseParserLimitException ->
                // Parser resource violations (line length, event data size) are fatal and must not reconnect
                SseFailureDecision.FailAndStop(context.throwable.message, statusDouble, SseEventReason.PARSER_ERROR)
            isFatalClientError -> {
                val bodyPreview = formatErrorBodyPreview(context.errorBody)
                val finalMessage = if (bodyPreview != null) {
                    "Fatal Error ($statusCode): $bodyPreview"
                } else {
                    "Fatal Error ($statusCode). Stopping."
                }
                SseFailureDecision.FailAndStop(finalMessage, statusCode.toDouble(), SseEventReason.HTTP_ERROR)
            }
            else -> null
        }
    }

    private fun classifyAuth(statusCode: Int, policy: SseFailurePolicyInput): SseFailureDecision? = when {
        // NOTE: 403 is retried through onBeforeRequest on purpose. RFC 9110 §15.5.4: a client SHOULD NOT
        // repeat the request with the same credentials but MAY repeat it with new or different ones, and
        // gateways commonly answer 403 for expired tokens. Without an interceptor a 403 fails immediately.
        statusCode != SseHttpStatus.UNAUTHORIZED && statusCode != SseHttpStatus.FORBIDDEN -> null
        !policy.hasInterceptor -> SseFailureDecision.FailAndStop(
            "Auth Error ($statusCode) - No interceptor provided. Stopping.",
            statusCode.toDouble(),
            SseEventReason.AUTH_ERROR
        )
        policy.nextAuthAttempt > policy.maxAuthRetries -> SseFailureDecision.AuthLimitReached(
            "Auth Error ($statusCode) - Retry limit reached (${policy.maxAuthRetries}). Stopping.",
            statusCode.toDouble()
        )
        else -> SseFailureDecision.AuthRetry(
            "Auth Error ($statusCode) - Retry ${policy.nextAuthAttempt}/${policy.maxAuthRetries}. Refreshing token...",
            statusCode.toDouble()
        )
    }

    private fun classifyRetryAfterOrRateLimit(
        context: SseFailureContext,
        policy: SseFailurePolicyInput
    ): SseFailureDecision? {
        val statusCode = context.statusCode
        val retryAfterMillis = SseReconnectStrategy.extractRetryAfterMillis(context.response)
        val isRetryAfterStatus = statusCode == SseHttpStatus.TOO_MANY_REQUESTS ||
            statusCode == SseHttpStatus.SERVICE_UNAVAILABLE

        return when {
            isRetryAfterStatus && retryAfterMillis != null -> {
                val boundedRetryAfter = retryAfterMillis.coerceIn(0L, policy.maxRetryIntervalMs)
                val totalDelay = (boundedRetryAfter + policy.retryAfterJitterMs).coerceAtLeast(MILLIS_PER_SECOND)
                SseFailureDecision.RetryAfter(
                    message = "Retry-After received: ${totalDelay / MILLIS_PER_SECOND}s",
                    statusCode = statusCode.toDouble(),
                    delayMs = totalDelay
                )
            }
            statusCode == SseHttpStatus.TOO_MANY_REQUESTS ->
                SseFailureDecision.TransientRetry(
                    message = "Rate Limited (429). Retrying with backoff...",
                    statusCode = statusCode.toDouble(),
                    reason = SseEventReason.HTTP_ERROR
                )
            else -> null
        }
    }

    private fun buildTransientRetry(
        context: SseFailureContext,
        policy: SseFailurePolicyInput
    ): SseFailureDecision.TransientRetry {
        val statusCode = context.statusCode
        val isReportedCode = statusCode >= SseHttpStatus.BAD_REQUEST
        val reportedStatusCode = if (isReportedCode) statusCode.toDouble() else null
        val defaultErrorMsg = formatTransientErrorMessage(
            t = context.throwable,
            statusCode = statusCode,
            reportedStatusCode = reportedStatusCode,
            errorBody = context.errorBody
        )
        return SseFailureDecision.TransientRetry(
            message = defaultErrorMsg,
            statusCode = reportedStatusCode,
            reason = when {
                // An HTTP status wins over a timeout: the server did answer, only its error body stalled.
                isReportedCode -> SseEventReason.HTTP_ERROR
                context.isTimeout && policy.hasOpened -> SseEventReason.READ_TIMEOUT
                context.isTimeout -> SseEventReason.CONNECT_TIMEOUT
                else -> SseEventReason.NETWORK_ERROR
            }
        )
    }
}
