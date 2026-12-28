package com.margelo.nitro.nitrosse

import android.util.Log
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Thread-safe event buffer that accumulates incoming SSE events and flushes them in batches.
 *
 * Batching reduces cross-bridge serialization calls to the JavaScript engine during high-frequency
 * streaming, executing directly on the background [dispatcher] to prevent blocking the Android Main UI thread.
 */
class SseEventBuffer(
    onFlush: (Array<SseEvent>) -> Unit,
    private val dispatcher: SseDispatcher?
) {
    @Volatile
    private var onFlush: (Array<SseEvent>) -> Unit = onFlush

    var onFlushError: ((Exception) -> Unit)? = null

    private val eventBuffer = mutableListOf<SseEvent>()
    private val isFlushPending = AtomicBoolean(false)
    
    private var batchingIntervalMs: Double = 0.0
    private var maxBufferSize: Int = DEFAULT_MAX_BUFFER_SIZE

    private var peakBufferedEvents: Int = 0
    private var bufferFlushCount: Long = 0
    private var bufferOverflowCount: Long = 0

    private val flushRunnable = Runnable { flush() }

    fun configure(batchingIntervalMs: Double, maxBufferSize: Int) {
        val isValidInterval = !batchingIntervalMs.isNaN() &&
            !batchingIntervalMs.isInfinite() &&
            batchingIntervalMs >= 0
        this.batchingIntervalMs = if (isValidInterval) batchingIntervalMs else 0.0
        this.maxBufferSize = if (maxBufferSize > 0) {
            minOf(maxBufferSize, HARD_MAX_BUFFER_SIZE)
        } else {
            DEFAULT_MAX_BUFFER_SIZE
        }
    }

    fun setCallback(newCallback: (Array<SseEvent>) -> Unit) {
        this.onFlush = newCallback
    }

    companion object {
        private const val DEFAULT_MAX_BUFFER_SIZE = 1000
        private const val HARD_MAX_BUFFER_SIZE = 10000
    }

    fun clearCallback() {
        this.onFlush = {}
        this.onFlushError = null
    }

    fun getEventsBuffered(): Int = synchronized(eventBuffer) { eventBuffer.size }
    fun getPeakBufferedEvents(): Int = synchronized(eventBuffer) { peakBufferedEvents }
    fun getBufferFlushCount(): Long = synchronized(eventBuffer) { bufferFlushCount }
    fun getBufferOverflowCount(): Long = synchronized(eventBuffer) { bufferOverflowCount }

    fun push(event: SseEvent) {
        if (batchingIntervalMs <= 0.0) {
            if (dispatcher == null || dispatcher.isCurrentDispatcher()) {
                synchronized(eventBuffer) {
                    eventBuffer.add(event)
                    if (eventBuffer.size > peakBufferedEvents) {
                        peakBufferedEvents = eventBuffer.size
                    }
                }
                flush()
            } else {
                dispatcher.post {
                    synchronized(eventBuffer) {
                        eventBuffer.add(event)
                        if (eventBuffer.size > peakBufferedEvents) {
                            peakBufferedEvents = eventBuffer.size
                        }
                    }
                    flush()
                }
            }
            return
        }

        var shouldFlush = false
        synchronized(eventBuffer) {
            eventBuffer.add(event)
            if (eventBuffer.size > peakBufferedEvents) {
                peakBufferedEvents = eventBuffer.size
            }
            if (eventBuffer.size >= maxBufferSize) {
                bufferOverflowCount++
                shouldFlush = true
            }
        }

        if (shouldFlush) {
            if (dispatcher == null || dispatcher.isCurrentDispatcher()) {
                flush()
            } else {
                dispatcher.post { flush() }
            }
        } else if (!isFlushPending.getAndSet(true)) {
            dispatcher?.postDelayed(flushRunnable, batchingIntervalMs.toLong())
        }
    }

    @Suppress("TooGenericExceptionCaught")
    fun flush() {
        // removeCallbacks() scans the whole dispatcher queue, so skip it when no flush is scheduled: without
        // batching this runs once per event.
        if (isFlushPending.get()) {
            dispatcher?.removeCallbacks(flushRunnable)
        }
        val eventsToEmit: Array<SseEvent>
        synchronized(eventBuffer) {
            if (eventBuffer.isEmpty()) {
                isFlushPending.set(false)
                return
            }
            bufferFlushCount++
            eventsToEmit = eventBuffer.toTypedArray()
            eventBuffer.clear()
            isFlushPending.set(false)
        }

        try {
            onFlush(eventsToEmit)
        } catch (e: Exception) {
            Log.e("SseEventBuffer", "Error invoking onFlush: ${e.message}")
            onFlushError?.invoke(e)
        }
    }

    fun clear() {
        dispatcher?.removeCallbacks(flushRunnable)
        synchronized(eventBuffer) {
            eventBuffer.clear()
            isFlushPending.set(false)
        }
    }
}
