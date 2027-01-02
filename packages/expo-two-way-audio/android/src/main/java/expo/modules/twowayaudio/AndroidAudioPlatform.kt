package expo.modules.twowayaudio

import android.annotation.SuppressLint
import android.content.Context
import android.media.AudioAttributes
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioRecordingConfiguration
import android.media.AudioRouting
import android.media.AudioTrack
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.NoiseSuppressor
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import java.util.concurrent.Executor

private const val TAG = "AudioEngine"
private const val SAMPLE_RATE = 16000
private const val AUDIO_FORMAT = AudioFormat.ENCODING_PCM_16BIT
private const val CHANNEL_CONFIG = AudioFormat.CHANNEL_IN_MONO

@SuppressLint("NewApi")
internal class AndroidAudioPlatform(context: Context) : AudioPlatform {
    private val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
    private val mainHandler = Handler(Looper.getMainLooper())
    private val inlineExecutor = Executor { it.run() }
    private var listener: AudioPlatform.Listener? = null

    private val recordingCallback = object : AudioManager.AudioRecordingCallback() {
        override fun onRecordingConfigChanged(configs: MutableList<AudioRecordingConfiguration>) {
            for (config in configs) {
                listener?.onRecorderSilenced(config.clientAudioSessionId, config.isClientSilenced)
            }
        }
    }
    private val deviceCallback = object : AudioDeviceCallback() {
        override fun onAudioDevicesAdded(devices: Array<out AudioDeviceInfo>) {
            listener?.onInputDevicesChanged()
        }
        override fun onAudioDevicesRemoved(devices: Array<out AudioDeviceInfo>) {
            listener?.onInputDevicesChanged()
        }
    }

    override val player: AudioPlayer = AndroidAudioPlayer(audioManager.generateAudioSessionId())

    override val communicationDeviceId: Int?
        get() = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            audioManager.communicationDevice?.id
        } else {
            null
        }

    override fun start(listener: AudioPlatform.Listener) {
        this.listener = listener
        // Initialization must not interrupt music before a capture/playback operation owns a session.
        audioManager.registerAudioDeviceCallback(deviceCallback, mainHandler)
        audioManager.registerAudioRecordingCallback(recordingCallback, mainHandler)
    }

    override fun close() {
        audioManager.unregisterAudioDeviceCallback(deviceCallback)
        audioManager.unregisterAudioRecordingCallback(recordingCallback)
        listener = null
    }

    override fun runOnMain(action: () -> Unit) {
        mainHandler.post(action)
    }

    override fun readInputDevices(): AudioInputDeviceCatalog =
        AudioInputDeviceCatalog.fromAudioManager(audioManager)

    override fun createRecorder(config: RecorderConfig): AudioRecorder =
        AndroidAudioRecorder(config, mainHandler, ::findInput)

    override fun createFocusRequest(onLost: () -> Unit): FocusRequest =
        AndroidFocusRequest(audioManager, onLost)

    override fun routeVoice() {
        audioManager.mode = AudioManager.MODE_IN_COMMUNICATION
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
            if (selected == null || !selectCommunicationDevice(selected)) {
                audioManager.clearCommunicationDevice()
            }
        } else {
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

    override fun routeTo(communicationDeviceId: Int): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return false
        val device = audioManager.availableCommunicationDevices
            .firstOrNull { it.id == communicationDeviceId } ?: return false
        audioManager.mode = AudioManager.MODE_IN_COMMUNICATION
        return selectCommunicationDevice(device)
    }

    private fun selectCommunicationDevice(device: AudioDeviceInfo): Boolean = try {
        audioManager.setCommunicationDevice(device)
    } catch (_: IllegalArgumentException) {
        // The device disconnected between enumeration and selection.
        false
    }

    override fun resetRoute() {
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

    override fun observeCommunicationDevice(onChanged: (Int?) -> Unit): AutoCloseable {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return AutoCloseable {}
        val changes = AudioManager.OnCommunicationDeviceChangedListener { onChanged(it?.id) }
        audioManager.addOnCommunicationDeviceChangedListener(inlineExecutor, changes)
        return AutoCloseable { audioManager.removeOnCommunicationDeviceChangedListener(changes) }
    }

    private fun findInput(id: Int): AudioDeviceInfo? =
        audioManager.getDevices(AudioManager.GET_DEVICES_INPUTS).firstOrNull { it.id == id }
}

