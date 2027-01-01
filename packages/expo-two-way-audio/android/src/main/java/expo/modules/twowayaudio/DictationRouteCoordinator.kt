package expo.modules.twowayaudio

enum class CommunicationRouteOwner {
    NONE,
    CONVERSATION,
    DICTATION,
}

data class SelectTransition(
    val normalizedId: String?,
    val routeGeneration: Long,
    val shouldHandoff: Boolean,
)

data class StartTransition(
    val routeGeneration: Long,
    val isAsyncBluetooth: Boolean,
)

/**
 * Pure, thread-safe state coordinator for Android dictation input routing.
 *
 * Owns preferred vs active device tracking, generation-based cancellation of overlapping
 * switches, single-fallback suppression (preventing Bluetooth <-> built-in flapping), and
 * communication-route ownership isolation between Dictation and Voice Mode (CONVERSATION).
 *
 * Free of Android framework calls so all concurrency/transition invariants run in JVM tests.
 */
class DictationRouteCoordinator {
    private val lock = Any()

    private var _preferredDeviceId: String? = null
    private var _activeDevice: ResolvedInputDevice? = null
    private var _isSwitching: Boolean = false
    private var _routeGeneration: Long = 0L
    private var _fallbackUsed: Boolean = false
    private var _communicationRouteOwner: CommunicationRouteOwner = CommunicationRouteOwner.NONE
    private var _dictationRouteOwnerGeneration: Long = 0L

    val preferredDeviceId: String?
        get() = synchronized(lock) { _preferredDeviceId }

    val activeDevice: ResolvedInputDevice?
        get() = synchronized(lock) { _activeDevice }

    val isSwitching: Boolean
        get() = synchronized(lock) { _isSwitching }

    val routeGeneration: Long
        get() = synchronized(lock) { _routeGeneration }

    val fallbackUsed: Boolean
        get() = synchronized(lock) { _fallbackUsed }

    val communicationRouteOwner: CommunicationRouteOwner
        get() = synchronized(lock) { _communicationRouteOwner }

    fun restorePreferredDevice(deviceId: String?) {
        synchronized(lock) {
            _preferredDeviceId = deviceId?.takeIf { it.isNotBlank() }
        }
    }

    fun selectPreferredDevice(deviceId: String?, isLiveDictation: Boolean): SelectTransition =
        synchronized(lock) {
            val normalizedId = deviceId?.takeIf { it.isNotBlank() }
            _preferredDeviceId = normalizedId
            _fallbackUsed = false
            val nextGen = ++_routeGeneration
            if (isLiveDictation) {
                _isSwitching = true
            }
            SelectTransition(
                normalizedId = normalizedId,
                routeGeneration = nextGen,
                shouldHandoff = isLiveDictation,
            )
        }

    fun beginDictationSession(plan: DictationRoutePlan): StartTransition =
        synchronized(lock) {
            _fallbackUsed = plan.fallbackReason != null
            val nextGen = ++_routeGeneration
            val isAsyncBt = plan is DictationRoutePlan.BluetoothInput
            _isSwitching = isAsyncBt
            if (isAsyncBt) {
                _activeDevice = null
            }
            StartTransition(
                routeGeneration = nextGen,
                isAsyncBluetooth = isAsyncBt,
            )
        }

    fun isCurrentGeneration(expectedGeneration: Long): Boolean =
        synchronized(lock) { _routeGeneration == expectedGeneration }

    fun completeRoute(expectedGeneration: Long, verifiedDevice: ResolvedInputDevice?): Boolean =
        synchronized(lock) {
            if (_routeGeneration != expectedGeneration) return false
            _activeDevice = verifiedDevice
            _isSwitching = false
            true
        }

    fun updateVerifiedActiveDevice(verifiedDevice: ResolvedInputDevice): Boolean =
        synchronized(lock) {
            if (_activeDevice?.id == verifiedDevice.id) {
                false
            } else {
                _activeDevice = verifiedDevice
                true
            }
        }

