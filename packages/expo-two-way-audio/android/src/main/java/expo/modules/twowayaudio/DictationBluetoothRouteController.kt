package expo.modules.twowayaudio

import android.annotation.SuppressLint
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioTrack
import android.os.Build
import android.os.Handler
import android.os.SystemClock
import android.util.Log
import androidx.annotation.RequiresApi
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Owns Android Bluetooth communication-route activation and lifecycle for dictation:
 * - API 31+: `AudioManager.setCommunicationDevice` with `OnCommunicationDeviceChangedListener`
 * - API 29-30: `AudioManager.startBluetoothSco` with `ACTION_SCO_AUDIO_STATE_UPDATED` receiver
 * - LE Audio silent `MODE_STATIC` `AudioTrack` primer to wake HALs that emit all-zero frames
 * - Digital-silence fallback watchdog, cancelled as soon as non-zero PCM arrives
 *
 * Every auxiliary resource is tagged with `routeGeneration` so a stale capture thread or
 * cancelled switch can never tear down a newer generation's Bluetooth route or primer track.
 */
class DictationBluetoothRouteController(
    private val appContext: Context,
    private val audioManager: AudioManager,
    private val mainHandler: Handler,
    private val sampleRate: Int,
    private val audioFormat: Int,
    private val routeCoordinator: DictationRouteCoordinator,
    private val commRouteHardwareLock: Any,
    private val clearCommunicationRouteHardware: () -> Unit,
) {
    companion object {
        private const val TAG = "AudioEngine"
        private const val SCO_LINK_TIMEOUT_MS = 2500L
        private const val BLE_LINK_TIMEOUT_MS = 3500L
        private const val SCO_SETTLE_DELAY_MS = 150L
        private const val BLE_SETTLE_DELAY_MS = 350L
        private const val SCO_SILENCE_FALLBACK_TIMEOUT_MS = 2500L
        private const val BLE_SILENCE_FALLBACK_TIMEOUT_MS = 4000L
    }

    private val resourceLock = Any()
    private val routeWaitLock = Object()

    private var activeGeneration = 0L
    private var seenNonZeroPcm = false
    private var silentPrimerTrack: AudioTrack? = null
    // Stored as Any? so ART on API 29-30 never tries to resolve API 31 listener classes on load.
    private var activeCommDeviceMonitor: Any? = null
    private var activeScoReceiver: BroadcastReceiver? = null
    private var silenceWatchdog: Runnable? = null

    fun signalWaiters() {
        synchronized(routeWaitLock) {
            routeWaitLock.notifyAll()
        }
    }

    /**
     * Activates the Bluetooth communication route for [target].
     * Returns `null` on success, or an [AudioInputRouteFallbackReason] on failure.
     */
    @RequiresApi(Build.VERSION_CODES.Q)
    fun activate(
        target: ResolvedInputDevice,
        expectedRouteGeneration: Long,
        isCancelled: () -> Boolean,
        onUnexpectedDisconnect: () -> Unit,
    ): AudioInputRouteFallbackReason? {
        release()
        synchronized(resourceLock) {
            activeGeneration = expectedRouteGeneration
            seenNonZeroPcm = false
        }
        val isBle = AudioDeviceTypes.isBle(target.rawType)
        val linkTimeoutMs = if (isBle) BLE_LINK_TIMEOUT_MS else SCO_LINK_TIMEOUT_MS
        val settleDelayMs = if (isBle) BLE_SETTLE_DELAY_MS else SCO_SETTLE_DELAY_MS

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            return activateApi31(
                target = target,
                isBle = isBle,
                linkTimeoutMs = linkTimeoutMs,
                settleDelayMs = settleDelayMs,
                expectedRouteGeneration = expectedRouteGeneration,
                isCancelled = isCancelled,
                onUnexpectedDisconnect = onUnexpectedDisconnect,
            )
        }
        return activateLegacySco(
            linkTimeoutMs = linkTimeoutMs,
            settleDelayMs = settleDelayMs,
            expectedRouteGeneration = expectedRouteGeneration,
            isCancelled = isCancelled,
            onUnexpectedDisconnect = onUnexpectedDisconnect,
        )
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    fun startAudioWatchers(
        isBle: Boolean,
        expectedRouteGeneration: Long,
        isCancelled: () -> Boolean,
        isCaptureSilenced: () -> Boolean,
        onSilenceTimeout: () -> Unit,
    ) {
        if (isBle) {
            startSilentPrimerTrack(expectedRouteGeneration)
        }
        scheduleSilenceWatchdog(
            isBle = isBle,
            expectedRouteGeneration = expectedRouteGeneration,
            isCancelled = isCancelled,
            isCaptureSilenced = isCaptureSilenced,
            onSilenceTimeout = onSilenceTimeout,
        )
    }

    fun markNonZeroPcmReceived(routeGeneration: Long) {
        synchronized(resourceLock) {
            if (activeGeneration != routeGeneration) return
            seenNonZeroPcm = true
        }
        cancelSilenceWatchdog(onlyForGeneration = routeGeneration)
        stopSilentPrimerTrack(onlyForGeneration = routeGeneration)
    }

    fun stopAudioWatchers() {
        cancelSilenceWatchdog()
        stopSilentPrimerTrack()
    }

    @SuppressLint("NewApi")
    fun release(onlyForGeneration: Long? = null) {
        val watchdog: Runnable?
        val track: AudioTrack?
        val monitor: Any?
        val scoReceiver: BroadcastReceiver?

        synchronized(resourceLock) {
            if (onlyForGeneration != null && activeGeneration != onlyForGeneration) {
                return
            }
            activeGeneration = 0L
            seenNonZeroPcm = false
            watchdog = silenceWatchdog
            silenceWatchdog = null
            track = silentPrimerTrack
            silentPrimerTrack = null
            monitor = activeCommDeviceMonitor
            activeCommDeviceMonitor = null
            scoReceiver = activeScoReceiver
            activeScoReceiver = null
        }

        watchdog?.let { mainHandler.removeCallbacks(it) }
        if (track != null) {
            try {
                if (track.playState == AudioTrack.PLAYSTATE_PLAYING) {
                    track.stop()
                }
            } catch (_: Exception) {}
            try {
                track.release()
            } catch (_: Exception) {}
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            val commListener = monitor as? AudioManager.OnCommunicationDeviceChangedListener
            if (commListener != null) {
                try {
                    audioManager.removeOnCommunicationDeviceChangedListener(commListener)
                } catch (_: Exception) {}
            }
        }
        if (scoReceiver != null) {
            try {
                appContext.unregisterReceiver(scoReceiver)
            } catch (_: Exception) {}
        }
    }

    @RequiresApi(Build.VERSION_CODES.S)
    private fun activateApi31(
        target: ResolvedInputDevice,
        isBle: Boolean,
        linkTimeoutMs: Long,
        settleDelayMs: Long,
        expectedRouteGeneration: Long,
        isCancelled: () -> Boolean,
        onUnexpectedDisconnect: () -> Unit,
    ): AudioInputRouteFallbackReason? {
        val availableSinks = audioManager.availableCommunicationDevices
        val rawSinks = availableSinks.map { AudioInputDevicePolicy.fromAudioDeviceInfo(it) }
        val resolvedSink = AudioInputDevicePolicy.resolveCommunicationSink(target, rawSinks)
            ?: return AudioInputRouteFallbackReason.UNAVAILABLE
        val sinkInfo = availableSinks.firstOrNull { it.id == resolvedSink.systemId }
            ?: return AudioInputRouteFallbackReason.UNAVAILABLE

        val linkEstablished = AtomicBoolean(false)
        val listener = AudioManager.OnCommunicationDeviceChangedListener { device ->
            val matchesTarget = device != null && (
                device.id == sinkInfo.id ||
                    (AudioDeviceTypes.isBluetooth(device.type) &&
                        AudioDeviceTypes.isBle(device.type) == AudioDeviceTypes.isBle(sinkInfo.type))
                )
            if (matchesTarget) {
                linkEstablished.set(true)
                signalWaiters()
                return@OnCommunicationDeviceChangedListener
            }
            if (linkEstablished.get() && isGenerationActive(expectedRouteGeneration)) {
                val activeBtNow = device != null && AudioDeviceTypes.isBluetooth(device.type)
                if (!activeBtNow && !isCancelled()) {
                    Log.w(TAG, "Bluetooth communication device dropped (now=${device?.type}); falling back")
                    onUnexpectedDisconnect()
                }
            }
        }

        val setAccepted = synchronized(commRouteHardwareLock) {
            if (isCancelled()) return null
            try {
                audioManager.addOnCommunicationDeviceChangedListener(appContext.mainExecutor, listener)
                synchronized(resourceLock) {
                    activeCommDeviceMonitor = listener
                }
            } catch (e: Exception) {
                Log.w(TAG, "Failed to register communication device listener", e)
            }

            routeCoordinator.claimDictationCommunicationRoute(expectedRouteGeneration)
            audioManager.mode = AudioManager.MODE_IN_COMMUNICATION
            val accepted = try {
                audioManager.setCommunicationDevice(sinkInfo)
            } catch (e: IllegalArgumentException) {
                Log.w(TAG, "setCommunicationDevice rejected sink ${sinkInfo.id}", e)
                false
            }
            if (!accepted) {
                if (routeCoordinator.releaseDictationCommunicationRouteIfOwned(expectedRouteGeneration)) {
                    clearCommunicationRouteHardware()
                }
            }
            accepted
        }
        if (!setAccepted) {
            release(onlyForGeneration = expectedRouteGeneration)
            return AudioInputRouteFallbackReason.UNAVAILABLE
        }

        val currentComm = audioManager.communicationDevice
        if (currentComm != null && (
                currentComm.id == sinkInfo.id ||
                    (AudioDeviceTypes.isBluetooth(currentComm.type) &&
                        AudioDeviceTypes.isBle(currentComm.type) == AudioDeviceTypes.isBle(sinkInfo.type))
                )
        ) {
            linkEstablished.set(true)
        }

        val reached = waitInterruptibly(linkTimeoutMs) {
            linkEstablished.get() || isCancelled()
        }
        if (isCancelled()) return null
        if (!reached || !linkEstablished.get()) {
            Log.w(TAG, "Timed out waiting for BT communication device (ble=$isBle, sink=${sinkInfo.id})")
            return AudioInputRouteFallbackReason.TIMEOUT
        }

        // Brief settle delay because OnCommunicationDeviceChangedListener can fire slightly
        // before LE Audio / SCO link reconfiguration finishes.
        waitInterruptibly(settleDelayMs) { isCancelled() }
        return null
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    @Suppress("DEPRECATION")
    @SuppressLint("UnspecifiedRegisterReceiverFlag")
    private fun activateLegacySco(
        linkTimeoutMs: Long,
        settleDelayMs: Long,
        expectedRouteGeneration: Long,
        isCancelled: () -> Boolean,
        onUnexpectedDisconnect: () -> Unit,
    ): AudioInputRouteFallbackReason? {
        val outputs = audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
        val hasBt = outputs.any {
            it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO ||
                it.type == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP
        }
        if (!hasBt) {
            return AudioInputRouteFallbackReason.UNAVAILABLE
        }

        val scoConnected = AtomicBoolean(audioManager.isBluetoothScoOn)
        val scoFailed = AtomicBoolean(false)
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context?, intent: Intent?) {
                if (intent?.action != AudioManager.ACTION_SCO_AUDIO_STATE_UPDATED) return
                val state = intent.getIntExtra(
                    AudioManager.EXTRA_SCO_AUDIO_STATE,
                    AudioManager.SCO_AUDIO_STATE_ERROR,
                )
                when (state) {
                    AudioManager.SCO_AUDIO_STATE_CONNECTED -> {
                        scoConnected.set(true)
                        signalWaiters()
                    }
                    AudioManager.SCO_AUDIO_STATE_DISCONNECTED,
                    AudioManager.SCO_AUDIO_STATE_ERROR -> {
                        if (scoConnected.get() && isGenerationActive(expectedRouteGeneration)) {
                            if (!isCancelled()) {
                                Log.w(TAG, "Legacy Bluetooth SCO disconnected mid-recording; falling back")
                                onUnexpectedDisconnect()
                            }
                        } else if (state == AudioManager.SCO_AUDIO_STATE_ERROR) {
                            scoFailed.set(true)
                            signalWaiters()
                        }
                    }
                }
            }
        }

        synchronized(commRouteHardwareLock) {
            if (isCancelled()) return null
            try {
                appContext.registerReceiver(receiver, IntentFilter(AudioManager.ACTION_SCO_AUDIO_STATE_UPDATED))
                synchronized(resourceLock) {
                    activeScoReceiver = receiver
                }
            } catch (e: Exception) {
                Log.w(TAG, "Failed to register SCO broadcast receiver", e)
            }

            routeCoordinator.claimDictationCommunicationRoute(expectedRouteGeneration)
            audioManager.mode = AudioManager.MODE_IN_COMMUNICATION
            audioManager.startBluetoothSco()
            audioManager.isBluetoothScoOn = true
        }

        waitInterruptibly(linkTimeoutMs) {
            scoConnected.get() || scoFailed.get() || isCancelled()
        }
        if (isCancelled()) return null
        if (!scoConnected.get()) {
            return if (scoFailed.get()) {
                AudioInputRouteFallbackReason.UNAVAILABLE
            } else {
                AudioInputRouteFallbackReason.TIMEOUT
            }
        }
        waitInterruptibly(settleDelayMs) { isCancelled() }
        return null
    }

    private fun isGenerationActive(expectedRouteGeneration: Long): Boolean =
        synchronized(resourceLock) { activeGeneration == expectedRouteGeneration }

    private fun waitInterruptibly(timeoutMs: Long, condition: () -> Boolean): Boolean {
        val deadline = SystemClock.elapsedRealtime() + timeoutMs
        synchronized(routeWaitLock) {
            while (!condition()) {
                val remaining = deadline - SystemClock.elapsedRealtime()
                if (remaining <= 0L) return condition()
                try {
                    routeWaitLock.wait(remaining)
                } catch (_: InterruptedException) {
                    return condition()
                }
            }
        }
        return true
    }

    private fun startSilentPrimerTrack(expectedRouteGeneration: Long) {
        stopSilentPrimerTrack()
        try {
            val frames = sampleRate / 5 // 200 ms of exact digital zeros
            val byteCount = frames * 2
            val zeros = ByteArray(byteCount)
            val track = AudioTrack.Builder()
                .setAudioAttributes(
                    AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                        .build(),
                )
                .setAudioFormat(
                    AudioFormat.Builder()
                        .setEncoding(audioFormat)
                        .setSampleRate(sampleRate)
                        .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                        .build(),
                )
                .setBufferSizeInBytes(byteCount)
                .setTransferMode(AudioTrack.MODE_STATIC)
                .build()
            if (track.state != AudioTrack.STATE_INITIALIZED) {
                track.release()
                return
            }
            track.write(zeros, 0, zeros.size)
            track.setLoopPoints(0, frames, -1)
            val installed = synchronized(resourceLock) {
                if (activeGeneration != expectedRouteGeneration) {
                    false
                } else {
                    silentPrimerTrack = track
                    true
                }
            }
            if (!installed) {
                track.release()
                return
            }
            track.play()
            Log.d(TAG, "Started silent LE Audio primer AudioTrack")
        } catch (e: Exception) {
            Log.w(TAG, "Could not start silent LE Audio primer AudioTrack", e)
        }
    }

    private fun stopSilentPrimerTrack(onlyForGeneration: Long? = null) {
        val track = synchronized(resourceLock) {
            if (onlyForGeneration != null && activeGeneration != onlyForGeneration) {
                return
            }
            val current = silentPrimerTrack
            silentPrimerTrack = null
            current
        } ?: return
        try {
            if (track.playState == AudioTrack.PLAYSTATE_PLAYING) {
                track.stop()
            }
        } catch (_: Exception) {}
        try {
            track.release()
        } catch (_: Exception) {}
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    private fun scheduleSilenceWatchdog(
        isBle: Boolean,
        expectedRouteGeneration: Long,
        isCancelled: () -> Boolean,
        isCaptureSilenced: () -> Boolean,
        onSilenceTimeout: () -> Unit,
    ) {
        cancelSilenceWatchdog()
        val timeoutMs = if (isBle) BLE_SILENCE_FALLBACK_TIMEOUT_MS else SCO_SILENCE_FALLBACK_TIMEOUT_MS
        val runnable = Runnable {
            stopSilentPrimerTrack(onlyForGeneration = expectedRouteGeneration)
            if (isCancelled()) return@Runnable
            val stillSilent = synchronized(resourceLock) {
                activeGeneration == expectedRouteGeneration && !seenNonZeroPcm
            }
            if (!stillSilent || isCaptureSilenced()) return@Runnable
            Log.w(
                TAG,
                "Bluetooth input produced only digital silence for ${timeoutMs}ms; falling back to Phone microphone",
            )
            onSilenceTimeout()
        }
        val scheduled = synchronized(resourceLock) {
            if (activeGeneration != expectedRouteGeneration) {
                false
            } else {
                silenceWatchdog = runnable
                true
            }
        }
        if (scheduled) {
            mainHandler.postDelayed(runnable, timeoutMs)
        }
    }

    private fun cancelSilenceWatchdog(onlyForGeneration: Long? = null) {
        val runnable = synchronized(resourceLock) {
            if (onlyForGeneration != null && activeGeneration != onlyForGeneration) {
                return
            }
            val current = silenceWatchdog
            silenceWatchdog = null
            current
        } ?: return
        mainHandler.removeCallbacks(runnable)
    }
}
