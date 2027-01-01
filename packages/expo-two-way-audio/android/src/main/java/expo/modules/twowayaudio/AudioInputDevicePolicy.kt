package expo.modules.twowayaudio

import android.media.AudioDeviceInfo
import android.os.Build
import java.util.Locale

/**
 * Pure Android audio-input enumeration, deduplication, stable keying, route planning, and
 * Bluetooth sink resolution policy. Free of Android runtime calls (except the thin
 * [fromAudioDeviceInfo] adapter) so it runs identically on API 29-36 and in fast JVM unit tests.
 */
object AudioDeviceTypes {
    const val TYPE_WIRED_HEADSET = 3
    const val TYPE_BLUETOOTH_SCO = 7
    const val TYPE_USB_DEVICE = 11
    const val TYPE_USB_ACCESSORY = 12
    const val TYPE_BUILTIN_MIC = 15
    const val TYPE_USB_HEADSET = 22
    const val TYPE_BLE_HEADSET = 26
    // Android 17+ bidirectional LE Audio hearing aid / BLE headset type constant.
    const val TYPE_BLE_HEARING_AID = 33

    fun isBluetooth(type: Int): Boolean =
        type == TYPE_BLUETOOTH_SCO || type == TYPE_BLE_HEADSET || type == TYPE_BLE_HEARING_AID

    fun isBle(type: Int): Boolean =
        type == TYPE_BLE_HEADSET || type == TYPE_BLE_HEARING_AID

    fun isUsb(type: Int): Boolean =
        type == TYPE_USB_HEADSET || type == TYPE_USB_DEVICE || type == TYPE_USB_ACCESSORY

    fun isSupportedUserInput(type: Int): Boolean =
        type == TYPE_BUILTIN_MIC ||
            type == TYPE_WIRED_HEADSET ||
            isBluetooth(type) ||
            isUsb(type)
}

enum class AudioInputKind(val wireValue: String, val sortRank: Int) {
    BUILTIN("builtin", 0),
    BLUETOOTH("bluetooth", 1),
    USB("usb", 2),
    WIRED("wired", 3),
    OTHER("other", 4),
}

enum class AudioInputRouteFallbackReason(val wireValue: String) {
    DISCONNECTED("disconnected"),
    UNAVAILABLE("unavailable"),
    TIMEOUT("timeout"),
}

data class RawAudioDevice(
    val systemId: Int,
    val type: Int,
    val productName: String,
    val address: String,
    val isSource: Boolean = true,
    val isSink: Boolean = false,
)

data class ResolvedInputDevice(
    val id: String,
    val label: String,
    val kind: AudioInputKind,
    val rawType: Int,
    val systemId: Int,
    val address: String,
    val productName: String,
) {
    fun toWireMap(): Map<String, Any> = mapOf(
        "id" to id,
        "label" to label,
        "kind" to kind.wireValue,
    )
}

sealed class DictationRoutePlan {
    abstract val targetDevice: ResolvedInputDevice?
    abstract val useBluetoothCommunication: Boolean
    abstract val fallbackReason: AudioInputRouteFallbackReason?

    data object SystemDefault : DictationRoutePlan() {
        override val targetDevice: ResolvedInputDevice? = null
        override val useBluetoothCommunication: Boolean = false
        override val fallbackReason: AudioInputRouteFallbackReason? = null
    }

    data class DirectInput(val target: ResolvedInputDevice) : DictationRoutePlan() {
        override val targetDevice: ResolvedInputDevice = target
        override val useBluetoothCommunication: Boolean = false
        override val fallbackReason: AudioInputRouteFallbackReason? = null
    }

    data class BluetoothInput(val target: ResolvedInputDevice) : DictationRoutePlan() {
        override val targetDevice: ResolvedInputDevice = target
        override val useBluetoothCommunication: Boolean = true
        override val fallbackReason: AudioInputRouteFallbackReason? = null
    }

    data class FallbackToBuiltin(
        val target: ResolvedInputDevice?,
        val reason: AudioInputRouteFallbackReason,
    ) : DictationRoutePlan() {
        override val targetDevice: ResolvedInputDevice? = target
        override val useBluetoothCommunication: Boolean = false
        override val fallbackReason: AudioInputRouteFallbackReason = reason
    }
}