@SuppressLint("NewApi", "MissingPermission")
private class AndroidAudioRecorder(
    config: RecorderConfig,
    private val routeHandler: Handler,
    private val findInput: (Int) -> AudioDeviceInfo?,
) : AudioRecorder {
    private val record = AudioRecord(
        config.audioSource,
        SAMPLE_RATE,
        CHANNEL_CONFIG,
        AUDIO_FORMAT,
        AudioRecord.getMinBufferSize(SAMPLE_RATE, CHANNEL_CONFIG, AUDIO_FORMAT),
    )
    private var echoCanceler: AcousticEchoCanceler? = null
    private var noiseSuppressor: NoiseSuppressor? = null
    private var routeListener: AudioRouting.OnRoutingChangedListener? = null

    init {
        if (record.state != AudioRecord.STATE_INITIALIZED) {
            record.release()
            throw RuntimeException("Audio Record can't initialize!")
        }
        if (config.preferredInputId != null) preferInput(config.preferredInputId)
        if (config.voiceProcessing) {
            if (AcousticEchoCanceler.isAvailable()) {
                echoCanceler = AcousticEchoCanceler.create(record.audioSessionId)?.apply { enabled = true }
            }
            if (NoiseSuppressor.isAvailable()) {
                noiseSuppressor = NoiseSuppressor.create(record.audioSessionId)?.apply { enabled = true }
            }
        }
    }

    override val sessionId: Int get() = record.audioSessionId

    override val isSilenced: Boolean
        get() = record.activeRecordingConfiguration?.isClientSilenced ?: false

    override val routedDevice: RawAudioDevice?
        get() = record.routedDevice?.let { RawAudioDevice.from(it) }

    override fun preferInput(inputId: Int?) {
        if (!record.setPreferredDevice(inputId?.let(findInput))) {
            Log.w(TAG, "setPreferredDevice returned false for deviceId=$inputId")
        }
    }

    override fun start(onRouteChanged: (() -> Unit)?) {
        if (onRouteChanged != null) {
            routeListener = AudioRouting.OnRoutingChangedListener { onRouteChanged() }
                .also { record.addOnRoutingChangedListener(it, routeHandler) }
        }
        record.startRecording()
    }

    override fun read(buffer: ByteArray, blocking: Boolean): Int = record.read(
        buffer,
        0,
        buffer.size,
        if (blocking) AudioRecord.READ_BLOCKING else AudioRecord.READ_NON_BLOCKING,
    )

    override fun bypassVoiceProcessing(bypass: Boolean) {
        echoCanceler?.enabled = !bypass
        noiseSuppressor?.enabled = !bypass
    }

    override fun stop() {
        try {
            if (record.recordingState == AudioRecord.RECORDSTATE_RECORDING) record.stop()
        } catch (e: Exception) {
            Log.w(TAG, "Error stopping AudioRecord", e)
        }
    }

    override fun release() {
        stop()
        routeListener?.let { record.removeOnRoutingChangedListener(it) }
        routeListener = null
        record.release()
        echoCanceler?.release()
        noiseSuppressor?.release()
    }
}

private class AndroidAudioPlayer(sessionId: Int) : AudioPlayer {
    private val track = AudioTrack(
        AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
            .build(),
        AudioFormat.Builder()
            .setEncoding(AUDIO_FORMAT)
            .setSampleRate(SAMPLE_RATE)
            .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
            .build(),
        AudioTrack.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_OUT_MONO, AUDIO_FORMAT),
        AudioTrack.MODE_STREAM,
        sessionId,
    )

    override fun play() = track.play()
    override fun pause() = track.pause()
    override fun stop() = track.stop()
    override fun flush() = track.flush()
    override fun write(data: ByteArray): Int = track.write(data, 0, data.size)
    override fun release() = track.release()
}

@SuppressLint("NewApi")
private class AndroidFocusRequest(
    private val audioManager: AudioManager,
    onLost: () -> Unit,
) : FocusRequest {
    private val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE)
        .setAudioAttributes(
            AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build()
        )
        .setAcceptsDelayedFocusGain(true)
        .setOnAudioFocusChangeListener { change ->
            Log.d(TAG, "Audio focus changed: $change")
            if (change == AudioManager.AUDIOFOCUS_LOSS ||
                change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT
            ) {
                onLost()
            }
        }
        .build()

    override fun request(): Boolean {
        val result = audioManager.requestAudioFocus(request)
        if (result != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) {
            Log.w(TAG, "Audio focus request was not granted: $result")
        }
        return result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
    }

    override fun abandon() {
        audioManager.abandonAudioFocusRequest(request)
    }
}
