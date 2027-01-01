package expo.modules.twowayaudio

import android.annotation.SuppressLint
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import java.util.Locale
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

enum class AudioInputDeviceKind(val wireValue: String) {
    BUILTIN("builtin"),
    BLUETOOTH("bluetooth"),
    WIRED("wired"),
    USB("usb"),
}

data class AudioInputDevice(
    val id: String,
    val name: String,
    val kind: AudioInputDeviceKind,
    val isDefault: Boolean = false,
) {
    fun toMap(): Map<String, Any> = mapOf(
        "id" to id,
        "name" to name,
        "kind" to kind.wireValue,
        "isDefault" to isDefault,
    )
}

data class RawAudioDevice(
    val systemId: Int,
    val type: Int,
    val productName: String,
    val address: String,
    val isSource: Boolean,
) {
    companion object {
        @SuppressLint("NewApi")
        fun from(info: AudioDeviceInfo): RawAudioDevice = RawAudioDevice(
            systemId = info.id,
            type = info.type,
            productName = info.productName?.toString().orEmpty(),
            address = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) info.address.orEmpty() else "",
            isSource = info.isSource,
        )
    }
}

/**
 * Pure, deterministic snapshot of user-facing Android audio inputs.
 *
 * Rules:
 * - Built-in capsules collapse to one "Phone microphone" (`android:builtin`).
 * - Bluetooth headsets are listed from communication devices with a mic (API 31+); dual-mode
 *   headsets (BLE Audio + Classic SCO) merge into one entry preferring LE Audio.
 * - Saved IDs derive only from stable intrinsic device attributes — never positional `:2`/`:3`
 *   suffixes that would shift when another device disconnects.
 * - System default matches `MODE_NORMAL` + `VOICE_RECOGNITION` (USB > wired > built-in, never BT).
 */
