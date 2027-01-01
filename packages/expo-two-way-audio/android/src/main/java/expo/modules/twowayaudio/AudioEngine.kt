import android.annotation.SuppressLint
import android.content.Context
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioRecordingConfiguration
import android.media.AudioRouting
import android.media.AudioTrack
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.NoiseSuppressor
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import androidx.annotation.RequiresApi
import expo.modules.twowayaudio.AudioInputDevice
import expo.modules.twowayaudio.AudioInputDeviceCatalog
import expo.modules.twowayaudio.AudioInputDeviceKind
import expo.modules.twowayaudio.CommunicationRouteWaiter
import expo.modules.twowayaudio.DictationCaptureTracker
import expo.modules.twowayaudio.RawAudioDevice
import java.util.LinkedList
import java.util.Queue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executor
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.math.pow


class AudioEngine (context: Context) {
    private val SAMPLE_RATE = 16000
    private val AUDIO_FORMAT = AudioFormat.ENCODING_PCM_16BIT
    private val CHANNEL_CONFIG = AudioFormat.CHANNEL_IN_MONO
    private val STOP_DRAIN_TIMEOUT_MS = 250L
    private val SWITCH_DRAIN_WAIT_MS = 600L
    private val BT_SCO_CONNECT_TIMEOUT_MS = 2500L
    private val BT_BLE_CONNECT_TIMEOUT_MS = 3500L

    private enum class RecordingState { IDLE, RECORDING, DRAINING }
    private enum class CommunicationRouteOwner { NONE, CONVERSATION, DICTATION_BLUETOOTH }

    data class InputRouteState(
        val activeDevice: AudioInputDevice?,
        val switching: Boolean,
        val fallbackReason: String? = null,
        val targetDevice: AudioInputDevice? = null,
    ) {
        fun toMap(): Map<String, Any?> = mapOf(
            "activeDevice" to activeDevice?.toMap(),
            "switching" to switching,
            "fallbackReason" to fallbackReason,
            "targetDevice" to targetDevice?.toMap(),
        )
    }

    private data class RetiredRecording(
        val recorder: AudioRecord?,
        val completions: List<() -> Unit>,
    )

    private val recordingLock = Any()
    private val eventOrderLock = Any()
    private val routeLock = Any()
    private var recordingState = RecordingState.IDLE
    private val captureTracker = DictationCaptureTracker()
    @Volatile private var activeRecorder: AudioRecord? = null
    @Volatile private var activeDictationDeviceId: String? = null
    @Volatile private var activeDictationTargetDevice: AudioInputDevice? = null
    @Volatile private var bluetoothSwitchInFlight = false
    private val drainCompletions = mutableListOf<() -> Unit>()

    private lateinit var audioManager: AudioManager
    private lateinit var audioTrack: AudioTrack
    private var audioFocusRequest: AudioFocusRequest? = null
    private val audioSampleQueue: Queue<ByteArray> = LinkedList()
    private var echoCanceler: AcousticEchoCanceler? = null
    private var noiseSuppressor: NoiseSuppressor? = null
    private val executorServiceMicrophone = Executors.newFixedThreadPool(1)
    private val executorServicePlayback = Executors.newFixedThreadPool(1)
    private val executorServiceSwitch = Executors.newSingleThreadExecutor()
    private val inlineExecutor = Executor { runnable -> runnable.run() }
    private enum class CaptureMode { CONVERSATION, DICTATION }
    private var captureMode = CaptureMode.CONVERSATION
    private val mainHandler = Handler(Looper.getMainLooper())
    @Volatile private var captureSilenced = false
    private val routeWaiter = CommunicationRouteWaiter()
    private var routeOwner = CommunicationRouteOwner.NONE
    private var targetCommunicationDeviceId: Int? = null
    private var lastReportedDevices: List<AudioInputDevice> = emptyList()
    private var lastReportedRoute: InputRouteState? = null
    private val recordingCallback = object : AudioManager.AudioRecordingCallback() {
        override fun onRecordingConfigChanged(configs: MutableList<AudioRecordingConfiguration>) {
            val sessionId = synchronized(recordingLock) {
                if (recordingState != RecordingState.RECORDING) return
                activeRecorder?.audioSessionId ?: return
            }
            val config = configs.firstOrNull { it.clientAudioSessionId == sessionId }
                ?: return
            setCaptureSilenced(config.isClientSilenced)
        }
    }
    private val deviceCallback = object : android.media.AudioDeviceCallback() {
        override fun onAudioDevicesAdded(devices: Array<out AudioDeviceInfo>) {
            handleAudioDevicesChanged(removed = false)
        }
        override fun onAudioDevicesRemoved(devices: Array<out AudioDeviceInfo>) {
            handleAudioDevicesChanged(removed = true)
        }
    }
    private var bridgeWindowStartedAtMs = System.currentTimeMillis()
    private var micEvents = 0
    private var micBytes = 0L
    private var playbackEvents = 0
    private var playbackQueuedBytes = 0L
    private var playbackWrites = 0
    private var playbackWriteBytes = 0L

    val isRecording: Boolean
        get() = synchronized(recordingLock) { recordingState != RecordingState.IDLE }
    private var isRecordingBeforePause = false
    var isPlaying = false

    // Callbacks
    var onMicDataCallback: ((ByteArray) -> Unit)? = null
    var onInputVolumeCallback: ((Float) -> Unit)? = null
    var onOutputVolumeCallback: ((Float) -> Unit)? = null
    var onAudioInterruptionCallback: ((String) -> Unit)? = null
    var onAudioInputDevicesCallback: ((List<AudioInputDevice>) -> Unit)? = null
    var onAudioInputRouteCallback: ((InputRouteState) -> Unit)? = null

    init {
        initializeAudio(context)
    }

    private fun flushBridgeStats(reason: String) {
        val now = System.currentTimeMillis()
        val elapsedMs = now - bridgeWindowStartedAtMs
        if (elapsedMs < 1000) {
            return
        }
        Log.d(
            "AudioEngine",
            "[bridge] $reason mic=$micEvents" +
                "ev/${micBytes}B playbackQueue=$playbackEvents" +
                "ev/${playbackQueuedBytes}B playbackWrites=$playbackWrites" +
                "ev/${playbackWriteBytes}B windowMs=$elapsedMs"
        )
        bridgeWindowStartedAtMs = now
        micEvents = 0
        micBytes = 0
        playbackEvents = 0
        playbackQueuedBytes = 0
        playbackWrites = 0
        playbackWriteBytes = 0
    }

    @SuppressLint("NewApi")
    private fun initializeAudio(context:Context) {
        audioManager = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
        // Initialization must not interrupt music before a capture/playback operation owns a session.
        audioManager.registerAudioDeviceCallback(deviceCallback, mainHandler)
        audioManager.registerAudioRecordingCallback(recordingCallback, mainHandler)

        val bufferSize = AudioTrack.getMinBufferSize(
            SAMPLE_RATE,
            AudioFormat.CHANNEL_OUT_MONO,
            AUDIO_FORMAT
        )

        audioTrack = AudioTrack(
            AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build(),
            AudioFormat.Builder()
                .setEncoding(AUDIO_FORMAT)
                .setSampleRate(SAMPLE_RATE)
                .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                .build(),
            bufferSize,
            AudioTrack.MODE_STREAM,
            audioManager.generateAudioSessionId()
        )
    }

