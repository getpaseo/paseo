package expo.modules.twowayaudio

/**
 * The Android audio services the engine drives, one action per function. Deciding what to do and
 * in which order belongs to the engine.
 */
internal interface AudioPlatform {
    interface Listener {
        fun onInputDevicesChanged()
        fun onRecorderSilenced(sessionId: Int, silenced: Boolean)
    }

    val player: AudioPlayer

    /** The device Android currently uses for communication, including one chosen by another app. */
    val communicationDeviceId: Int?

    fun start(listener: Listener)
    fun close()
    fun runOnMain(action: () -> Unit)

    fun readInputDevices(): AudioInputDeviceCatalog

    /** Throws when Android refuses the microphone. */
    fun createRecorder(config: RecorderConfig): AudioRecorder
    fun createFocusRequest(onLost: () -> Unit): FocusRequest

    /** Enters communication mode on the best headset, or the speaker when there is none. */
    fun routeVoice()

    /** Enters communication mode on one device. Returns false when Android rejects it. */
    fun routeTo(communicationDeviceId: Int): Boolean
    fun resetRoute()
    fun observeCommunicationDevice(onChanged: (Int?) -> Unit): AutoCloseable
}

internal data class RecorderConfig(
    /** A `MediaRecorder.AudioSource` value. */
    val audioSource: Int,
    val preferredInputId: Int? = null,
    val voiceProcessing: Boolean = false,
)

internal interface AudioRecorder {
    val sessionId: Int
    val isSilenced: Boolean
    val routedDevice: RawAudioDevice?

    fun preferInput(inputId: Int?)
    fun start(onRouteChanged: (() -> Unit)?)
    fun read(buffer: ByteArray, blocking: Boolean): Int
    fun bypassVoiceProcessing(bypass: Boolean)

    /** Ends capture and unblocks [read]. Safe to call more than once. */
    fun stop()
    fun release()
}

internal interface AudioPlayer {
    fun play()
    fun pause()
    fun stop()
    fun flush()
    fun write(data: ByteArray): Int
    fun release()
}

internal interface FocusRequest {
    fun request(): Boolean
    fun abandon()
}