    fun markFallbackUsed() {
        synchronized(lock) {
            _fallbackUsed = true
        }
    }

    /**
     * Grants a single automatic fallback generation for [expectedGeneration], returning the
     * newly minted route generation or `null` if [expectedGeneration] is stale or a fallback
     * has already been triggered for the current selection.
     */
    fun requestAutomaticFallback(expectedGeneration: Long): Long? =
        synchronized(lock) {
            if (_fallbackUsed) return null
            if (_routeGeneration != expectedGeneration) return null
            _fallbackUsed = true
            _isSwitching = true
            ++_routeGeneration
        }

    /**
     * Evaluates whether removing devices from Android's live input list requires falling back
     * to the built-in phone microphone. Returns the current route generation to hand to
     * [requestAutomaticFallback], or `null` when no fallback is warranted.
     */
    fun evaluateDeviceDisconnect(
        currentDevices: List<ResolvedInputDevice>,
        isDictationActive: Boolean,
        isSwitchingState: Boolean,
    ): Long? = synchronized(lock) {
        if (!isDictationActive || _fallbackUsed) return null
        val preferredId = _preferredDeviceId ?: return null
        if (preferredId == AudioInputDevicePolicy.BUILTIN_DEVICE_ID) return null

        val active = _activeDevice
        if (isSwitchingState) {
            val preferredStillPresent = currentDevices.any { it.id == preferredId }
            return if (!preferredStillPresent) _routeGeneration else null
        }

        if (active == null || active.kind == AudioInputKind.BUILTIN) return null
        val activeStillPresent = currentDevices.any { it.id == active.id }
        return if (!activeStillPresent) _routeGeneration else null
    }

    fun invalidateActiveRoute(): Long =
        synchronized(lock) { ++_routeGeneration }

    /**
     * Clears active session state while keeping [preferredDeviceId] intact across stops and
     * Activity pause/resume cycles. Returns `true` if there was active or switching state.
     */
    fun clearActiveSession(): Boolean =
        synchronized(lock) {
            val hadSession = _activeDevice != null || _isSwitching
            _activeDevice = null
            _isSwitching = false
            hadSession
        }

    fun claimDictationCommunicationRoute(routeGeneration: Long) {
        synchronized(lock) {
            _communicationRouteOwner = CommunicationRouteOwner.DICTATION
            _dictationRouteOwnerGeneration = routeGeneration
        }
    }

    fun claimConversationCommunicationRoute() {
        synchronized(lock) {
            _communicationRouteOwner = CommunicationRouteOwner.CONVERSATION
            _dictationRouteOwnerGeneration = 0L
        }
    }

    /**
     * Releases communication-route ownership only when [routeGeneration] still owns the
     * dictation communication route. Prevents a cancelled dictation handoff from clobbering
     * Voice Mode or a newer dictation generation's route.
     */
    fun releaseDictationCommunicationRouteIfOwned(routeGeneration: Long): Boolean =
        synchronized(lock) {
            if (
                _communicationRouteOwner == CommunicationRouteOwner.DICTATION &&
                _dictationRouteOwnerGeneration == routeGeneration
            ) {
                _communicationRouteOwner = CommunicationRouteOwner.NONE
                _dictationRouteOwnerGeneration = 0L
                true
            } else {
                false
            }
        }

    fun releaseDictationCommunicationRouteIfAny(): Boolean =
        synchronized(lock) {
            if (_communicationRouteOwner == CommunicationRouteOwner.DICTATION) {
                _communicationRouteOwner = CommunicationRouteOwner.NONE
                _dictationRouteOwnerGeneration = 0L
                true
            } else {
                false
            }
        }

    fun releaseAnyCommunicationRoute(): Boolean =
        synchronized(lock) {
            if (_communicationRouteOwner != CommunicationRouteOwner.NONE) {
                _communicationRouteOwner = CommunicationRouteOwner.NONE
                _dictationRouteOwnerGeneration = 0L
                true
            } else {
                false
            }
        }
}
