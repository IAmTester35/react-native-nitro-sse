package com.margelo.nitro.nitrosse

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

class SseEventInboxTest {
    private val delivered = mutableListOf<String>()
    private val dispatcher = TestSseDispatcher()

    private fun message(data: String) =
        SseEvent(SseEventType.MESSAGE, data, null, null, null, null, null, null, null, null, null)

    @Test
    fun eventsAddedDuringDeliveryGetANewTask() {
        lateinit var inbox: SseEventInbox<SseEvent>
        inbox = SseEventInbox<SseEvent> { _, event ->
            delivered.add(event.data!!)
            if (event.data == "a") {
                inbox.add("r1", message("c"), dispatcher)
                dispatcher.post { delivered.add("task posted after c") }
            }
        }
        inbox.add("r1", message("a"), dispatcher)
        inbox.add("r1", message("b"), dispatcher)

        dispatcher.executePending()

        assertEquals(listOf("a", "b", "c", "task posted after c"), delivered)
    }

    /** The first events of a new connection must not run in the old connection's task, ahead of `open`. */
    @Test
    fun aNewConnectionNeverJoinsThePreviousBatch() {
        val inbox = SseEventInbox<SseEvent> { requestId, event -> delivered.add("$requestId:${event.data}") }

        inbox.add("r1", message("old"), dispatcher)
        dispatcher.post { delivered.add("r2:open") }
        inbox.add("r2", message("new"), dispatcher)
        dispatcher.executePending()

        assertEquals(listOf("r1:old", "r2:open", "r2:new"), delivered)
    }

    @Test
    fun clearForgetsTheBatchSoLaterEventsAreStillPosted() {
        val inbox = SseEventInbox<SseEvent> { _, event -> delivered.add(event.data!!) }

        inbox.add("r1", message("discarded"), dispatcher)
        dispatcher.removeCallbacksAndMessages(null)
        inbox.clear()
        inbox.add("r1", message("kept"), dispatcher)
        dispatcher.executePending()

        assertEquals(listOf("kept"), delivered)
    }

    @Test
    fun concurrentProducerLosesNothingAndKeepsOrder() {
        val executor = Executors.newSingleThreadExecutor()
        val realDispatcher = object : SseDispatcher {
            override fun post(runnable: Runnable) = executor.execute(runnable)
            override fun postDelayed(runnable: Runnable, delayMillis: Long) = error("unused")
            override fun removeCallbacks(runnable: Runnable) = error("unused")
            override fun removeCallbacksAndMessages(token: Any?) = error("unused")
            override fun isCurrentDispatcher() = false
        }
        val total = 50_000
        val done = CountDownLatch(total)
        val inbox = SseEventInbox<SseEvent> { _, event ->
            delivered.add(event.data!!)
            done.countDown()
        }

        try {
            for (i in 0 until total) inbox.add("r1", message("$i"), realDispatcher)
            assertTrue(done.await(10, TimeUnit.SECONDS))
        } finally {
            executor.shutdownNow()
        }

        assertEquals(List(total) { "$it" }, delivered)
    }
}
