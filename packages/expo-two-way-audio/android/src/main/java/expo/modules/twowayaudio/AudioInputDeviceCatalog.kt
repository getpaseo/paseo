package expo.modules.twowayaudio

import android.annotation.SuppressLint
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import java.util.Locale

enum class AudioInputDeviceKind(val wireValue: String) {
    BUILTIN("builtin"),
    BLUETOOTH("bluetooth"),
    WIRED("wired"),
    USB("usb"),
}

data class AudioInputDevice(
    val id: String,
    /** Hardware display name when meaningful, or empty string for generic built-in/wired/unnamed devices. */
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
    val isBluetoothLe: Boolean get() = type == AudioDeviceInfo.TYPE_BLE_HEADSET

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
 * - Built-in capsules collapse to one built-in entry (`android:builtin`).
 * - Bluetooth headsets are listed from communication devices with a mic (API 31+); dual-mode
 *   headsets (BLE Audio + Classic SCO) merge into one entry preferring LE Audio for both
 *   communication routing and input selection.
 * - Saved IDs derive only from stable intrinsic device attributes — never positional `:2`/`:3`
 *   suffixes that would shift when another device disconnects.
 * - System default matches `MODE_NORMAL` + `VOICE_RECOGNITION` (USB > wired > built-in, never BT).
 */
class AudioInputDeviceCatalog private constructor(
    val devices: List<AudioInputDevice>,
    private val inputSystemIds: Map<String, Int>,
    private val communicationDevices: Map<String, RawAudioDevice>,
) {
    fun findDevice(id: String): AudioInputDevice? = devices.firstOrNull { it.id == id }

    fun findInputSystemId(id: String): Int? = inputSystemIds[id]

    fun findCommunicationDevice(id: String): RawAudioDevice? = communicationDevices[id]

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
        private const val USB_ID_PREFIX = "android:usb"
        private const val GENERIC_USB_NAME = "USB microphone"
        private const val BT_ID_PREFIX = "android:bt:"
        private val NON_ALNUM_REGEX = Regex("[^a-z0-9]+")

        fun isBluetoothDeviceId(id: String?): Boolean = id?.startsWith(BT_ID_PREFIX) == true

        fun fallbackDeviceForId(deviceId: String): AudioInputDevice {
            val kind = when {
                deviceId.startsWith(BT_ID_PREFIX) -> AudioInputDeviceKind.BLUETOOTH
                deviceId == WIRED_ID -> AudioInputDeviceKind.WIRED
                deviceId == USB_ID_PREFIX || deviceId.startsWith("$USB_ID_PREFIX:") -> AudioInputDeviceKind.USB
                else -> AudioInputDeviceKind.BUILTIN
            }
            return AudioInputDevice(id = deviceId, name = "", kind = kind, isDefault = false)
        }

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
            val communicationById = LinkedHashMap<String, RawAudioDevice>()

            for (raw in inputs) {
                if (!raw.isSource) continue
                val classified = classifyInputDevice(raw) ?: continue
                val existing = byId[classified.id]
                if (existing == null || classified.priority > existing.priority) {
                    byId[classified.id] = classified
                    inputIds[classified.id] = raw.systemId
                }
            }

            // Record the highest-priority matching BT input (preferring BLE Audio over SCO).
            val btInputById = HashMap<String, ClassifiedDevice>()
            for (raw in inputs) {
                if (!raw.isSource) continue
                val classified = classifyBluetoothDevice(raw) ?: continue
                val prev = btInputById[classified.id]
                if (prev == null || classified.priority > prev.priority) {
                    btInputById[classified.id] = classified
                }
            }

            for (raw in commDevices) {
                val classified = classifyBluetoothDevice(raw) ?: continue
                val existing = byId[classified.id]
                if (existing == null || classified.priority > existing.priority) {
                    byId[classified.id] = classified
                    communicationById[classified.id] = raw
                }
                btInputById[classified.id]?.let { inputIds[classified.id] = it.systemId }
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
                communicationDevices = communicationById,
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
                name = "",
                kind = AudioInputDeviceKind.BUILTIN,
                priority = 1,
                systemId = raw.systemId,
            )
            AudioDeviceInfo.TYPE_WIRED_HEADSET -> ClassifiedDevice(
                id = WIRED_ID,
                name = "",
                kind = AudioInputDeviceKind.WIRED,
                priority = 1,
                systemId = raw.systemId,
            )
            AudioDeviceInfo.TYPE_USB_HEADSET,
            AudioDeviceInfo.TYPE_USB_DEVICE,
            AudioDeviceInfo.TYPE_USB_ACCESSORY -> {
                val cleanName = raw.productName.trim()
                // A generic product name is no name. The app then shows its own translated label.
                val name = if (cleanName.equals(GENERIC_USB_NAME, ignoreCase = true)) "" else cleanName
                val key = stableSlug(raw.productName) ?: stableSlug(raw.address)
                val id = if (key != null) "$USB_ID_PREFIX:$key" else USB_ID_PREFIX
                val priority = when (raw.type) {
                    AudioDeviceInfo.TYPE_USB_HEADSET -> 3
                    AudioDeviceInfo.TYPE_USB_DEVICE -> 2
                    else -> 1
                }
                ClassifiedDevice(
                    id = id,
                    name = name,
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
            val cleanName = raw.productName.trim()
            val key = stableSlug(raw.productName) ?: stableAddressSlug(raw.address) ?: "headset"
            return ClassifiedDevice(
                id = "$BT_ID_PREFIX$key",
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
