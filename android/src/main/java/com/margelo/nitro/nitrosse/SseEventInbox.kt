package com.margelo.nitro.nitrosse

/**
 * One parsed block of the stream. The last event ID travels with its event, so that an event dropped before
 * delivery does not move `Last-Event-ID` past itself.
 *
 * @property event null for a block that only changes the last event ID.
 */
internal class SseStreamItem(
    val event: SseEvent?,
    val updatesLastEventId: Boolean = false,
    val lastEventId: String? = null
)

/**
 * Hands stream items from OkHttp's reader thread to [SseDispatcher], in order, with one posted task per
 * batch instead of one per event.
 *
 * Android's `MessageQueue` is a linked list that is walked on insertion and removal, so posting every event
 * makes each one more expensive as the backlog grows. Here, events that arrive before the posted task runs
 * join its batch.
 *
 * A batch belongs to one connection and accepts no events once its delivery has started. A new connection
 * therefore always gets a task of its own, which cannot run ahead of that connection's `open`.
 */
internal class SseEventInbox<T>(private val deliver: (requestId: String, item: T) -> Unit) {
    private class Batch<T>(val requestId: String) {
        val items = ArrayList<T>()
    }

    private val lock = Any()
    private var openBatch: Batch<T>? = null

    fun add(requestId: String, item: T, dispatcher: SseDispatcher) {
        val newBatch = synchronized(lock) {
            val current = openBatch
            if (current != null && current.requestId == requestId) {
                current.items.add(item)
                return
            }
            Batch<T>(requestId).also {
                it.items.add(item)
                openBatch = it
            }
        }
        dispatcher.post { deliverBatch(newBatch) }
    }

    /** Forgets the pending batch; call when the dispatcher queue that would deliver it is discarded. */
    fun clear() {
        synchronized(lock) { openBatch = null }
    }

    private fun deliverBatch(batch: Batch<T>) {
        synchronized(lock) {
            if (openBatch === batch) openBatch = null
        }
        for (item in batch.items) {
            deliver(batch.requestId, item)
        }
    }
}