class AudioInputDeviceCatalog private constructor(
    val devices: List<AudioInputDevice>,
    private val inputSystemIds: Map<String, Int>,
    private val commSystemIds: Map<String, Int>,
) {
    fun findDevice(id: String): AudioInputDevice? = devices.firstOrNull { it.id == id }

    fun findInputSystemId(id: String): Int? = inputSystemIds[id]

    fun findCommunicationSystemId(id: String): Int? = commSystemIds[id]

    fun defaultDevice(): AudioInputDevice? = devices.firstOrNull { it.isDefault } ?: devices.firstOrNull()

    fun builtInDevice(): AudioInputDevice? = findDevice(BUILTIN_ID)

    fun resolveRoutedDevice(raw: RawAudioDevice?): AudioInputDevice? {
        if (raw == null) return null
        val entry = classifyDevice(raw) ?: return null
        return findDevice(entry.id) ?: AudioInputDevice(
            id = entry.id,
            name = entry.name,
            kind = entry.kind,
            isDefault = false,
        )
    }

    private data class ClassifiedDevice(
        val id: String,
        val name: String,
        val kind: AudioInputDeviceKind,
        val priority: Int,
        val systemId: Int,
    )

    companion object {
        const val BUILTIN_ID = "android:builtin"
        const val WIRED_ID = "android:wired"

        private const val PHONE_MIC_NAME = "Phone microphone"
        private const val WIRED_HEADSET_NAME = "Wired headset"
        private const val USB_MIC_NAME = "USB microphone"
        private const val BLUETOOTH_HEADSET_NAME = "Bluetooth headset"
        private val NON_ALNUM_REGEX = Regex("[^a-z0-9]+")

        @SuppressLint("NewApi")
        fun fromAudioManager(audioManager: AudioManager): AudioInputDeviceCatalog {
            val inputs = audioManager.getDevices(AudioManager.GET_DEVICES_INPUTS)
                .map { RawAudioDevice.from(it) }
            val commDevices = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                audioManager.availableCommunicationDevices.map { RawAudioDevice.from(it) }
            } else {
                emptyList()
            }
            return build(inputs = inputs, commDevices = commDevices)
        }

        fun build(
            inputs: List<RawAudioDevice>,
            commDevices: List<RawAudioDevice>,
        ): AudioInputDeviceCatalog {
            val byId = LinkedHashMap<String, ClassifiedDevice>()
            val inputIds = LinkedHashMap<String, Int>()
            val commIds = LinkedHashMap<String, Int>()

            for (raw in inputs) {
                if (!raw.isSource) continue
                val classified = classifyInputDevice(raw) ?: continue
                val existing = byId[classified.id]
                if (existing == null || classified.priority > existing.priority) {
                    byId[classified.id] = classified
                    inputIds[classified.id] = raw.systemId
                }
            }

            // Record clear matching BT input IDs if present in GET_DEVICES_INPUTS.
            val btInputById = HashMap<String, Int>()
            for (raw in inputs) {
                if (!raw.isSource) continue
                val classified = classifyBluetoothDevice(raw) ?: continue
                val prev = btInputById[classified.id]
                if (prev == null || classified.priority > 0) {
                    btInputById[classified.id] = raw.systemId
                }
            }

            for (raw in commDevices) {
                val classified = classifyBluetoothDevice(raw) ?: continue
                val existing = byId[classified.id]
                if (existing == null || classified.priority > existing.priority) {
                    byId[classified.id] = classified
                    commIds[classified.id] = raw.systemId
                }
                btInputById[classified.id]?.let { inputIds[classified.id] = it }
            }

            val defaultId = byId.values.firstOrNull { it.kind == AudioInputDeviceKind.USB }?.id
                ?: byId.values.firstOrNull { it.kind == AudioInputDeviceKind.WIRED }?.id
                ?: byId[BUILTIN_ID]?.id

            val ordered = byId.values
                .sortedWith(compareBy<ClassifiedDevice>({ kindOrder(it.kind) }, { it.name.lowercase(Locale.ROOT) }))
                .map {
                    AudioInputDevice(
                        id = it.id,
                        name = it.name,
                        kind = it.kind,
                        isDefault = it.id == defaultId,
                    )
                }

            return AudioInputDeviceCatalog(
                devices = ordered,
                inputSystemIds = inputIds,
                commSystemIds = commIds,
            )
        }

        private fun kindOrder(kind: AudioInputDeviceKind): Int = when (kind) {
            AudioInputDeviceKind.BUILTIN -> 0
            AudioInputDeviceKind.BLUETOOTH -> 1
            AudioInputDeviceKind.WIRED -> 2
            AudioInputDeviceKind.USB -> 3
        }

        private fun classifyDevice(raw: RawAudioDevice): ClassifiedDevice? =
            classifyInputDevice(raw) ?: classifyBluetoothDevice(raw)

        private fun classifyInputDevice(raw: RawAudioDevice): ClassifiedDevice? = when (raw.type) {
            AudioDeviceInfo.TYPE_BUILTIN_MIC -> ClassifiedDevice(
                id = BUILTIN_ID,
                name = PHONE_MIC_NAME,
                kind = AudioInputDeviceKind.BUILTIN,
                priority = 1,
                systemId = raw.systemId,
            )
            AudioDeviceInfo.TYPE_WIRED_HEADSET -> ClassifiedDevice(
                id = WIRED_ID,
                name = WIRED_HEADSET_NAME,
                kind = AudioInputDeviceKind.WIRED,
                priority = 1,
                systemId = raw.systemId,
            )
            AudioDeviceInfo.TYPE_USB_HEADSET,
            AudioDeviceInfo.TYPE_USB_DEVICE,
            AudioDeviceInfo.TYPE_USB_ACCESSORY -> {
                val cleanName = raw.productName.trim().ifEmpty { USB_MIC_NAME }
                val key = stableSlug(raw.productName) ?: stableSlug(raw.address)
                val id = if (key != null) "android:usb:$key" else "android:usb"
                val priority = when (raw.type) {
                    AudioDeviceInfo.TYPE_USB_HEADSET -> 3
                    AudioDeviceInfo.TYPE_USB_DEVICE -> 2
                    else -> 1
                }
                ClassifiedDevice(
                    id = id,
                    name = cleanName,
                    kind = AudioInputDeviceKind.USB,
                    priority = priority,
                    systemId = raw.systemId,
                )
            }
            else -> null
        }

        private fun classifyBluetoothDevice(raw: RawAudioDevice): ClassifiedDevice? {
            val priority = when (raw.type) {
                AudioDeviceInfo.TYPE_BLE_HEADSET -> 2
                AudioDeviceInfo.TYPE_BLUETOOTH_SCO -> 1
                else -> return null
            }
            val cleanName = raw.productName.trim().ifEmpty { BLUETOOTH_HEADSET_NAME }
            val key = stableSlug(raw.productName) ?: stableAddressSlug(raw.address) ?: "headset"
            return ClassifiedDevice(
                id = "android:bt:$key",
                name = cleanName,
                kind = AudioInputDeviceKind.BLUETOOTH,
                priority = priority,
                systemId = raw.systemId,
            )
        }

        private fun stableSlug(raw: String): String? {
            val slug = raw.trim()
                .lowercase(Locale.ROOT)
                .replace(NON_ALNUM_REGEX, "-")
                .trim('-')
            return slug.ifEmpty { null }
        }

        private fun stableAddressSlug(raw: String): String? {
            val trimmed = raw.trim().lowercase(Locale.ROOT)
            if (trimmed.isEmpty() || trimmed == "00:00:00:00:00:00") return null
            return stableSlug(trimmed)
        }
    }
}

/**
 * Coordinates cancellation of an in-flight communication-route wait without nesting locks.
 * Cancelling marks the attempt aborted and immediately releases its latch.
 */
class CommunicationRouteWaiter {
    private class Attempt {
        val cancelled = AtomicBoolean(false)
        val latch = CountDownLatch(1)

        fun signalReady() {
            latch.countDown()
        }

        fun cancel() {
            cancelled.set(true)
            latch.countDown()
        }
    }

    private val current = AtomicReference<Attempt?>(null)

    fun beginAttempt(): AtomicBoolean {
        val next = Attempt()
        current.getAndSet(next)?.cancel()
        return next.cancelled
    }

    fun signalReady(cancelled: AtomicBoolean) {
        val attempt = current.get() ?: return
        if (attempt.cancelled === cancelled) {
            attempt.signalReady()
        }
    }

    fun await(cancelled: AtomicBoolean, timeoutMs: Long): Boolean {
        if (cancelled.get()) return false
        val attempt = current.get() ?: return false
        if (attempt.cancelled !== cancelled) return false
        return try {
            attempt.latch.await(timeoutMs, TimeUnit.MILLISECONDS) && !cancelled.get()
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            false
        }
    }

    fun finishAttempt(cancelled: AtomicBoolean) {
        val attempt = current.get() ?: return
        if (attempt.cancelled === cancelled) {
            current.compareAndSet(attempt, null)
        }
    }

    fun cancelActive() {
        current.getAndSet(null)?.cancel()
    }
}