    @SuppressLint("NewApi")
    private fun updateConversationAudioRoutingLocked() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            val devices = audioManager.availableCommunicationDevices
            // A2DP is a music output, not a microphone route. Android chooses the matching
            // input for a valid communication sink (including SCO and BLE headsets).
            val selected = devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO ||
                it.type == AudioDeviceInfo.TYPE_BLE_HEADSET }
                ?: devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_WIRED_HEADSET ||
                    it.type == AudioDeviceInfo.TYPE_WIRED_HEADPHONES ||
                    it.type == AudioDeviceInfo.TYPE_USB_HEADSET }
                ?: devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER }
            val routed = try {
                selected != null && audioManager.setCommunicationDevice(selected)
            } catch (_: IllegalArgumentException) {
                // The device disconnected between enumeration and selection.
                false
            }
            if (!routed) audioManager.clearCommunicationDevice()
        } else {
            @Suppress("DEPRECATION")
            val devices = audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
            // Before Android 12, A2DP signals a connected headset; start SCO to open its mic.
            val bluetooth = devices.any { it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO ||
                it.type == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP }
            @Suppress("DEPRECATION")
            if (bluetooth) audioManager.startBluetoothSco() else audioManager.stopBluetoothSco()
            @Suppress("DEPRECATION")
            audioManager.isSpeakerphoneOn = !bluetooth && !devices.any {
                it.type == AudioDeviceInfo.TYPE_WIRED_HEADSET ||
                    it.type == AudioDeviceInfo.TYPE_WIRED_HEADPHONES ||
                    it.type == AudioDeviceInfo.TYPE_USB_HEADSET
            }
        }
    }

    @SuppressLint("NewApi")
    private fun activateCommunicationRoute() {
        routeWaiter.cancelActive()
        synchronized(routeLock) {
            routeOwner = CommunicationRouteOwner.CONVERSATION
            targetCommunicationDeviceId = null
            audioManager.mode = AudioManager.MODE_IN_COMMUNICATION
            updateConversationAudioRoutingLocked()
        }
    }

    @SuppressLint("NewApi")
    private fun claimBluetoothCommunicationRoute(device: AudioDeviceInfo): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return false
        val timeoutMs = if (device.type == AudioDeviceInfo.TYPE_BLE_HEADSET) {
            BT_BLE_CONNECT_TIMEOUT_MS
        } else {
            BT_SCO_CONNECT_TIMEOUT_MS
        }
        val cancelled = routeWaiter.beginAttempt()
        val listener = AudioManager.OnCommunicationDeviceChangedListener { active ->
            if (active?.id == device.id) {
                routeWaiter.signalReady(cancelled)
            }
        }
        audioManager.addOnCommunicationDeviceChangedListener(inlineExecutor, listener)
        try {
            val requested = synchronized(routeLock) {
                if (cancelled.get()) {
                    false
                } else {
                    routeOwner = CommunicationRouteOwner.DICTATION_BLUETOOTH
                    targetCommunicationDeviceId = device.id
                    audioManager.mode = AudioManager.MODE_IN_COMMUNICATION
                    val ok = try {
                        audioManager.setCommunicationDevice(device)
                    } catch (_: IllegalArgumentException) {
                        false
                    }
                    if (!ok) {
                        releaseCommunicationRouteLocked()
                    }
                    ok
                }
            }
            if (!requested) return false

            if (audioManager.communicationDevice?.id != device.id) {
                routeWaiter.await(cancelled, timeoutMs)
            }

            return synchronized(routeLock) {
                val stillMine = !cancelled.get() &&
                    routeOwner == CommunicationRouteOwner.DICTATION_BLUETOOTH &&
                    targetCommunicationDeviceId == device.id
                if (stillMine && audioManager.communicationDevice?.id == device.id) {
                    true
                } else {
                    if (routeOwner == CommunicationRouteOwner.DICTATION_BLUETOOTH &&
                        targetCommunicationDeviceId == device.id
                    ) {
                        releaseCommunicationRouteLocked()
                    }
                    false
                }
            }
        } finally {
            audioManager.removeOnCommunicationDeviceChangedListener(listener)
            routeWaiter.finishAttempt(cancelled)
        }
    }

    @SuppressLint("NewApi")
    private fun releaseCommunicationRouteLocked() {
        if (routeOwner == CommunicationRouteOwner.NONE) return
        routeOwner = CommunicationRouteOwner.NONE
        targetCommunicationDeviceId = null
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            audioManager.clearCommunicationDevice()
        } else {
            @Suppress("DEPRECATION")
            audioManager.isSpeakerphoneOn = false
            @Suppress("DEPRECATION")
            audioManager.stopBluetoothSco()
        }
        audioManager.mode = AudioManager.MODE_NORMAL
    }

    @SuppressLint("NewApi")
    private fun releaseCommunicationRoute() {
        synchronized(routeLock) {
            releaseCommunicationRouteLocked()
        }
    }

    private fun handleAudioDevicesChanged(removed: Boolean) {
        val catalog = AudioInputDeviceCatalog.fromAudioManager(audioManager)
        if (catalog.devices != lastReportedDevices) {
            lastReportedDevices = catalog.devices
            onAudioInputDevicesCallback?.invoke(catalog.devices)
        }

        val owner = synchronized(routeLock) { routeOwner }
        if (owner == CommunicationRouteOwner.CONVERSATION) {
            synchronized(routeLock) {
                if (routeOwner == CommunicationRouteOwner.CONVERSATION) {
                    updateConversationAudioRoutingLocked()
                }
            }
            return
        }

        if (!removed) return
        val requestedId = activeDictationDeviceId ?: return
        val disconnect = synchronized(recordingLock) {
            if (!captureTracker.sessionActive || captureMode != CaptureMode.DICTATION || bluetoothSwitchInFlight) {
                null
            } else if (activeDictationTargetDevice?.id != requestedId) {
                // Already recording on phone mic (device was absent at start or already fell back).
                null
            } else if (catalog.findDevice(requestedId) != null) {
                null
            } else {
                val lostTarget = activeDictationTargetDevice
                activeDictationTargetDevice = null
                Pair(captureTracker.beginSwitch(isDictationMode = true), lostTarget)
            }
        } ?: return

        // Chosen microphone disconnected mid-recording: fall back cleanly to the phone mic.
        val (ticket, lostTarget) = disconnect
        routeWaiter.cancelActive()
        executorServiceSwitch.execute {
            fallbackToPhoneMic(
                expectedSwitchGen = ticket.switchGen,
                expectedStopGen = ticket.stopGen,
                fallbackReason = "disconnected",
                targetDevice = lostTarget,
            )
        }
    }

    fun getInputDevices(): List<AudioInputDevice> {
        val devices = AudioInputDeviceCatalog.fromAudioManager(audioManager).devices
        lastReportedDevices = devices
        return devices
    }

    fun getActiveInputDevice(): AudioInputDevice? {
        val recorder = activeRecorder
        if (recorder != null) {
            return readActualRoutedDevice(recorder) ?: lastReportedRoute?.activeDevice
        }
        return AudioInputDeviceCatalog.fromAudioManager(audioManager).defaultDevice()
    }

    @SuppressLint("NewApi")
    private fun readActualRoutedDevice(recorder: AudioRecord?): AudioInputDevice? {
        val routed = recorder?.routedDevice ?: return null
        val catalog = AudioInputDeviceCatalog.fromAudioManager(audioManager)
        return catalog.resolveRoutedDevice(RawAudioDevice.from(routed))
    }

    private fun emitRouteState(state: InputRouteState, force: Boolean = false) {
        if (!force && lastReportedRoute == state) return
        lastReportedRoute = state
        onAudioInputRouteCallback?.invoke(state)
    }

    private fun findInputAudioDeviceInfo(systemId: Int?): AudioDeviceInfo? {
        if (systemId == null) return null
        return audioManager.getDevices(AudioManager.GET_DEVICES_INPUTS)
            .firstOrNull { it.id == systemId }
    }

    @SuppressLint("NewApi")
    private fun findCommunicationAudioDeviceInfo(systemId: Int?): AudioDeviceInfo? {
        if (systemId == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return null
        return audioManager.availableCommunicationDevices.firstOrNull { it.id == systemId }
    }

    private fun findBuiltInMicInfo(): AudioDeviceInfo? =
        audioManager.getDevices(AudioManager.GET_DEVICES_INPUTS)
            .firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_MIC }

    /**
     * Give the complete communication session back once we are neither recording nor playing.
     * Focus pauses the user's music, while MODE_IN_COMMUNICATION and the selected communication
     * device can leave Bluetooth earbuds on their narrow-band call route after capture stops.
     */
    @SuppressLint("NewApi")
    fun releaseAudioSession() {
        if (isRecording || isPlaying) {
            return
        }
        audioFocusRequest?.let { request ->
            audioManager.abandonAudioFocusRequest(request)
            audioFocusRequest = null
        }
        if (::audioTrack.isInitialized) {
            audioTrack.pause()
        }
        releaseCommunicationRoute()
    }

    /**
     * Take the audio session back before playing, mirroring iOS `activateAudioSessionIfNeeded()`.
     *
     * `releaseAudioSession()` abandons focus and pauses the track once we go idle, so a playback
     * turn that starts after that release has to reclaim both. Without this, the assistant's
     * response plays with no focus held and competes with whatever the user is listening to.
     * A null [audioFocusRequest] is what "we released" looks like, so it is the guard against
     * re-requesting focus mid-turn.
     *
     * Focus is best effort here, and deliberately not fatal. `playPCMData` is fire-and-forget
     * from JS — `playAudio()` settles on a duration timer, not on a native ack — so refusing to
     * queue would report a chunk as played that nobody heard. Playing unfocused is what this
     * path did before the session was ever released, and it is the better failure. Leaving the
     * request outstanding instead of abandoning it is also what lets a delayed grant arrive
     * later through the listener, which is the point of `setAcceptsDelayedFocusGain(true)`.
     */
    @SuppressLint("NewApi")
    private fun acquireAudioSessionIfNeeded() {
        if (audioFocusRequest != null) {
            return
        }
        activateCommunicationRoute()
        requestAudioFocus()
        if (::audioTrack.isInitialized) {
            audioTrack.play()
        }
    }

    @SuppressLint("NewApi")
    private fun requestAudioFocus(): Boolean {
        audioFocusRequest?.let { request ->
            audioManager.abandonAudioFocusRequest(request)
            audioFocusRequest = null
        }

        lateinit var focusRequest: AudioFocusRequest
        focusRequest = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE)
                .setAudioAttributes(
                    AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                        .build()
                )
                .setAcceptsDelayedFocusGain(true)
                .setOnAudioFocusChangeListener { focusChange ->
                    if (audioFocusRequest !== focusRequest) return@setOnAudioFocusChangeListener
                    when (focusChange) {
                        AudioManager.AUDIOFOCUS_GAIN -> {
                            Log.d("AudioEngine", "Audio focus gained")
                        }
                        AudioManager.AUDIOFOCUS_LOSS -> {
                            Log.d("AudioEngine", "Audio focus lost")
                            handleAudioFocusBlocked()
                        }
                        AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> {
                            Log.d("AudioEngine", "Audio focus lost transiently")
                            handleAudioFocusBlocked()
                        }
                        AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK -> {
                            Log.d("AudioEngine", "Audio focus duck requested")
                        }
                    }
                }
                .build()

        audioFocusRequest = focusRequest
        val result = audioManager.requestAudioFocus(focusRequest)

        if (result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED) {
            return true
        }

        Log.w("AudioEngine", "Audio focus request was not granted: $result")
        return false
    }

    private fun handleAudioFocusBlocked() {
        // Focus governs playback. Dictation keeps its AudioRecord alive; Android's
        // recording configuration reports real input silencing and restores it after calls.
        if (captureMode == CaptureMode.DICTATION) {
            stopPlayback()
            audioFocusRequest?.let { audioManager.abandonAudioFocusRequest(it) }
            audioFocusRequest = null
            return
        }
        if (isRecording) {
            stopRecordingImmediate()
        }
        audioFocusRequest?.let { request ->
            audioManager.abandonAudioFocusRequest(request)
            audioFocusRequest = null
        }
        if (::audioTrack.isInitialized) {
            audioTrack.pause()
        }
        releaseCommunicationRoute()
        audioSampleQueue.clear()
        isPlaying = false
        synchronized(recordingLock) {
            isRecordingBeforePause = false
        }
        onOutputVolumeCallback?.invoke(0.0F)
        onAudioInterruptionCallback?.let { it("blocked") }
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    @SuppressLint("MissingPermission")
    private fun startRecording(
        requestFocus: Boolean = true,
        expectedStopGeneration: Long? = null,
        audioSource: Int = if (captureMode == CaptureMode.DICTATION) {
            MediaRecorder.AudioSource.VOICE_RECOGNITION
        } else {
            MediaRecorder.AudioSource.VOICE_COMMUNICATION
        },
        preferredDevice: AudioDeviceInfo? = null,
    ): Boolean {
        val startGeneration = expectedStopGeneration ?: synchronized(recordingLock) { captureTracker.stopGeneration }
        if (captureMode == CaptureMode.CONVERSATION) activateCommunicationRoute()
        if (requestFocus && !requestAudioFocus()) {
            handleAudioFocusBlocked()
            if (captureMode == CaptureMode.CONVERSATION) return false
        }

        val bufferSize = AudioRecord.getMinBufferSize(SAMPLE_RATE, CHANNEL_CONFIG, AUDIO_FORMAT)
        val recorder = AudioRecord(
            audioSource,
            SAMPLE_RATE,
            CHANNEL_CONFIG,
            AUDIO_FORMAT,
            bufferSize
        )

        if (recorder.state != AudioRecord.STATE_INITIALIZED) {
            recorder.release()
            throw RuntimeException("Audio Record can't initialize!")
        }

        if (preferredDevice != null && !recorder.setPreferredDevice(preferredDevice)) {
            Log.w("AudioEngine", "setPreferredDevice returned false for deviceId=${preferredDevice.id}")
        }

        var tapEchoCanceler: AcousticEchoCanceler? = null
        if (captureMode == CaptureMode.CONVERSATION && AcousticEchoCanceler.isAvailable()){
            tapEchoCanceler = AcousticEchoCanceler.create(recorder.audioSessionId)
            if (tapEchoCanceler != null) {
                tapEchoCanceler.enabled = true
                Log.i("AudioEngine", "Echo Canceler enabled")
            }
        }

        var tapNoiseSuppressor: NoiseSuppressor? = null
        if (captureMode == CaptureMode.CONVERSATION && NoiseSuppressor.isAvailable()){
            tapNoiseSuppressor = NoiseSuppressor.create(recorder.audioSessionId)
            if (tapNoiseSuppressor != null) {
                tapNoiseSuppressor.enabled = true
                Log.i("AudioEngine", "Noise Suppressor enabled")
            }
        }

        val routingListener: AudioRouting.OnRoutingChangedListener? =
            if (captureMode == CaptureMode.DICTATION) {
                AudioRouting.OnRoutingChangedListener { routing ->
                    val stillActive = synchronized(recordingLock) {
                        activeRecorder === recorder && recordingState == RecordingState.RECORDING
                    }
                    if (!stillActive) return@OnRoutingChangedListener
                    val routed = readActualRoutedDevice(routing as? AudioRecord ?: recorder)
                        ?: return@OnRoutingChangedListener
                    emitRouteState(
                        InputRouteState(
                            activeDevice = routed,
                            switching = bluetoothSwitchInFlight,
                            fallbackReason = null,
                            targetDevice = if (bluetoothSwitchInFlight) activeDictationTargetDevice else null,
                        ),
                    )
                }.also { recorder.addOnRoutingChangedListener(it, mainHandler) }
            } else {
                null
            }

        recorder.startRecording()
        val cancelledByStop = synchronized(recordingLock) {
            if (captureTracker.stopGeneration != startGeneration) {
                true
            } else {
                activeRecorder = recorder
                echoCanceler = tapEchoCanceler
                noiseSuppressor = tapNoiseSuppressor
                recordingState = RecordingState.RECORDING
                captureSilenced = false
                false
            }
        }
        if (cancelledByStop) {
            routingListener?.let {
                try {
                    recorder.removeOnRoutingChangedListener(it)
                } catch (_: Exception) {}
            }
            try {
                if (recorder.recordingState == AudioRecord.RECORDSTATE_RECORDING) {
                    recorder.stop()
                }
            } catch (_: Exception) {}
            try {
                recorder.release()
            } catch (_: Exception) {}
            tapEchoCanceler?.release()
            tapNoiseSuppressor?.release()
            releaseAudioSession()
            return false
        }
        setCaptureSilenced(recorder.activeRecordingConfiguration?.isClientSilenced ?: false)
        startMicSampleTap(recorder, tapEchoCanceler, tapNoiseSuppressor, routingListener)
        return true
    }

    private fun setCaptureSilenced(silenced: Boolean) {
        val changed = synchronized(recordingLock) {
            if (recordingState != RecordingState.RECORDING || captureSilenced == silenced) {
                false
            } else {
                captureSilenced = silenced
                true
            }
        }
        if (!changed) return
        if (silenced) onInputVolumeCallback?.invoke(0.0F)
        onAudioInterruptionCallback?.invoke(if (silenced) "capture_paused" else "capture_resumed")
    }

    private fun emitMicData(recorder: AudioRecord, data: ByteArray, includeVolume: Boolean) {
        synchronized(eventOrderLock) {
            if (activeRecorder !== recorder) return
            micEvents += 1
            micBytes += data.size.toLong()
            flushBridgeStats("mic")
            if (includeVolume) {
                val micVolume = calculateRMSLevel(data)
                onInputVolumeCallback?.invoke(micVolume)
            }
            onMicDataCallback?.invoke(data)
        }
    }

    private fun retireRecorder(expectedRecorder: AudioRecord? = null): RetiredRecording? {
        synchronized(recordingLock) {
            if (expectedRecorder != null) {
                if (activeRecorder !== expectedRecorder) return null
            } else if (recordingState == RecordingState.IDLE) {
                return null
            }
            val retired = RetiredRecording(
                recorder = activeRecorder,
                completions = drainCompletions.toList(),
            )
            activeRecorder = null
            echoCanceler = null
            noiseSuppressor = null
            recordingState = RecordingState.IDLE
            captureSilenced = false
            drainCompletions.clear()
            return retired
        }
    }

    private fun finishRetiredRecording(completions: List<() -> Unit>) {
        synchronized(eventOrderLock) {
            onInputVolumeCallback?.invoke(0.0F)
            for (completion in completions) {
                completion()
            }
        }
    }

    private fun startMicSampleTap(
        recorder: AudioRecord,
        tapEchoCanceler: AcousticEchoCanceler?,
        tapNoiseSuppressor: NoiseSuppressor?,
        routingListener: AudioRouting.OnRoutingChangedListener? = null,
    ) {
        executorServiceMicrophone.execute {
            val buffer = ByteArray(1024)
            var failed = false
            var reportedInitialRoute = false
            try {
                while (true) {
                    val state = synchronized(recordingLock) {
                        if (activeRecorder !== recorder) null else recordingState
                    }
                    if (state != RecordingState.RECORDING) break

                    val read = recorder.read(buffer, 0, buffer.size)
                    if (activeRecorder !== recorder) break
                    if (read < 0) {
                        val stillRecording = synchronized(recordingLock) {
                            activeRecorder === recorder && recordingState == RecordingState.RECORDING
                        }
                        if (!stillRecording) break
                        throw IllegalStateException("AudioRecord read failed: $read")
                    }
                    if (read > 0 && !reportedInitialRoute && captureMode == CaptureMode.DICTATION) {
                        reportedInitialRoute = true
                        readActualRoutedDevice(recorder)?.let { routed ->
                            emitRouteState(
                                InputRouteState(
                                    activeDevice = routed,
                                    switching = bluetoothSwitchInFlight,
                                    fallbackReason = null,
                                    targetDevice = if (bluetoothSwitchInFlight) activeDictationTargetDevice else null,
                                ),
                            )
                        }
                    }
                    if (read > 0 && !captureSilenced) {
                        val includeVolume = synchronized(recordingLock) {
                            activeRecorder === recorder && recordingState == RecordingState.RECORDING
                        }
                        emitMicData(recorder, buffer.copyOf(read), includeVolume)
                    }
                }

                val shouldDrain = synchronized(recordingLock) {
                    activeRecorder === recorder && recordingState == RecordingState.DRAINING
                }
                if (shouldDrain) {
                    val deadlineMs = SystemClock.elapsedRealtime() + STOP_DRAIN_TIMEOUT_MS
                    while (SystemClock.elapsedRealtime() < deadlineMs) {
                        val keepDraining = synchronized(recordingLock) {
                            activeRecorder === recorder && recordingState == RecordingState.DRAINING
                        }
                        if (!keepDraining) break
                        val read = recorder.read(buffer, 0, buffer.size, AudioRecord.READ_NON_BLOCKING)
                        if (read <= 0) break
                        if (!captureSilenced) {
                            emitMicData(recorder, buffer.copyOf(read), includeVolume = false)
                        }
                    }
                }
                Log.d("AudioEngine", "Mic sample tap stopped.")
            } catch (e: Exception) {
                failed = true
                Log.e("AudioEngine", "Error reading mic sample data", e)
            } finally {
                routingListener?.let {
                    try {
                        recorder.removeOnRoutingChangedListener(it)
                    } catch (_: Exception) {}
                }
                try {
                    if (recorder.recordingState == AudioRecord.RECORDSTATE_RECORDING) {
                        recorder.stop()
                    }
                } catch (_: Exception) {}
                try {
                    recorder.release()
                } catch (_: Exception) {}
                tapEchoCanceler?.release()
                tapNoiseSuppressor?.release()

                val retired = retireRecorder(expectedRecorder = recorder)
                if (retired != null) {
                    finishRetiredRecording(retired.completions)
                    if (failed) {
                        synchronized(recordingLock) {
                            captureTracker.markStopped()
                        }
                        mainHandler.post {
                            releaseAudioSession()
                            onAudioInterruptionCallback?.invoke("blocked")
                        }
                    }
                }
            }
        }
    }

    /**
     * Shared transition into DRAINING used by both user Stop and mid-recording input switching.
     * Caller holds `recordingLock`. Returns `(startedOrWaiting, recorderToStop)`.
     */
    private fun beginDrainLocked(onComplete: () -> Unit): Pair<Boolean, AudioRecord?> =
        when (recordingState) {
            RecordingState.IDLE -> Pair(false, null)
            RecordingState.DRAINING -> {
                drainCompletions.add(onComplete)
                Pair(true, null)
            }
            RecordingState.RECORDING -> {
                recordingState = RecordingState.DRAINING
                drainCompletions.add(onComplete)
                Pair(true, activeRecorder)
            }
        }

    private fun stopAudioRecordQuietly(recorder: AudioRecord?, context: String) {
        try {
            if (recorder?.recordingState == AudioRecord.RECORDSTATE_RECORDING) {
                recorder.stop()
            }
        } catch (e: Exception) {
            Log.w("AudioEngine", "Error stopping AudioRecord during $context", e)
        }
    }

    fun stopRecordingAsync(onComplete: () -> Unit): Boolean {
        val (draining, recorderToStop) = synchronized(recordingLock) {
            isRecordingBeforePause = false
            activeDictationDeviceId = null
            activeDictationTargetDevice = null
            bluetoothSwitchInFlight = false
            captureTracker.markStopped()
            beginDrainLocked(onComplete)
        }
        routeWaiter.cancelActive()
        if (!draining) return false
        stopAudioRecordQuietly(recorderToStop, "drain")
        return true
    }

    private fun stopRecordingImmediate(clearDictationDevice: Boolean = true) {
        synchronized(recordingLock) {
            if (clearDictationDevice) {
                activeDictationDeviceId = null
                activeDictationTargetDevice = null
            }
            bluetoothSwitchInFlight = false
            captureTracker.markStopped()
        }
        routeWaiter.cancelActive()
        val retired = retireRecorder() ?: return
        stopAudioRecordQuietly(retired.recorder, "immediate stop")
        finishRetiredRecording(retired.completions)
    }

    private fun isSwitchCurrent(expectedSwitchGen: Long, expectedStopGen: Long): Boolean =
        synchronized(recordingLock) {
            captureTracker.isSwitchCurrent(expectedSwitchGen, expectedStopGen)
        }

    /**
     * Reuse the shared DRAINING transition to flush the active recorder before opening a new one,
     * without releasing audio focus or advancing `stopGeneration`. Guarantees the old recorder is
     * retired (even on timeout) before returning `true`.
     */
    private fun drainCurrentRecorderForSwitch(
        expectedSwitchGen: Long,
        expectedStopGen: Long,
    ): Boolean {
        val latch = CountDownLatch(1)
        val (waiting, recorderToStop) = synchronized(recordingLock) {
            if (!captureTracker.isSwitchCurrent(expectedSwitchGen, expectedStopGen)) {
                return false
            }
            beginDrainLocked { latch.countDown() }
        }
        if (!waiting) return isSwitchCurrent(expectedSwitchGen, expectedStopGen)
        stopAudioRecordQuietly(recorderToStop, "switch drain")
        val drained = latch.await(SWITCH_DRAIN_WAIT_MS, TimeUnit.MILLISECONDS)
        if (!drained) {
            // Do not replace `activeRecorder` while the previous recorder is still registered.
            val retired = retireRecorder()
            if (retired != null) {
                stopAudioRecordQuietly(retired.recorder, "switch drain timeout")
                finishRetiredRecording(retired.completions)
            }
        }
        return isSwitchCurrent(expectedSwitchGen, expectedStopGen)
    }

    private fun currentRouteState(
        switching: Boolean = false,
        fallbackReason: String? = null,
        targetDevice: AudioInputDevice? = null,
    ): InputRouteState = InputRouteState(getActiveInputDevice(), switching, fallbackReason, targetDevice)

    private fun signalFatalDictationFailure(expectedSwitchGen: Long, expectedStopGen: Long) {
        val shouldSignal = synchronized(recordingLock) {
            val consumed = captureTracker.consumeFatalFailure(expectedSwitchGen, expectedStopGen)
            if (consumed) bluetoothSwitchInFlight = false
            consumed
        }
        if (!shouldSignal) return
        mainHandler.post {
            releaseAudioSession()
            onAudioInterruptionCallback?.invoke("blocked")
        }
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    private fun tryStartDictationRecorder(
        audioSource: Int,
        preferredDevice: AudioDeviceInfo?,
        requestFocus: Boolean,
        expectedStopGeneration: Long?,
    ): Boolean = try {
        startRecording(
            requestFocus = requestFocus,
            expectedStopGeneration = expectedStopGeneration,
            audioSource = audioSource,
            preferredDevice = preferredDevice,
        )
    } catch (e: Exception) {
        Log.e("AudioEngine", "Failed to start dictation AudioRecord (source=$audioSource)", e)
        false
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    private fun fallbackToPhoneMic(
        expectedSwitchGen: Long,
        expectedStopGen: Long,
        fallbackReason: String,
        targetDevice: AudioInputDevice? = null,
    ): InputRouteState {
        if (!drainCurrentRecorderForSwitch(expectedSwitchGen, expectedStopGen)) {
            releaseCommunicationRoute()
            return currentRouteState()
        }
        releaseCommunicationRoute()
        val started = tryStartDictationRecorder(
            audioSource = MediaRecorder.AudioSource.VOICE_RECOGNITION,
            preferredDevice = findBuiltInMicInfo(),
            requestFocus = false,
            expectedStopGeneration = expectedStopGen,
        ) || tryStartDictationRecorder(
            audioSource = MediaRecorder.AudioSource.VOICE_RECOGNITION,
            preferredDevice = null,
            requestFocus = false,
            expectedStopGeneration = expectedStopGen,
        )
        if (!started) {
            signalFatalDictationFailure(expectedSwitchGen, expectedStopGen)
            return InputRouteState(activeDevice = null, switching = false, fallbackReason = null)
        }
        synchronized(recordingLock) {
            if (captureTracker.switchGeneration == expectedSwitchGen) {
                activeDictationTargetDevice = null
            }
        }
        val active = readActualRoutedDevice(activeRecorder)
            ?: AudioInputDeviceCatalog.fromAudioManager(audioManager).builtInDevice()
        return InputRouteState(active, switching = false, fallbackReason = fallbackReason, targetDevice = targetDevice)
            .also { emitRouteState(it, force = true) }
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    private fun startDictationForDevice(
        inputDeviceId: String?,
        requestFocus: Boolean,
        expectedStopGeneration: Long?,
    ): Boolean {
        val startGen = expectedStopGeneration ?: synchronized(recordingLock) { captureTracker.stopGeneration }
        val catalog = AudioInputDeviceCatalog.fromAudioManager(audioManager)
        val requested = inputDeviceId?.let { catalog.findDevice(it) }
        activeDictationTargetDevice = requested

        if (inputDeviceId == null || (requested != null && requested.kind != AudioInputDeviceKind.BLUETOOTH)) {
            // System default (`null`) keeps the fast MODE_NORMAL + VOICE_RECOGNITION path untouched.
            val preferred = requested?.let { findInputAudioDeviceInfo(catalog.findInputSystemId(it.id)) }
            val started = startRecording(
                requestFocus = requestFocus,
                expectedStopGeneration = startGen,
                audioSource = MediaRecorder.AudioSource.VOICE_RECOGNITION,
                preferredDevice = preferred,
            )
            if (!started) return false
            val stillCurrent = synchronized(recordingLock) {
                if (captureTracker.stopGeneration != startGen || recordingState != RecordingState.RECORDING) {
                    false
                } else {
                    captureTracker.markDictationStarted()
                    true
                }
            }
            if (!stillCurrent) return false
            val active = readActualRoutedDevice(activeRecorder) ?: requested ?: catalog.defaultDevice()
            emitRouteState(InputRouteState(active, switching = false))
            return true
        }

        // Start on the phone mic immediately so zero opening speech is lost while a connected
        // Bluetooth headset negotiates (or while a disconnected saved device stays away).
        val started = startRecording(
            requestFocus = requestFocus,
            expectedStopGeneration = startGen,
            audioSource = MediaRecorder.AudioSource.VOICE_RECOGNITION,
            preferredDevice = findBuiltInMicInfo(),
        )
        if (!started) return false

        val phoneActive = readActualRoutedDevice(activeRecorder) ?: catalog.builtInDevice()
        if (requested != null && requested.kind == AudioInputDeviceKind.BLUETOOTH) {
            val ticket = synchronized(recordingLock) {
                if (captureTracker.stopGeneration != startGen || recordingState != RecordingState.RECORDING) {
                    null
                } else {
                    bluetoothSwitchInFlight = true
                    captureTracker.markDictationStarted()
                }
            } ?: return false
            emitRouteState(
                InputRouteState(phoneActive, switching = true, targetDevice = requested),
                force = true,
            )
            executorServiceSwitch.execute {
                executeSwitchToBluetooth(requested.id, requested, ticket.switchGen, ticket.stopGen)
            }
        } else {
            val stillCurrent = synchronized(recordingLock) {
                if (captureTracker.stopGeneration != startGen || recordingState != RecordingState.RECORDING) {
                    false
                } else {
                    captureTracker.markDictationStarted()
                    true
                }
            }
            if (!stillCurrent) return false
            emitRouteState(InputRouteState(phoneActive, switching = false), force = true)
        }
        return true
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    private fun executeSwitchToBluetooth(
        targetId: String,
        targetHint: AudioInputDevice?,
        expectedSwitchGen: Long,
        expectedStopGen: Long,
    ): InputRouteState {
        try {
            if (!isSwitchCurrent(expectedSwitchGen, expectedStopGen)) return currentRouteState()
            val catalog = AudioInputDeviceCatalog.fromAudioManager(audioManager)
            val resolvedTarget = catalog.findDevice(targetId) ?: targetHint
            val targetComm = findCommunicationAudioDeviceInfo(catalog.findCommunicationSystemId(targetId))
            val isOnBt = synchronized(routeLock) { routeOwner == CommunicationRouteOwner.DICTATION_BLUETOOTH }
            val hasLiveRecorder = synchronized(recordingLock) {
                recordingState == RecordingState.RECORDING && activeRecorder != null
            }
            if (targetComm == null) {
                if (captureTracker.needsPhoneRecorderBeforeBluetoothNegotiation(isOnBt, hasLiveRecorder)) {
                    return fallbackToPhoneMic(expectedSwitchGen, expectedStopGen, "connect_failed", resolvedTarget)
                }
                synchronized(recordingLock) {
                    if (captureTracker.switchGeneration == expectedSwitchGen) {
                        activeDictationTargetDevice = null
                    }
                }
                return currentRouteState(fallbackReason = "connect_failed", targetDevice = resolvedTarget)
                    .also { emitRouteState(it, force = true) }
            }

            val alreadyOnTarget = synchronized(routeLock) {
                routeOwner == CommunicationRouteOwner.DICTATION_BLUETOOTH &&
                    targetCommunicationDeviceId == targetComm.id
            }
            if (alreadyOnTarget && hasLiveRecorder) {
                val active = readActualRoutedDevice(activeRecorder) ?: resolvedTarget
                return InputRouteState(active, switching = false, targetDevice = resolvedTarget)
                    .also { emitRouteState(it, force = true) }
            }

            if (captureTracker.needsPhoneRecorderBeforeBluetoothNegotiation(isOnBt, hasLiveRecorder)) {
                // Ensure a live phone-mic recorder is running before BT negotiation — both when
                // moving off another BT headset and when an earlier superseded switch already
                // retired the previous AudioRecord during drain.
                if (!drainCurrentRecorderForSwitch(expectedSwitchGen, expectedStopGen)) {
                    releaseCommunicationRoute()
                    return currentRouteState()
                }
                releaseCommunicationRoute()
                val resumedPhone = tryStartDictationRecorder(
                    audioSource = MediaRecorder.AudioSource.VOICE_RECOGNITION,
                    preferredDevice = findBuiltInMicInfo(),
                    requestFocus = false,
                    expectedStopGeneration = expectedStopGen,
                ) || tryStartDictationRecorder(
                    audioSource = MediaRecorder.AudioSource.VOICE_RECOGNITION,
                    preferredDevice = null,
                    requestFocus = false,
                    expectedStopGeneration = expectedStopGen,
                )
                if (!resumedPhone) {
                    signalFatalDictationFailure(expectedSwitchGen, expectedStopGen)
                    return InputRouteState(activeDevice = null, switching = false)
                }
            } else {
                // Pin the running phone recorder to the built-in mic so speech keeps recording
                // from the phone while Bluetooth connects.
                findBuiltInMicInfo()?.let { builtIn ->
                    activeRecorder?.setPreferredDevice(builtIn)
                }
            }

            val connected = claimBluetoothCommunicationRoute(targetComm)
            if (!isSwitchCurrent(expectedSwitchGen, expectedStopGen)) {
                releaseCommunicationRoute()
                return currentRouteState()
            }
            if (!connected) {
                // Phone recorder stayed live throughout — zero lost speech.
                synchronized(recordingLock) {
                    if (captureTracker.switchGeneration == expectedSwitchGen) {
                        activeDictationTargetDevice = null
                    }
                }
                val actualPhone = readActualRoutedDevice(activeRecorder) ?: catalog.builtInDevice()
                return InputRouteState(
                    actualPhone,
                    switching = false,
                    fallbackReason = "connect_failed",
                    targetDevice = resolvedTarget,
                ).also { emitRouteState(it, force = true) }
            }

            if (!drainCurrentRecorderForSwitch(expectedSwitchGen, expectedStopGen)) {
                releaseCommunicationRoute()
                return currentRouteState()
            }

            val freshCatalog = AudioInputDeviceCatalog.fromAudioManager(audioManager)
            val targetStillConnected =
                findCommunicationAudioDeviceInfo(freshCatalog.findCommunicationSystemId(targetId)) != null &&
                    audioManager.communicationDevice?.id == targetComm.id
            if (!targetStillConnected) {
                return fallbackToPhoneMic(expectedSwitchGen, expectedStopGen, "disconnected", resolvedTarget)
            }

            val matchingBtInput = findInputAudioDeviceInfo(freshCatalog.findInputSystemId(targetId))
            val startedBt = tryStartDictationRecorder(
                audioSource = MediaRecorder.AudioSource.VOICE_COMMUNICATION,
                preferredDevice = matchingBtInput,
                requestFocus = false,
                expectedStopGeneration = expectedStopGen,
            )
            if (!startedBt) {
                if (!isSwitchCurrent(expectedSwitchGen, expectedStopGen)) {
                    releaseCommunicationRoute()
                    return currentRouteState()
                }
                return fallbackToPhoneMic(expectedSwitchGen, expectedStopGen, "connect_failed", resolvedTarget)
            }

            // Hand removal detection back to handleAudioDevicesChanged before the final check so a
            // disconnect right around settlement is caught by either the callback or this check.
            synchronized(recordingLock) {
                if (captureTracker.switchGeneration == expectedSwitchGen) bluetoothSwitchInFlight = false
            }
            if (!isSwitchCurrent(expectedSwitchGen, expectedStopGen)) {
                return currentRouteState()
            }
            val postStartCatalog = AudioInputDeviceCatalog.fromAudioManager(audioManager)
            val stillConnectedAfterStart =
                findCommunicationAudioDeviceInfo(postStartCatalog.findCommunicationSystemId(targetId)) != null &&
                    audioManager.communicationDevice?.id == targetComm.id
            if (!stillConnectedAfterStart) {
                return fallbackToPhoneMic(expectedSwitchGen, expectedStopGen, "disconnected", resolvedTarget)
            }
            if (!isSwitchCurrent(expectedSwitchGen, expectedStopGen)) {
                return currentRouteState()
            }

            // Report the actual routed device; if AudioFlinger has not populated routedDevice yet,
            // keep the previous verified device until OnRoutingChangedListener / first read confirms it.
            val actualRouted = readActualRoutedDevice(activeRecorder) ?: lastReportedRoute?.activeDevice
            return InputRouteState(actualRouted, switching = false, targetDevice = resolvedTarget)
                .also { emitRouteState(it, force = true) }
        } finally {
            synchronized(recordingLock) {
                if (captureTracker.switchGeneration == expectedSwitchGen) bluetoothSwitchInFlight = false
            }
        }
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    fun switchDictationInput(inputDeviceId: String?, onComplete: (InputRouteState) -> Unit) {
        val catalog = AudioInputDeviceCatalog.fromAudioManager(audioManager)
        val requested = inputDeviceId?.let { catalog.findDevice(it) }
        val ticket = synchronized(recordingLock) {
            activeDictationDeviceId = inputDeviceId
            activeDictationTargetDevice = requested
            captureTracker.beginSwitch(isDictationMode = captureMode == CaptureMode.DICTATION)
        }
        routeWaiter.cancelActive()

        if (!ticket.active) {
            bluetoothSwitchInFlight = false
            onComplete(currentRouteState())
            return
        }

        val isBluetoothTarget = (requested?.kind == AudioInputDeviceKind.BLUETOOTH) ||
            AudioInputDeviceCatalog.isBluetoothDeviceId(inputDeviceId)

        if (isBluetoothTarget) {
            synchronized(recordingLock) {
                if (captureTracker.switchGeneration == ticket.switchGen) bluetoothSwitchInFlight = true
            }
            val currentActual = readActualRoutedDevice(activeRecorder) ?: lastReportedRoute?.activeDevice
            emitRouteState(
                InputRouteState(currentActual, switching = true, targetDevice = requested),
                force = true,
            )
            executorServiceSwitch.execute {
                onComplete(executeSwitchToBluetooth(inputDeviceId!!, requested, ticket.switchGen, ticket.stopGen))
            }
            return
        }

        bluetoothSwitchInFlight = false
        executorServiceSwitch.execute {
            if (!isSwitchCurrent(ticket.switchGen, ticket.stopGen)) {
                onComplete(currentRouteState())
                return@execute
            }
            val freshCatalog = AudioInputDeviceCatalog.fromAudioManager(audioManager)
            val targetDevice = inputDeviceId?.let { freshCatalog.findDevice(it) }
            if (inputDeviceId != null && targetDevice == null) {
                onComplete(fallbackToPhoneMic(ticket.switchGen, ticket.stopGen, "disconnected"))
                return@execute
            }
            val onCommunicationRoute = synchronized(routeLock) { routeOwner != CommunicationRouteOwner.NONE }
            val liveRecorder = synchronized(recordingLock) {
                if (recordingState == RecordingState.RECORDING) activeRecorder else null
            }
            val desiredDevice = targetDevice ?: freshCatalog.defaultDevice()
            val currentActual = readActualRoutedDevice(liveRecorder)
            if (!onCommunicationRoute && liveRecorder != null && desiredDevice != null && currentActual?.id == desiredDevice.id) {
                // Already recording on the desired non-BT input in MODE_NORMAL; update the preferred
                // device hint in place without dropping frames via a stop/drain/restart cycle.
                val preferred = targetDevice?.let { findInputAudioDeviceInfo(freshCatalog.findInputSystemId(it.id)) }
                if (!liveRecorder.setPreferredDevice(preferred)) {
                    Log.w("AudioEngine", "setPreferredDevice returned false for deviceId=${preferred?.id}")
                }
                onComplete(
                    InputRouteState(currentActual, switching = false, targetDevice = targetDevice)
                        .also { emitRouteState(it, force = true) },
                )
                return@execute
            }
            if (!drainCurrentRecorderForSwitch(ticket.switchGen, ticket.stopGen)) {
                onComplete(currentRouteState())
                return@execute
            }
            releaseCommunicationRoute()
            val preferred = targetDevice?.let { findInputAudioDeviceInfo(freshCatalog.findInputSystemId(it.id)) }
            val started = tryStartDictationRecorder(
                audioSource = MediaRecorder.AudioSource.VOICE_RECOGNITION,
                preferredDevice = preferred,
                requestFocus = false,
                expectedStopGeneration = ticket.stopGen,
            )
            if (!started) {
                if (!isSwitchCurrent(ticket.switchGen, ticket.stopGen)) {
                    onComplete(currentRouteState())
                    return@execute
                }
                onComplete(fallbackToPhoneMic(ticket.switchGen, ticket.stopGen, "connect_failed", targetDevice))
                return@execute
            }
            val actual = readActualRoutedDevice(activeRecorder) ?: targetDevice ?: freshCatalog.defaultDevice()
            onComplete(
                InputRouteState(actual, switching = false, targetDevice = targetDevice)
                    .also { emitRouteState(it, force = true) },
            )
        }
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    fun startDictation(inputDeviceId: String? = null): Boolean {
        val state = synchronized(recordingLock) {
            isRecordingBeforePause = false
            recordingState
        }
        if (state == RecordingState.RECORDING) return true
        if (state == RecordingState.DRAINING) {
            stopRecordingImmediate()
        }
        captureMode = CaptureMode.DICTATION
        activeDictationDeviceId = inputDeviceId
        return startDictationForDevice(
            inputDeviceId = inputDeviceId,
            requestFocus = true,
            expectedStopGeneration = null,
        )
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    fun toggleRecording(value: Boolean): Boolean {
        val state = synchronized(recordingLock) {
            isRecordingBeforePause = false
            recordingState
        }
        if (value) {
            if (state == RecordingState.RECORDING) return true
            if (state == RecordingState.DRAINING) {
                stopRecordingImmediate()
            }
            activeDictationDeviceId = null
            activeDictationTargetDevice = null
            synchronized(recordingLock) { captureTracker.markConversationStarted() }
            captureMode = CaptureMode.CONVERSATION
            return startRecording()
        } else {
            stopRecordingImmediate()
            return false
        }
    }

    @SuppressLint("NewApi")
    fun playPCMData(data: ByteArray) {
        acquireAudioSessionIfNeeded()
        audioTrack.play()
        audioSampleQueue.add(data)
        playbackEvents += 1
        playbackQueuedBytes += data.size.toLong()
        Log.d(
            "AudioEngine",
            "playPCMData queued bytes=${data.size} queueSize=${audioSampleQueue.size} " +
                "head=${data.take(12).joinToString(" ") { byte -> "%02x".format(byte.toInt() and 0xff) }}"
        )
        flushBridgeStats("queue")
        if (!isPlaying) {
            playAudioFromSampleQueue()
        }
    }

    private fun playAudioFromSampleQueue() {
        executorServicePlayback.execute{
            isPlaying = true
            try {
                while (audioSampleQueue.isNotEmpty()){
                    val data = audioSampleQueue.poll()
                    if (data != null){
                        playSample(data)
                        val audioVolume = calculateRMSLevel(data)
                        onOutputVolumeCallback?.invoke(audioVolume)
                    }else{
                        break
                    }
                }
            }catch (e: Exception){
                Log.e("AudioEngine", "Error playing audio", e)
                e.printStackTrace()
            }finally {
                isPlaying = false
                onOutputVolumeCallback?.invoke(0.0F)
            }
        }
    }

    private fun playSample(data: ByteArray) {
        val written = audioTrack.write(data, 0, data.size)
        playbackWrites += 1
        playbackWriteBytes += written.coerceAtLeast(0).toLong()
        Log.d(
            "AudioEngine",
            "playSample wrote=$written requested=${data.size} playState=${audioTrack.playState} " +
                "queueSize=${audioSampleQueue.size}"
        )
        flushBridgeStats("write")
    }

    fun bypassVoiceProcessing(bypass: Boolean) {
        synchronized(recordingLock) {
            echoCanceler?.enabled = !bypass
            noiseSuppressor?.enabled = !bypass
        }
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    fun pauseRecordingAndPlayer() {
        synchronized(recordingLock) {
            isRecordingBeforePause = captureTracker.shouldResumeOnActivityPause(
                isRecordingState = recordingState == RecordingState.RECORDING,
                isDictationMode = captureMode == CaptureMode.DICTATION,
            )
        }
        stopRecordingImmediate(clearDictationDevice = false)
        if (captureMode == CaptureMode.DICTATION) {
            releaseCommunicationRoute()
        }
        audioTrack.pause()
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    fun resumeRecordingAndPlayer() {
        val (wasRecordingBeforePause, resumeGeneration) = synchronized(recordingLock) {
            val shouldResume = isRecordingBeforePause
            isRecordingBeforePause = false
            Pair(shouldResume, captureTracker.stopGeneration)
        }
        // Only take the session back if something was actually live when we backgrounded. The
        // activity lifecycle listener calls this on every onResume, so requesting
        // AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE unconditionally re-paused the user's music every
        // time the app came to the foreground — the exact symptom this change exists to remove.
        if (!wasRecordingBeforePause && !isPlaying) {
            return
        }
        if (wasRecordingBeforePause) {
            // Returning from music controls must not pause music the user explicitly resumed.
            val resumed = if (captureMode == CaptureMode.DICTATION) {
                startDictationForDevice(
                    inputDeviceId = activeDictationDeviceId,
                    requestFocus = false,
                    expectedStopGeneration = resumeGeneration,
                )
            } else {
                startRecording(
                    requestFocus = true,
                    expectedStopGeneration = resumeGeneration,
                )
            }
            if (!resumed) return
        } else {
            activateCommunicationRoute()
            if (!requestAudioFocus()) {
                handleAudioFocusBlocked()
                return
            }
        }
        if (captureMode == CaptureMode.CONVERSATION) audioTrack.play()
    }

    fun stopPlayback() {
        audioSampleQueue.clear()
        audioTrack.pause()
        audioTrack.flush()
        isPlaying = false
        onOutputVolumeCallback?.invoke(0.0F)
        Log.d("AudioEngine", "Playback stopped")
    }

    fun pausePlayback() {
        audioTrack.pause()
        Log.d("AudioEngine", "Playback paused")
    }

    @SuppressLint("NewApi")
    fun resumePlayback() {
        acquireAudioSessionIfNeeded()
        audioTrack.play()
        Log.d("AudioEngine", "Playback resumed")
    }

    @SuppressLint("NewApi")
    fun tearDown() {
        stopRecordingImmediate()
        audioTrack.stop()
        releaseCommunicationRoute()
        audioFocusRequest?.let { request ->
            audioManager.abandonAudioFocusRequest(request)
        }
        audioFocusRequest = null
        audioManager.unregisterAudioDeviceCallback(deviceCallback)
        audioManager.unregisterAudioRecordingCallback(recordingCallback)
        audioTrack.release()
        executorServiceSwitch.shutdownNow()
        executorServiceMicrophone.shutdownNow()
        executorServicePlayback.shutdownNow()
    }


    private fun calculateRMSLevel(buffer: ByteArray): Float {
        val epsilon = 1e-5f // To avoid log(0)

        // Convert ByteArray to FloatArray by treating each pair of bytes as a single 16-bit PCM sample
        val floatBuffer = FloatArray(buffer.size / 2)
        for (i in floatBuffer.indices) {
            // Combine two bytes into a 16-bit signed integer
            val sample = (buffer[i * 2].toInt() or (buffer[i * 2 + 1].toInt() shl 8)).toShort()
            // Normalize sample to -1.0 to 1.0 range for FloatArray
            floatBuffer[i] = sample / 32768.0f
        }

        // Calculate RMS value
        val rmsValue = kotlin.math.sqrt(floatBuffer.fold(0f) { acc, sample -> acc + sample * sample } / floatBuffer.size)

        // Convert to decibels
        val dbValue = 20 * kotlin.math.log10(maxOf(rmsValue, epsilon))

        // Normalize decibel value to 0-1 range
        // Assuming minimum audible is -80dB and maximum is 0dB
        val minDb = -80.0f
        val normalizedValue = maxOf(0.0f, minOf(1.0f, (dbValue - minDb) / kotlin.math.abs(minDb)))

        // Optional: Apply exponential factor to push smaller values down
        val expFactor = 2.0f // Adjust this value to change the curve
        val adjustedValue = normalizedValue.pow(expFactor)

        return adjustedValue
    }

}