object AudioInputDevicePolicy {
    const val BUILTIN_DEVICE_ID = "android:builtin"
    const val BUILTIN_DEVICE_LABEL = "Phone microphone"
    const val BLUETOOTH_FALLBACK_LABEL = "Bluetooth headset"
    const val WIRED_FALLBACK_LABEL = "Wired headset"
    const val USB_FALLBACK_LABEL = "USB microphone"

    private val PLACEHOLDER_ADDRESSES = setOf(
        "00:00:00:00:00:00",
        "02:00:00:00:00:00",
        "FF:FF:FF:FF:FF:FF",
    )

    private val HEX_DIGITS = charArrayOf(
        '0', '1', '2', '3', '4', '5', '6', '7',
        '8', '9', 'a', 'b', 'c', 'd', 'e', 'f',
    )

    fun fromAudioDeviceInfo(device: AudioDeviceInfo): RawAudioDevice {
        val address = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            device.address ?: ""
        } else {
            ""
        }
        return RawAudioDevice(
            systemId = device.id,
            type = device.type,
            productName = device.productName?.toString().orEmpty(),
            address = address,
            isSource = device.isSource,
            isSink = device.isSink,
        )
    }

    fun normalizeAddress(address: String): String {
        val trimmed = address.trim().uppercase(Locale.ROOT)
        if (trimmed.isEmpty() || trimmed in PLACEHOLDER_ADDRESSES) {
            return ""
        }
        return trimmed
    }

    fun normalizeName(name: String): String =
        name.trim().replace(Regex("\\s+"), " ")

    fun informativeName(name: String, deviceModel: String): String {
        val cleaned = normalizeName(name)
        if (cleaned.isEmpty()) return ""
        val cleanedModel = normalizeName(deviceModel)
        if (cleanedModel.isNotEmpty() && cleaned.equals(cleanedModel, ignoreCase = true)) {
            return ""
        }
        return cleaned
    }

    fun encodeStableToken(value: String): String {
        val bytes = value.trim().lowercase(Locale.ROOT).toByteArray(Charsets.UTF_8)
        val out = StringBuilder(bytes.size)
        for (byte in bytes) {
            val unsigned = byte.toInt() and 0xFF
            val ch = unsigned.toChar()
            val safe =
                (ch in 'a'..'z') ||
                    (ch in '0'..'9') ||
                    ch == '.' ||
                    ch == '_' ||
                    ch == '-'
            if (safe) {
                out.append(ch)
            } else {
                out.append('%')
                out.append(HEX_DIGITS[unsigned ushr 4])
                out.append(HEX_DIGITS[unsigned and 0x0F])
            }
        }
        return out.toString()
    }

    /**
     * Filters raw Android input devices to user-facing microphones, collapses multi-capsule
     * built-in microphones into one `"Phone microphone"`, deduplicates dual-mode Bluetooth
     * (preferring LE Audio when a matching LE communication sink is available), and assigns
     * stable keys that never depend on ephemeral `AudioDeviceInfo.id`.
     */
    fun enumerateInputDevices(
        rawInputs: List<RawAudioDevice>,
        communicationSinks: List<RawAudioDevice> = emptyList(),
        deviceModel: String = "",
    ): List<ResolvedInputDevice> {
        val userInputs = rawInputs.filter {
            it.isSource && AudioDeviceTypes.isSupportedUserInput(it.type)
        }

        val resolved = mutableListOf<ResolvedInputDevice>()

        // 1. Collapse all built-in mic capsules (bottom/top/back) into one stable device.
        val builtinMics = userInputs.filter { it.type == AudioDeviceTypes.TYPE_BUILTIN_MIC }
        if (builtinMics.isNotEmpty()) {
            val primary = pickPrimaryBuiltinMic(builtinMics)
            resolved.add(
                ResolvedInputDevice(
                    id = BUILTIN_DEVICE_ID,
                    label = BUILTIN_DEVICE_LABEL,
                    kind = AudioInputKind.BUILTIN,
                    rawType = AudioDeviceTypes.TYPE_BUILTIN_MIC,
                    systemId = primary.systemId,
                    address = primary.address,
                    productName = primary.productName,
                ),
            )
        }

        // 2. Deduplicate dual-mode Bluetooth headsets (BLE + SCO).
        val btInputs = userInputs.filter { AudioDeviceTypes.isBluetooth(it.type) }
        for (cluster in clusterBluetoothInputs(btInputs)) {
            val chosen = choosePreferredBluetoothCandidate(cluster, communicationSinks)
            val label = cluster
                .asSequence()
                .map { normalizeName(it.productName) }
                .firstOrNull { it.isNotEmpty() }
                ?: BLUETOOTH_FALLBACK_LABEL
            val bestAddress = normalizeAddress(chosen.address).ifEmpty {
                cluster.asSequence()
                    .map { normalizeAddress(it.address) }
                    .firstOrNull { it.isNotEmpty() }
                    .orEmpty()
            }
            val normalizedName = normalizeName(label)
                .takeUnless { label == BLUETOOTH_FALLBACK_LABEL }
                .orEmpty()
            val baseKey = when {
                normalizedName.isNotEmpty() -> "android:bt:name:${encodeStableToken(normalizedName)}"
                bestAddress.isNotEmpty() -> "android:bt:addr:${encodeStableToken(bestAddress)}"
                else -> "android:bt:default"
            }
            resolved.add(
                ResolvedInputDevice(
                    id = baseKey,
                    label = label,
                    kind = AudioInputKind.BLUETOOTH,
                    rawType = chosen.type,
                    systemId = chosen.systemId,
                    address = bestAddress,
                    productName = normalizedName,
                ),
            )
        }

        // 3. Deduplicate USB inputs (USB_HEADSET + USB_DEVICE for the same hardware).
        val usbInputs = userInputs.filter { AudioDeviceTypes.isUsb(it.type) }
        for (cluster in clusterUsbInputs(usbInputs, deviceModel)) {
            val chosen = cluster.minByOrNull { usbTypePriority(it.type) } ?: cluster.first()
            val infoName = cluster
                .asSequence()
                .map { informativeName(it.productName, deviceModel) }
                .firstOrNull { it.isNotEmpty() }
                .orEmpty()
            val bestAddress = cluster
                .asSequence()
                .map { normalizeAddress(it.address) }
                .firstOrNull { it.isNotEmpty() }
                .orEmpty()
            val label = infoName.ifEmpty { USB_FALLBACK_LABEL }
            val baseKey = when {
                infoName.isNotEmpty() -> "android:usb:name:${encodeStableToken(infoName)}"
                bestAddress.isNotEmpty() -> "android:usb:addr:${encodeStableToken(bestAddress)}"
                else -> "android:usb:default"
            }
            resolved.add(
                ResolvedInputDevice(
                    id = baseKey,
                    label = label,
                    kind = AudioInputKind.USB,
                    rawType = chosen.type,
                    systemId = chosen.systemId,
                    address = bestAddress,
                    productName = infoName,
                ),
            )
        }

        // 4. Wired headsets.
        val wiredInputs = userInputs.filter { it.type == AudioDeviceTypes.TYPE_WIRED_HEADSET }
        if (wiredInputs.isNotEmpty()) {
            val primary = wiredInputs.first()
            val infoName = wiredInputs
                .asSequence()
                .map { informativeName(it.productName, deviceModel) }
                .firstOrNull { it.isNotEmpty() }
                .orEmpty()
            val label = infoName.ifEmpty { WIRED_FALLBACK_LABEL }
            resolved.add(
                ResolvedInputDevice(
                    id = "android:wired",
                    label = label,
                    kind = AudioInputKind.WIRED,
                    rawType = AudioDeviceTypes.TYPE_WIRED_HEADSET,
                    systemId = primary.systemId,
                    address = normalizeAddress(primary.address),
                    productName = infoName,
                ),
            )
        }

        val sorted = resolved.sortedWith(
            compareBy<ResolvedInputDevice>(
                { it.kind.sortRank },
                { it.label.lowercase(Locale.ROOT) },
                { it.id },
                { it.address },
                { it.systemId },
            ),
        )
        return disambiguateDuplicateIds(sorted)
    }

    /**
     * Resolves a preferred dictation device ID against the currently enumerated devices into an
     * explicit route plan.
     */
    fun planDictationRoute(
        preferredDeviceId: String?,
        enumeratedDevices: List<ResolvedInputDevice>,
    ): DictationRoutePlan {
        val normalizedId = preferredDeviceId?.takeIf { it.isNotBlank() }
            ?: return DictationRoutePlan.SystemDefault
        val match = enumeratedDevices.firstOrNull { it.id == normalizedId }
        if (match == null) {
            val builtin = enumeratedDevices.firstOrNull { it.id == BUILTIN_DEVICE_ID }
            return DictationRoutePlan.FallbackToBuiltin(
                target = builtin,
                reason = AudioInputRouteFallbackReason.UNAVAILABLE,
            )
        }
        return if (match.kind == AudioInputKind.BLUETOOTH) {
            DictationRoutePlan.BluetoothInput(match)
        } else {
            DictationRoutePlan.DirectInput(match)
        }
    }

    /**
     * Resolves a chosen Bluetooth input device to its matching sink in
     * `AudioManager.availableCommunicationDevices`. Never passes an input device directly into
     * `setCommunicationDevice()`. Works even when MAC addresses are redacted/blank or when
     * binaural LE Audio buds expose different left/right addresses, while refusing to misroute
     * to a different named headset.
     */
    fun resolveCommunicationSink(
        target: ResolvedInputDevice,
        communicationSinks: List<RawAudioDevice>,
    ): RawAudioDevice? {
        if (target.kind != AudioInputKind.BLUETOOTH) return null
        return resolveBluetoothSink(
            rawType = target.rawType,
            address = target.address,
            productName = target.productName,
            communicationSinks = communicationSinks,
        )
    }

    fun resolveBluetoothSink(
        rawType: Int,
        address: String,
        productName: String,
        communicationSinks: List<RawAudioDevice>,
    ): RawAudioDevice? {
        val btSinks = communicationSinks.filter { AudioDeviceTypes.isBluetooth(it.type) }
        if (btSinks.isEmpty()) return null

        val targetAddr = normalizeAddress(address)
        val targetName = normalizeName(productName).lowercase(Locale.ROOT)
        val targetIsBle = AudioDeviceTypes.isBle(rawType)

        // 1. Exact type + address
        if (targetAddr.isNotEmpty()) {
            btSinks.firstOrNull {
                it.type == rawType && normalizeAddress(it.address) == targetAddr
            }?.let { return it }
        }
        // 2. Exact type + productName
        if (targetName.isNotEmpty()) {
            btSinks.firstOrNull {
                it.type == rawType && normalizeName(it.productName).lowercase(Locale.ROOT) == targetName
            }?.let { return it }
        }
        // 3. Same BT family (BLE or SCO) + address
        val sameFamily = btSinks.filter { AudioDeviceTypes.isBle(it.type) == targetIsBle }
        if (targetAddr.isNotEmpty()) {
            sameFamily.firstOrNull {
                normalizeAddress(it.address) == targetAddr
            }?.let { return it }
        }
        // 4. Same BT family + productName (handles binaural LE Audio left/right address differences
        //    and Android 17 TYPE_BLE_HEARING_AID vs TYPE_BLE_HEADSET)
        if (targetName.isNotEmpty()) {
            sameFamily.firstOrNull {
                normalizeName(it.productName).lowercase(Locale.ROOT) == targetName
            }?.let { return it }
        }
        // 5. Any BT sink matching address
        if (targetAddr.isNotEmpty()) {
            btSinks.firstOrNull {
                normalizeAddress(it.address) == targetAddr
            }?.let { return it }
        }
        // 6. Any BT sink matching productName (handles SCO<->BLE cross-family pairing)
        if (targetName.isNotEmpty()) {
            btSinks.firstOrNull {
                normalizeName(it.productName).lowercase(Locale.ROOT) == targetName
            }?.let { return it }
        }
        // 7. Single compatible candidate in the same family when metadata is redacted on one side.
        if (sameFamily.size == 1) {
            val candidate = sameFamily.single()
            if (isCompatibleFallbackCandidate(rawType, targetAddr, targetName, candidate)) {
                return candidate
            }
        }
        // 8. Single compatible Bluetooth communication sink overall when metadata is redacted.
        if (btSinks.size == 1) {
            val candidate = btSinks.single()
            if (isCompatibleFallbackCandidate(rawType, targetAddr, targetName, candidate)) {
                return candidate
            }
        }
        return null
    }

    /**
     * Maps `AudioRecord.routedDevice` back to the stable [ResolvedInputDevice] from our
     * enumerated list so JS sees the verified active route with the same stable ID.
     */
    fun matchRoutedDevice(
        routed: RawAudioDevice?,
        enumerated: List<ResolvedInputDevice>,
        deviceModel: String = "",
    ): ResolvedInputDevice? {
        if (routed == null) return null

        enumerated.firstOrNull { it.systemId == routed.systemId }?.let { return it }

        if (routed.type == AudioDeviceTypes.TYPE_BUILTIN_MIC) {
            enumerated.firstOrNull { it.id == BUILTIN_DEVICE_ID }?.let { return it }
        }

        if (AudioDeviceTypes.isBluetooth(routed.type)) {
            val btDevices = enumerated.filter { it.kind == AudioInputKind.BLUETOOTH }
            val routedAddr = normalizeAddress(routed.address)
            val routedName = normalizeName(routed.productName).lowercase(Locale.ROOT)
            if (routedAddr.isNotEmpty()) {
                btDevices.firstOrNull { normalizeAddress(it.address) == routedAddr }?.let { return it }
            }
            if (routedName.isNotEmpty()) {
                btDevices.firstOrNull {
                    normalizeName(it.productName).lowercase(Locale.ROOT) == routedName
                }?.let { return it }
            }
            if (btDevices.size == 1) {
                val single = btDevices.single()
                val singleName = normalizeName(single.productName).lowercase(Locale.ROOT)
                if (!hasConflictingNames(routedName, singleName)) {
                    return single
                }
            }
        }

        if (routed.type == AudioDeviceTypes.TYPE_WIRED_HEADSET) {
            enumerated.firstOrNull { it.kind == AudioInputKind.WIRED }?.let { return it }
        }

        if (AudioDeviceTypes.isUsb(routed.type)) {
            val usbDevices = enumerated.filter { it.kind == AudioInputKind.USB }
            val routedAddr = normalizeAddress(routed.address)
            val routedName = informativeName(routed.productName, deviceModel).lowercase(Locale.ROOT)
            if (routedName.isNotEmpty()) {
                usbDevices.firstOrNull {
                    normalizeName(it.productName).lowercase(Locale.ROOT) == routedName
                }?.let { return it }
            }
            if (routedAddr.isNotEmpty()) {
                usbDevices.firstOrNull { normalizeAddress(it.address) == routedAddr }?.let { return it }
            }
            if (usbDevices.size == 1) {
                val single = usbDevices.single()
                val singleName = normalizeName(single.productName).lowercase(Locale.ROOT)
                if (!hasConflictingNames(routedName, singleName)) {
                    return single
                }
            }
        }

        return enumerateInputDevices(
            rawInputs = listOf(routed.copy(isSource = true)),
            deviceModel = deviceModel,
        ).firstOrNull()
    }

    /**
     * Detects whether a PCM-16LE buffer contains any non-zero sample. Real microphones always
     * produce a non-zero noise floor even in a quiet room; exact digital zeros across seconds of
     * capture indicate a broken Bluetooth LE Audio / SCO HAL input link.
     */
    fun hasNonZeroPcm16(buffer: ByteArray, length: Int = buffer.size): Boolean {
        val clamped = minOf(length, buffer.size)
        for (i in 0 until clamped) {
            if (buffer[i].toInt() != 0) {
                return true
            }
        }
        return false
    }

    private fun hasConflictingNames(a: String, b: String): Boolean =
        a.isNotEmpty() && b.isNotEmpty() && a != b

    private fun isCompatibleFallbackCandidate(
        targetRawType: Int,
        targetAddr: String,
        targetName: String,
        candidate: RawAudioDevice,
    ): Boolean {
        val candidateName = normalizeName(candidate.productName).lowercase(Locale.ROOT)
        if (hasConflictingNames(targetName, candidateName)) {
            return false
        }
        val candidateAddr = normalizeAddress(candidate.address)
        val bothNonBle = !AudioDeviceTypes.isBle(targetRawType) && !AudioDeviceTypes.isBle(candidate.type)
        if (bothNonBle && targetAddr.isNotEmpty() && candidateAddr.isNotEmpty() && targetAddr != candidateAddr) {
            return false
        }
        return true
    }

    private fun pickPrimaryBuiltinMic(mics: List<RawAudioDevice>): RawAudioDevice {
        return mics.firstOrNull { it.address.trim().equals("bottom", ignoreCase = true) }
            ?: mics.firstOrNull { it.address.contains("bottom", ignoreCase = true) }
            ?: mics.firstOrNull { it.address.trim().equals("primary", ignoreCase = true) }
            ?: mics.firstOrNull { it.address.isBlank() }
            ?: mics.first()
    }

    private fun clusterBluetoothInputs(inputs: List<RawAudioDevice>): List<List<RawAudioDevice>> {
        if (inputs.isEmpty()) return emptyList()
        val clusters = mutableListOf<MutableList<RawAudioDevice>>()
        for (device in inputs) {
            val addr = normalizeAddress(device.address)
            val name = normalizeName(device.productName).lowercase(Locale.ROOT)
            val matching = clusters.filter { cluster ->
                cluster.any { existing ->
                    val existingAddr = normalizeAddress(existing.address)
                    val existingName = normalizeName(existing.productName).lowercase(Locale.ROOT)
                    val sameAddress = addr.isNotEmpty() && addr == existingAddr
                    val conflictingScoAddresses =
                        !AudioDeviceTypes.isBle(device.type) &&
                            !AudioDeviceTypes.isBle(existing.type) &&
                            addr.isNotEmpty() &&
                            existingAddr.isNotEmpty() &&
                            addr != existingAddr
                    val sameName = name.isNotEmpty() && name == existingName && !conflictingScoAddresses
                    val unnamedDualModePair =
                        addr.isEmpty() &&
                            name.isEmpty() &&
                            existingAddr.isEmpty() &&
                            existingName.isEmpty() &&
                            AudioDeviceTypes.isBle(device.type) != AudioDeviceTypes.isBle(existing.type)
                    sameAddress || sameName || unnamedDualModePair
                }
            }
            if (matching.isEmpty()) {
                clusters.add(mutableListOf(device))
            } else {
                val primary = matching.first()
                primary.add(device)
                for (i in 1 until matching.size) {
                    primary.addAll(matching[i])
                    clusters.remove(matching[i])
                }
            }
        }
        return clusters
    }

    private fun choosePreferredBluetoothCandidate(
        cluster: List<RawAudioDevice>,
        communicationSinks: List<RawAudioDevice>,
    ): RawAudioDevice {
        val bleCandidates = cluster.filter { AudioDeviceTypes.isBle(it.type) }
        val scoCandidates = cluster.filter { it.type == AudioDeviceTypes.TYPE_BLUETOOTH_SCO }

        // Prefer LE Audio when a matching BLE communication sink is available.
        for (ble in bleCandidates) {
            val sink = resolveBluetoothSink(ble.type, ble.address, ble.productName, communicationSinks)
            if (sink != null && AudioDeviceTypes.isBle(sink.type)) {
                return ble
            }
        }

        // Fall back to SCO when present (e.g., API 29-30 or BLE without a matching BLE sink).
        for (sco in scoCandidates) {
            val sink = resolveBluetoothSink(sco.type, sco.address, sco.productName, communicationSinks)
            if (sink != null) {
                return sco
            }
        }
        if (scoCandidates.isNotEmpty()) {
            return scoCandidates.first()
        }
        return bleCandidates.firstOrNull() ?: cluster.first()
    }

    private fun clusterUsbInputs(
        inputs: List<RawAudioDevice>,
        deviceModel: String,
    ): List<List<RawAudioDevice>> {
        if (inputs.isEmpty()) return emptyList()
        val clusters = mutableListOf<MutableList<RawAudioDevice>>()
        for (device in inputs) {
            val name = informativeName(device.productName, deviceModel).lowercase(Locale.ROOT)
            val addr = normalizeAddress(device.address)
            val existingCluster = clusters.firstOrNull { cluster ->
                cluster.any { existing ->
                    val existingName = informativeName(existing.productName, deviceModel).lowercase(Locale.ROOT)
                    val existingAddr = normalizeAddress(existing.address)
                    (addr.isNotEmpty() && addr == existingAddr) ||
                        (name.isNotEmpty() && name == existingName) ||
                        (addr.isEmpty() && name.isEmpty() && existingAddr.isEmpty() && existingName.isEmpty())
                }
            }
            if (existingCluster != null) {
                existingCluster.add(device)
            } else {
                clusters.add(mutableListOf(device))
            }
        }
        return clusters
    }

    private fun usbTypePriority(type: Int): Int = when (type) {
        AudioDeviceTypes.TYPE_USB_HEADSET -> 0
        AudioDeviceTypes.TYPE_USB_DEVICE -> 1
        AudioDeviceTypes.TYPE_USB_ACCESSORY -> 2
        else -> 3
    }

    private fun disambiguateDuplicateIds(devices: List<ResolvedInputDevice>): List<ResolvedInputDevice> {
        val counts = mutableMapOf<String, Int>()
        return devices.map { device ->
            val seen = (counts[device.id] ?: 0) + 1
            counts[device.id] = seen
            if (seen == 1) device else device.copy(id = "${device.id}:$seen")
        }
    }
}
