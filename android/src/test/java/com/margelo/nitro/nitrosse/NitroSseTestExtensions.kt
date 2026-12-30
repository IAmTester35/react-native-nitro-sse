package com.margelo.nitro.nitrosse

import java.util.concurrent.atomic.AtomicBoolean

/** [NitroSse.setup] without an `onBeforeRequest`. */
internal fun NitroSse.setup(config: SseConfig, onEvent: (events: Array<SseEvent>) -> Unit) =
    setup(config, onEvent, null)

/** Whether the client still wants a connection. The state cannot tell once the JS runtime is gone. */
internal fun NitroSse.isActive(): Boolean {
    val isRunning = NitroSse::class.java.getDeclaredField("isRunning").apply { isAccessible = true }
    return (isRunning.get(this) as AtomicBoolean).get()
}
