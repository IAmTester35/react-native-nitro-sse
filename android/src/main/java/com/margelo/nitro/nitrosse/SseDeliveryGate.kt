package com.margelo.nitro.nitrosse

import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/**
 * Bounds the memory held by stream events that JS has not processed yet.
 *
 * The network is read on OkHttp's thread, so a blocked JS thread does not slow it down: without a limit every
 * event received meanwhile stays in memory. This gate weighs each event from the moment it is parsed until JS
 * acknowledges its batch. At [HIGH_WATER_MARK] the reader waits, which lets TCP flow control hold the server
 * back, and it goes on once the backlog has fallen to [LOW_WATER_MARK]. No event is dropped.
 *
 * Thread-safe. The lock is never held while calling out, so it cannot deadlock with the [NitroSse] monitor.
 */
internal class SseDeliveryGate {
    private val lock = ReentrantLock()
    private val capacityChanged = lock.newCondition()

    /** Weight of each batch handed to JS and not acknowledged yet, oldest first. */
    private val sentBatches = ArrayDeque<Long>()
    private var pendingWeight = 0L

    /** Written under [lock]; volatile so that the reader's check before every event needs no lock. */
    @Volatile
    private var isPaused = false

    /** Call when a stream event is parsed. Returns true if this event made the reader pause. */
    fun received(event: SseEvent): Boolean = lock.withLock {
        pendingWeight += weightOf(event)
        val pausesNow = !isPaused && pendingWeight >= HIGH_WATER_MARK
        if (pausesNow) isPaused = true
        pausesNow
    }

    /** Call when a [received] event is discarded instead of being sent to JS. */
    fun dropped(event: SseEvent) = lock.withLock { release(weightOf(event)) }

    fun batchSent(events: Array<SseEvent>) {
        val weight = events.sumOf(::weightOf)
        lock.withLock { sentBatches.addLast(weight) }
    }

    /** Call when JS has finished with the oldest unacknowledged batch. */
    fun batchDelivered() = lock.withLock { release(sentBatches.removeFirstOrNull() ?: 0L) }

    /** Forgets every pending event; call when the queues that hold them are discarded. */
    fun reset() = lock.withLock {
        sentBatches.clear()
        release(pendingWeight)
    }

    /** Blocks the reader thread while the gate is paused. Returns false once [isCancelled]. */
    fun awaitCapacity(isCancelled: () -> Boolean): Boolean {
        if (isPaused) {
            lock.withLock {
                while (isPaused && !isCancelled()) capacityChanged.await()
            }
        }
        return !isCancelled()
    }

    /** Makes a waiting reader check again whether it was cancelled. */
    fun wakeReader() = lock.withLock { capacityChanged.signalAll() }

    private fun release(weight: Long) {
        pendingWeight -= weight
        if (isPaused && pendingWeight <= LOW_WATER_MARK) {
            isPaused = false
            capacityChanged.signalAll()
        }
    }

    companion object {
        const val HIGH_WATER_MARK = 16L * 1024 * 1024
        const val LOW_WATER_MARK = 8L * 1024 * 1024

        /** Approximate memory of an event besides its text: with small events it outweighs the payload. */
        const val EVENT_OVERHEAD = 512L

        /**
         * Approximate bytes an event occupies. Uses text length, which is O(1), instead of the UTF-8 size:
         * non-Latin text can take up to three times as much. Lifecycle events are rare and weigh nothing.
         */
        private fun weightOf(event: SseEvent): Long = when (event.type) {
            SseEventType.MESSAGE, SseEventType.HEARTBEAT ->
                EVENT_OVERHEAD + length(event.data) + length(event.message) + length(event.id) + length(event.event)
            else -> 0L
        }

        private fun length(text: String?): Int = text?.length ?: 0
    }
}
