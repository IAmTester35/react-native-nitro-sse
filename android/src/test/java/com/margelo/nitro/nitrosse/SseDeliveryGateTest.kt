package com.margelo.nitro.nitrosse

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

class SseDeliveryGateTest {
    private val gate = SseDeliveryGate()
    private val cancelled = AtomicBoolean(false)

    private fun message(length: Int) =
        SseEvent(SseEventType.MESSAGE, "x".repeat(length), null, null, null, null, null, null, null, null, null)

    /** An event that weighs exactly [mebibytes] MiB, including the fixed per-event overhead. */
    private fun weighing(mebibytes: Int) =
        message(mebibytes * 1024 * 1024 - SseDeliveryGate.EVENT_OVERHEAD.toInt())

    /** Starts a reader that waits for capacity; the latch opens once it may go on. */
    private fun startReader(): CountDownLatch {
        val passed = CountDownLatch(1)
        Thread {
            gate.awaitCapacity { cancelled.get() }
            passed.countDown()
        }.apply { isDaemon = true }.start()
        return passed
    }

    private fun CountDownLatch.hasPassed() = await(5, TimeUnit.SECONDS)
    private fun CountDownLatch.isBlocked() = !await(200, TimeUnit.MILLISECONDS)

    @Test
    fun readerWaitsAtTheHighMarkUntilTheBacklogFallsToTheLowMark() {
        val events = List(4) { weighing(4) }
        assertEquals(
            "Only the event that reaches the limit reports the pause",
            listOf(false, false, false, true),
            events.map { gate.received(it) }
        )
        events.forEach { gate.batchSent(arrayOf(it)) }
        val reader = startReader()

        assertTrue("16 MiB waiting", reader.isBlocked())
        gate.batchDelivered()
        assertTrue("12 MiB waiting: still above the low mark", reader.isBlocked())
        gate.batchDelivered()
        assertTrue("8 MiB waiting", reader.hasPassed())
    }

    @Test
    fun smallEventsCountTheirOverhead() {
        val event = message(1)
        val limit = (SseDeliveryGate.HIGH_WATER_MARK / SseDeliveryGate.EVENT_OVERHEAD).toInt()
        val firstPause = (1..limit).firstOrNull { gate.received(event) }
        assertTrue("Tiny events must pause near $limit events, was $firstPause", firstPause in limit - 100..limit)
    }

    @Test
    fun lifecycleEventsInABatchDoNotReleaseCapacityTheyNeverTook() {
        val event = weighing(16)
        val state = SseEvent(SseEventType.STATE, null, null, null, null, null, null, SseState.OPEN, null, null, null)
        gate.received(event)
        gate.batchSent(arrayOf(state))
        gate.batchDelivered()
        assertTrue(startReader().isBlocked())
    }

    @Test
    fun droppedEventsReleaseTheirCapacity() {
        val event = weighing(16)
        gate.received(event)
        val reader = startReader()
        assertTrue(reader.isBlocked())
        gate.dropped(event)
        assertTrue(reader.hasPassed())
    }

    @Test
    fun cancellingWakesAWaitingReader() {
        gate.received(weighing(16))
        val reader = startReader()
        assertTrue(reader.isBlocked())
        cancelled.set(true)
        gate.wakeReader()
        assertTrue(reader.hasPassed())
    }

    @Test
    fun resetReopensTheGateAndIgnoresLateAcknowledgements() {
        val event = weighing(16)
        gate.received(event)
        gate.batchSent(arrayOf(event))
        val reader = startReader()
        assertTrue(reader.isBlocked())
        gate.reset()
        assertTrue(reader.hasPassed())

        gate.batchDelivered()
        assertFalse(gate.received(weighing(15)))
        assertTrue("A late acknowledgement must not create extra capacity", gate.received(weighing(1)))
    }
}
