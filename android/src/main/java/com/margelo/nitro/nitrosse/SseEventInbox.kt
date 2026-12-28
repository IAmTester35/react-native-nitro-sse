package com.margelo.nitro.nitrosse

/**
 * Hands stream events from OkHttp's reader thread to [SseDispatcher], in order, with one posted task per
 * batch instead of one per event.
 *
 * Android's `MessageQueue` is a linked list that is walked on insertion and removal, so posting every event
 * makes each one more expensive as the backlog grows. Here, events that arrive before the posted task runs
 * join its batch.
 *
 * A batch belongs to one connection and accepts no events once its delivery has started. A new connection
 * therefore always gets a task of its own, which cannot run ahead of that connection's `open`.
 */
internal class SseEventInbox(private val deliver: (requestId: String, event: SseEvent) -> Unit) {
    private class Batch(val requestId: String) {
        val events = ArrayList<SseEvent>()
    }

    private val lock = Any()
    private var openBatch: Batch? = null

    fun add(requestId: String, event: SseEvent, dispatcher: SseDispatcher) {
        val newBatch = synchronized(lock) {
            val current = openBatch
            if (current != null && current.requestId == requestId) {
                current.events.add(event)
                return
            }
            Batch(requestId).also {
                it.events.add(event)
                openBatch = it
            }
        }
        dispatcher.post { deliverBatch(newBatch) }
    }

    /** Forgets the pending batch; call when the dispatcher queue that would deliver it is discarded. */
    fun clear() {
        synchronized(lock) { openBatch = null }
    }

    private fun deliverBatch(batch: Batch) {
        synchronized(lock) {
            if (openBatch === batch) openBatch = null
        }
        for (event in batch.events) {
            deliver(batch.requestId, event)
        }
    }
}
