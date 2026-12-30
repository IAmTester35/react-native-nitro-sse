package com.margelo.nitro.nitrosse

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.util.Log

typealias NetworkChangeHandler = (
    isAvailable: Boolean,
    interfaceChanged: Boolean,
    capabilities: NetworkCapabilities?
) -> Unit

/**
 * Monitors system connectivity changes using Android's [ConnectivityManager].
 *
 * Emits network availability and capability updates to enable automatic stream reconnection
 * upon network restoration or interface handovers (e.g. Wi-Fi to cellular transition).
 * Initial network detection is captured internally without flagging a false interface change.
 * [start] reports a loss when there is no network yet: Android calls no callback until there is one.
 */
class SseNetworkMonitor(
    private val context: Context,
    private val dispatcher: SseDispatcher,
    private val onChange: NetworkChangeHandler
) {
    private val lock = Any()
    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    private var lastCapabilities: NetworkCapabilities? = null
    
    companion object {
        private const val TAG = "SseNetworkMonitor"
    }

    /** Call on [dispatcher], so that a network found meanwhile is reported after the initial loss. */
    @Suppress("TooGenericExceptionCaught")
    fun start() {
        synchronized(lock) {
            if (networkCallback != null) return

            val connectivityManager = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            if (connectivityManager == null) {
                Log.e(TAG, "Failed to get ConnectivityManager.")
                return
            }

            val callback = object : ConnectivityManager.NetworkCallback() {
                private fun dispatchChange(isAvailable: Boolean, capabilities: NetworkCapabilities?) {
                    val interfaceChanged: Boolean
                    if (isAvailable && capabilities != null) {
                        val prev = lastCapabilities
                        if (prev != null) {
                            val isWifi = capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
                            val isCellular = capabilities.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)
                            val lastWifi = prev.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
                            val lastCellular = prev.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)
                            interfaceChanged = (isWifi && !lastWifi) || (isCellular && !lastCellular)
                        } else {
                            interfaceChanged = false
                        }
                        lastCapabilities = capabilities
                    } else {
                        interfaceChanged = false
                        if (!isAvailable) {
                            lastCapabilities = null
                        }
                    }

                    if (dispatcher.isCurrentDispatcher()) {
                        onChange(isAvailable, interfaceChanged, capabilities)
                    } else {
                        dispatcher.post { onChange(isAvailable, interfaceChanged, capabilities) }
                    }
                }

                override fun onAvailable(network: Network) {
                    dispatchChange(true, connectivityManager.getNetworkCapabilities(network))
                }

                override fun onLost(network: Network) {
                    dispatchChange(false, null)
                }

                override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) {
                    dispatchChange(true, capabilities)
                }
            }

            try {
                // Read first: a network that appears after this calls the callback.
                val isOffline = connectivityManager.activeNetwork == null
                connectivityManager.registerDefaultNetworkCallback(callback)
                networkCallback = callback
                if (isOffline) onChange(false, false, null)
            } catch (e: SecurityException) {
                Log.e(TAG, "Failed to register network callback. Missing ACCESS_NETWORK_STATE permission.", e)
                networkCallback = null
            } catch (e: Exception) {
                Log.e(TAG, "Failed to register network callback.", e)
                networkCallback = null
            }
        }
    }

    @Suppress("TooGenericExceptionCaught")
    fun stop() {
        synchronized(lock) {
            lastCapabilities = null
            val callback = networkCallback ?: return
            try {
                val connectivityManager = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
                connectivityManager?.unregisterNetworkCallback(callback)
            } catch (e: Exception) {
                Log.w(TAG, "Failed to unregister network callback: ${e.message}")
            }
            networkCallback = null
        }
    }
}
