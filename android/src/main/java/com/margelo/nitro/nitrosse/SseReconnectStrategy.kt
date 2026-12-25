package com.margelo.nitro.nitrosse

import okhttp3.Response
import kotlin.math.min
import kotlin.math.pow
import kotlin.random.Random

/**
 * Calculates retry backoff intervals using randomized jitter exponential backoff.
 * Maintains mathematical parity with iOS SseReconnectStrategy.
 */
class SseReconnectStrategy {
    private var retryIntervalMs: Double = DEFAULT_RETRY_INTERVAL_MS
    private var maxRetryIntervalMs: Double = DEFAULT_MAX_RETRY_INTERVAL_MS
    private var jitterFactor: Double = DEFAULT_JITTER_FACTOR
    private var maxReconnectAttempts: Int = -1
    private var minStableConnectionMs: Double = DEFAULT_MIN_STABLE_CONNECTION_MS

    private var backoffCounter = 0
    var currentReconnectAttempts = 0
        private set

    private class OpenSession(val openedAtMs: Long, var receivedData: Boolean = false)

    /** The session currently open; consumed by [settleSession]. */
    private var session: OpenSession? = null

    private fun Double.isValidNonNegative(): Boolean = !isNaN() && !isInfinite() && this >= 0.0

    fun configure(
        retryIntervalMs: Double,
        maxRetryIntervalMs: Double,
        jitterFactor: Double,
        maxReconnectAttempts: Int,
        minStableConnectionMs: Double
    ) {
        this.retryIntervalMs = if (retryIntervalMs.isValidNonNegative()) {
            retryIntervalMs
        } else {
            DEFAULT_RETRY_INTERVAL_MS
        }
        this.maxRetryIntervalMs = if (maxRetryIntervalMs.isValidNonNegative()) {
            maxRetryIntervalMs
        } else {
            DEFAULT_MAX_RETRY_INTERVAL_MS
        }
        this.jitterFactor = if (!jitterFactor.isNaN() && !jitterFactor.isInfinite()) {
            jitterFactor.coerceIn(0.0, 1.0)
        } else {
            DEFAULT_JITTER_FACTOR
        }
        this.maxReconnectAttempts = if (maxReconnectAttempts >= 0) {
            maxReconnectAttempts
        } else {
            -1
        }
        this.minStableConnectionMs = if (minStableConnectionMs.isValidNonNegative()) {
            minStableConnectionMs
        } else {
            DEFAULT_MIN_STABLE_CONNECTION_MS
        }
    }

    /**
     * Updates base retry interval when server sends a 'retry: <ms>' directive.
     */
    fun updateRetryInterval(retryMs: Double) {
        if (retryMs.isValidNonNegative()) {
            this.retryIntervalMs = retryMs
        }
    }

    fun nextDelay(isError: Boolean): Long {
        currentReconnectAttempts++
        val baseDelay = if (isError) {
            val base = if (retryIntervalMs <= 0.0) {
                0.0
            } else {
                val rawBase = retryIntervalMs * 2.0.pow(backoffCounter.toDouble())
                if (rawBase.isFinite()) min(rawBase, maxRetryIntervalMs) else maxRetryIntervalMs
            }
            backoffCounter++
            base
        } else {
            // Cap server `retry:` so a hostile or misconfigured server cannot freeze reconnects, or overflow
            // Handler.postDelayed into an instant reconnect loop (parity with Web).
            min(retryIntervalMs, maxRetryIntervalMs)
        }

        // Apply randomized jitter factor to decorrelate client reconnection requests
        val delayWithJitter = baseDelay * (1.0 - jitterFactor + Random.nextDouble() * 2 * jitterFactor)
        val safeDelay = if (delayWithJitter.isFinite()) delayWithJitter else maxRetryIntervalMs

        // Enforce a 1000ms minimum threshold to prevent aggressive rapid retry loops
        return safeDelay.toLong().coerceAtLeast(MIN_RETRY_DELAY_MS)
    }

    fun hasReachedMaxAttempts(): Boolean {
        if (maxReconnectAttempts == -1) return false
        return currentReconnectAttempts >= maxReconnectAttempts
    }

    fun recordAttempt(): Int {
        return ++currentReconnectAttempts
    }

    val hasOpenSession: Boolean
        get() = session != null

    fun markSessionOpened(nowMs: Long) {
        session = OpenSession(nowMs)
    }

    /**
     * Records a data event; comments, `retry:` and lone `id:` fields do not count. No-op without an open session.
     */
    fun markDataReceived() {
        session?.receivedData = true
    }

    /**
     * Ends the current session. Resets the backoff and attempt counters if it proved stable: it received
     * data or stayed open for [minStableConnectionMs]. Returns whether it was stable.
     */
    fun settleSession(nowMs: Long): Boolean {
        val stable = session?.let { it.receivedData || nowMs - it.openedAtMs >= minStableConnectionMs } ?: false
        session = null
        if (stable) reset()
        return stable
    }

    /**
     * Clears the backoff exponent, the attempt counter and any open session.
     */
    fun reset() {
        backoffCounter = 0
        currentReconnectAttempts = 0
        session = null
    }

    companion object {
        private const val DEFAULT_RETRY_INTERVAL_MS = 1000.0
        private const val DEFAULT_MAX_RETRY_INTERVAL_MS = 30000.0
        private const val DEFAULT_JITTER_FACTOR = 0.5
        private const val DEFAULT_MIN_STABLE_CONNECTION_MS = 10000.0
        private const val MIN_RETRY_DELAY_MS = 1000L
        private const val MILLIS_PER_SECOND = 1000L

        /**
         * Parses `Retry-After` per RFC 7231 §7.1.3 (1*DIGIT delay-seconds or HTTP-date), matching iOS and Web.
         * Huge delay-seconds saturate to [Long.MAX_VALUE] instead of overflowing to a negative value, so the caller's
         * maxRetryIntervalMs clamp still applies.
         */
        fun extractRetryAfterMillis(response: Response?): Long? {
            val header = response?.header("Retry-After")?.trim() ?: return null
            return if (header.isNotEmpty() && header.all { it in '0'..'9' }) {
                val seconds = header.toLongOrNull() ?: Long.MAX_VALUE
                if (seconds > Long.MAX_VALUE / MILLIS_PER_SECOND) Long.MAX_VALUE else seconds * MILLIS_PER_SECOND
            } else {
                response.headers.getDate("Retry-After")?.let {
                    val diff = it.time - System.currentTimeMillis()
                    if (diff > 0) diff else null
                }
            }
        }
    }
}
