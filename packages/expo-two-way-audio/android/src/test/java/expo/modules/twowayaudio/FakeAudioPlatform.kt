package expo.modules.twowayaudio

import android.media.AudioDeviceInfo
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

internal val PHONE = RawAudioDevice(1, AudioDeviceInfo.TYPE_BUILTIN_MIC, "Pixel 8", "", isSource = true)
internal val WIRED = RawAudioDevice(2, AudioDeviceInfo.TYPE_WIRED_HEADSET, "Pixel 8", "", isSource = true)
internal val BUDS = RawAudioDevice(20, AudioDeviceInfo.TYPE_BLE_HEADSET, "Buds", "", isSource = false)
internal val BUDS_MIC = RawAudioDevice(40, AudioDeviceInfo.TYPE_BLE_HEADSET, "Buds", "", isSource = true)
internal val CANS = RawAudioDevice(21, AudioDeviceInfo.TYPE_BLUETOOTH_SCO, "Cans", "", isSource = false)
internal val CANS_MIC = RawAudioDevice(41, AudioDeviceInfo.TYPE_BLUETOOTH_SCO, "Cans", "", isSource = true)

internal enum class Route { NONE, VOICE, HEADSET }

/** In-memory phone. Headsets connect only when a test says so, like a real asynchronous link. */
internal class FakeAudioPlatform : AudioPlatform {
    val inputs = CopyOnWriteArrayList(listOf(PHONE, WIRED, BUDS_MIC, CANS_MIC))
    val headsets = CopyOnWriteArrayList(listOf(BUDS, CANS))
    val recorders = CopyOnWriteArrayList<FakeRecorder>()
    val focusRequests = CopyOnWriteArrayList<FakeFocusRequest>()

    /** Each runs once, at the named moment, so a test can interrupt the engine exactly there. */
    @Volatile var onNextDeviceList: (() -> Unit)? = null
    @Volatile var onNextRecorderStart: (() -> Unit)? = null
    @Volatile var onNextHeadsetClaim: (() -> Unit)? = null
    @Volatile var onNextHeadsetWaitEnd: (() -> Unit)? = null

    /** Returns true for a recorder Android should refuse to open. */
    @Volatile var refuses: (RecorderConfig) -> Boolean = { false }
    @Volatile var silenced = false
    @Volatile var deviceLists = 0
    @Volatile var route = Route.NONE
        private set
    @Volatile override var communicationDeviceId: Int? = null
        private set

    private val connectionRequests = LinkedBlockingQueue<Int>()
    private val observers = CopyOnWriteArrayList<(Int?) -> Unit>()
    private lateinit var listener: AudioPlatform.Listener

    override val player = object : AudioPlayer {
        override fun play() {}
        override fun pause() {}
        override fun stop() {}
        override fun flush() {}
        override fun write(data: ByteArray) = data.size
        override fun release() {}
    }

    val openRecorders get() = recorders.filter { it.isOpen }
    val hasPendingConnection get() = connectionRequests.isNotEmpty()

    fun awaitConnectionRequest(headset: RawAudioDevice) {
        val requested = connectionRequests.poll(5, TimeUnit.SECONDS)
        check(requested == headset.systemId) { "Expected a request for ${headset.systemId}, got $requested" }
    }

    /** A link that completes after the app let go of the route does not give the app the headset. */
    fun connect(headset: RawAudioDevice) {
        if (route == Route.HEADSET) communicationDeviceId = headset.systemId
        observers.forEach { it(headset.systemId) }
    }

    /** Android reports the headset, but its link is gone by the time the engine looks. */
    fun connectThenDrop(headset: RawAudioDevice) {
        observers.forEach { it(headset.systemId) }
    }

    fun unplug(vararg devices: RawAudioDevice) {
        inputs.removeAll(devices.toSet())
        headsets.removeAll(devices.toSet())
        if (devices.any { it.systemId == communicationDeviceId }) communicationDeviceId = null
        listener.onInputDevicesChanged()
    }

    override fun start(listener: AudioPlatform.Listener) {
        this.listener = listener
    }
    override fun close() {}
    override fun runOnMain(action: () -> Unit) = action()

    override fun readInputDevices(): AudioInputDeviceCatalog {
        deviceLists += 1
        onNextDeviceList?.let { action ->
            onNextDeviceList = null
            action()
        }
        return AudioInputDeviceCatalog.build(inputs.toList(), headsets.toList())
    }

    override fun createRecorder(config: RecorderConfig): AudioRecorder {
        if (refuses(config)) throw RuntimeException("Android refused the microphone")
        return FakeRecorder(this, config).also { recorders.add(it) }
    }

    override fun createFocusRequest(onLost: () -> Unit) = FakeFocusRequest().also { focusRequests.add(it) }

    override fun routeVoice() {
        route = Route.VOICE
        communicationDeviceId = null
    }

    override fun routeTo(communicationDeviceId: Int): Boolean {
        route = Route.HEADSET
        connectionRequests.add(communicationDeviceId)
        return true
    }

    override fun resetRoute() {
        route = Route.NONE
        communicationDeviceId = null
    }

    override fun observeCommunicationDevice(onChanged: (Int?) -> Unit): AutoCloseable {
        observers.add(onChanged)
        onNextHeadsetClaim?.let { action ->
            onNextHeadsetClaim = null
            action()
        }
        return AutoCloseable {
            observers.remove(onChanged)
            onNextHeadsetWaitEnd?.let { action ->
                onNextHeadsetWaitEnd = null
                action()
            }
        }
    }

    fun runRecorderStartHook() {
        onNextRecorderStart?.let { action ->
            onNextRecorderStart = null
            action()
        }
    }
}

internal class FakeFocusRequest : FocusRequest {
    @Volatile var isHeld = false
        private set

    override fun request(): Boolean {
        isHeld = true
        return true
    }

    override fun abandon() {
        isHeld = false
    }
}

internal class FakeRecorder(private val platform: FakeAudioPlatform, val config: RecorderConfig) : AudioRecorder {
    private val blocking = LinkedBlockingQueue<ByteArray>()
    private val buffered = LinkedBlockingQueue<ByteArray>()
    @Volatile private var started = false
    @Volatile private var stopped = false
    @Volatile var preferredInputId = config.preferredInputId
        private set

    val isOpen get() = started && !stopped
    val isClosed get() = stopped

    /** Audio the microphone thread receives while recording. */
    fun hear(text: String) = blocking.add(text.toByteArray())

    /** Audio still inside Android's buffer when the recorder stops. */
    fun holdInBuffer(text: String) = buffered.add(text.toByteArray())

    override val sessionId get() = System.identityHashCode(this)
    override val isSilenced get() = platform.silenced
    override val routedDevice: RawAudioDevice?
        get() = platform.inputs.firstOrNull { it.systemId == (preferredInputId ?: PHONE.systemId) }

    override fun preferInput(inputId: Int?) {
        preferredInputId = inputId
    }

    override fun start(onRouteChanged: (() -> Unit)?) {
        platform.runRecorderStartHook()
        check(platform.openRecorders.isEmpty()) { "Two microphones open at once" }
        started = true
    }

    override fun read(buffer: ByteArray, blocking: Boolean): Int {
        val audio = (if (blocking) this.blocking.take() else buffered.poll()) ?: return 0
        audio.copyInto(buffer)
        return audio.size
    }

    override fun bypassVoiceProcessing(bypass: Boolean) {}

    override fun stop() {
        if (stopped) return
        stopped = true
        blocking.add(ByteArray(0))
    }

    override fun release() = stop()
}
