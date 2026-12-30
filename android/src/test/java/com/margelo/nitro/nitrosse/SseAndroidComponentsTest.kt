package com.margelo.nitro.nitrosse

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Build
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.LifecycleRegistry
import androidx.test.core.app.ApplicationProvider
import okhttp3.MediaType.Companion.toMediaType
import okio.buffer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.mockito.Mockito.mock
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowConnectivityManager
import org.robolectric.shadows.ShadowNetworkCapabilities

/**
 * Unit tests for [SseLifecycleManager] and [SseNetworkMonitor].
 *
 * Verifies Android process lifecycle background/foreground event handling and ConnectivityManager network
 * callback registrations using Robolectric shadows.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [Build.VERSION_CODES.O])
class SseAndroidComponentsTest {

    private lateinit var context: Context
    private lateinit var connectivityManager: ConnectivityManager
    private lateinit var shadowConnectivityManager: ShadowConnectivityManager

    @Before
    fun setup() {
        context = ApplicationProvider.getApplicationContext()
        connectivityManager = context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        shadowConnectivityManager = shadowOf(connectivityManager)
    }

    // MARK: - SseLifecycleManager Tests

    @Test
    fun testLifecycleManagerCallbacks() {
        var onBackgroundCalled = false
        var onForegroundCalled = false

        val mockOwner = object : LifecycleOwner {
            private val registry = LifecycleRegistry(this)
            override val lifecycle: Lifecycle get() = registry
        }
        val dispatcher = TestSseDispatcher()
        val manager = SseLifecycleManager(
            lifecycleProvider = { mockOwner.lifecycle },
            mainDispatcher = dispatcher,
            sseDispatcher = dispatcher,
            onBackground = { onBackgroundCalled = true },
            onForeground = { onForegroundCalled = true }
        )


        // Verify default lifecycle observer initialization state
        assertFalse(manager.isAppInBackground)

        // Trigger onStop event to verify transition to background state and callback execution
        manager.onStop(mockOwner)
        dispatcher.executePending()
        assertTrue(manager.isAppInBackground)
        assertTrue(onBackgroundCalled)

        // Trigger onStart event to verify transition back to foreground state and callback execution
        manager.onStart(mockOwner)
        dispatcher.executePending()
        assertFalse(manager.isAppInBackground)
        assertTrue(onForegroundCalled)
    }

    @Test
    fun testLifecycleManagerObserving() {
        val mockOwner = object : LifecycleOwner {
            val registry = LifecycleRegistry(this)
            override val lifecycle: Lifecycle get() = registry
        }
        val dispatcher = TestSseDispatcher()
        val manager = SseLifecycleManager(
            lifecycleProvider = { mockOwner.lifecycle },
            mainDispatcher = dispatcher,
            sseDispatcher = dispatcher,
            onBackground = {}, 
            onForeground = {}
        )
        
        manager.startObserving()
        dispatcher.executePending()
        assertEquals(1, mockOwner.registry.observerCount)

        manager.stopObserving()
        dispatcher.executePending()
        assertEquals(0, mockOwner.registry.observerCount)
    }

    @Test
    fun testNetworkMonitorCallbacks() {
        var isAvailable = false
        var interfaceChanged = false
        var capabilities: NetworkCapabilities? = null

        val dispatcher = TestSseDispatcher()
        val monitor = SseNetworkMonitor(context, dispatcher) { available, changed, caps ->
            isAvailable = available
            interfaceChanged = changed
            capabilities = caps
        }

        monitor.start()

        // Inspect Robolectric ConnectivityManager shadow to retrieve registered system callbacks
        val callbacks = shadowConnectivityManager.networkCallbacks
        assertTrue("Callback should be registered", callbacks.isNotEmpty())

        val networkCallback = callbacks.first()

        // Simulate initial network availability: initial snapshot must NOT flag interface change
        val mockNetwork = mock(Network::class.java)
        val wifiCaps = ShadowNetworkCapabilities.newInstance()
        shadowOf(wifiCaps).addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
        
        networkCallback.onAvailable(mockNetwork)
        networkCallback.onCapabilitiesChanged(mockNetwork, wifiCaps)
        
        dispatcher.executePending()
        
        assertTrue(isAvailable)
        assertFalse("Initial network detection must not be flagged as interface changed", interfaceChanged)
        assertNotNull(capabilities)

        // Simulate interface change from Wi-Fi to Cellular
        val cellularCaps = ShadowNetworkCapabilities.newInstance()
        shadowOf(cellularCaps).addTransportType(NetworkCapabilities.TRANSPORT_CELLULAR)
        networkCallback.onCapabilitiesChanged(mockNetwork, cellularCaps)

        dispatcher.executePending()

        assertTrue(isAvailable)
        assertTrue("Transport switch from WiFi to Cellular must be flagged as interface changed", interfaceChanged)

        // Simulate network disconnect transition
        networkCallback.onLost(mockNetwork)
        
        dispatcher.executePending()
        
        assertFalse(isAvailable)
        assertFalse(interfaceChanged)
        assertNull(capabilities)

        monitor.stop()
        
        // Confirm network callback unregistration clean-up
        assertTrue("Callback should be unregistered", shadowConnectivityManager.networkCallbacks.isEmpty())
    }

    /** Android calls no callback when there is no network to begin with. */
    @Test
    fun testNetworkMonitorReportsAMissingNetworkOnStart() {
        for (isOnline in listOf(false, true)) {
            shadowConnectivityManager.setDefaultNetworkActive(isOnline)
            val reports = mutableListOf<Boolean>()
            val dispatcher = TestSseDispatcher()
            val monitor = SseNetworkMonitor(context, dispatcher) { available, _, _ -> reports.add(available) }

            dispatcher.post { monitor.start() }
            dispatcher.executePending()

            assertEquals(if (isOnline) emptyList() else listOf(false), reports)
            monitor.stop()
        }
    }

    @Test
    fun testStreamResponseEventsReportsNonIoRuntimeExceptionToDelegate() {
        var failedThrowable: Throwable? = null
        var closed = false
        val delegate = object : SseConnectionDelegate {
            override fun connectionDidOpen(response: okhttp3.Response, requestId: String) {}
            override fun connectionDidReceiveMessage(id: String?, type: String?, data: String, requestId: String, updatesLastEventId: Boolean) {}
            override fun connectionDidFail(t: Throwable?, response: okhttp3.Response?, errorBody: String?, requestId: String) {
                failedThrowable = t
            }
            override fun connectionDidClose(requestId: String) {
                closed = true
            }
        }
        val request = okhttp3.Request.Builder().url("http://localhost:33333/events").build()
        val source = RealSseEventSource(okhttp3.OkHttpClient(), request, delegate, "req-runtime-err")
        val failingBody = object : okhttp3.ResponseBody() {
            override fun contentType() = "text/event-stream".toMediaType()
            override fun contentLength() = -1L
            override fun source(): okio.BufferedSource = object : okio.ForwardingSource(okio.Buffer()) {
                override fun read(sink: okio.Buffer, byteCount: Long): Long {
                    throw IllegalStateException("Unexpected framing error")
                }
            }.buffer()
        }
        val response = okhttp3.Response.Builder()
            .request(request)
            .protocol(okhttp3.Protocol.HTTP_1_1)
            .code(200)
            .message("OK")
            .body(failingBody)
            .build()

        source.onResponse(org.mockito.Mockito.mock(okhttp3.Call::class.java), response)

        assertTrue(failedThrowable is IllegalStateException)
        assertFalse(closed)
    }

    @Test
    fun testSseMetricsPreservesPlainRawBytesAcrossGzipReconnect() {
        val metrics = SseMetrics()

        // The tracker is global and has no reset: each test uses its own request ids.
        // Connection 1: plain text (100 bytes)
        SseNetworkMetricsTracker.clear("plain-req-1")
        metrics.recordDataChunk(100L, "plain-req-1", 1000.0)
        assertEquals(100.0, metrics.toSseStats(0.0, 0.0, 0.0, 0.0).rawBytesReceived, 0.01)

        // Retire plain connection and reconnect with gzip (50 raw wire bytes, 120 decompressed)
        metrics.accumulateGzipRawBytesOffset("plain-req-1")
        SseNetworkMetricsTracker.recordRawBytes("gzip-req-2", 50L, isGzip = true)
        metrics.recordDataChunk(120L, "gzip-req-2", 2000.0)

        assertEquals(150.0, metrics.toSseStats(0.0, 0.0, 0.0, 0.0).rawBytesReceived, 0.01)
        SseNetworkMetricsTracker.clear("gzip-req-2")
    }

    @Test
    fun testNetworkMetricsTrackerDoesNotEvictActiveRequestWhenClearedEntriesExceedLimit() {
        val activeId = "active-gzip-stream"
        SseNetworkMetricsTracker.recordRawBytes(activeId, 128L, isGzip = true)

        for (i in 0..250) {
            SseNetworkMetricsTracker.clear("cleared-req-$i")
        }

        assertTrue(SseNetworkMetricsTracker.isGzip(activeId))
        assertEquals(128L, SseNetworkMetricsTracker.getRawBytes(activeId))
        SseNetworkMetricsTracker.clear(activeId)
    }
}
