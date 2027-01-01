package expo.modules.twowayaudio

/**
 * Owns Android's single communication route, shared by Voice Mode and Bluetooth dictation.
 * The newest claim holds the route, and only that claim can release it, so an operation that was
 * cancelled or replaced can never drop a route someone else is using.
 */
internal class CommunicationRoute(private val platform: AudioPlatform) {
    class Claim(val deviceId: Int?)

    private val voice = Claim(deviceId = null)
    private var holder: Claim? = null

    /** [isWanted] runs inside the route lock so a cancelled caller cannot take over a newer claim. */
    fun claimForVoice(isWanted: () -> Boolean = { true }): Boolean = synchronized(this) {
        if (!isWanted()) return false
        holder = voice
        platform.routeVoice()
        true
    }

    /** Requests [deviceId]; Android connects it asynchronously. Null when unwanted or rejected. */
    fun claimForDevice(deviceId: Int, isWanted: () -> Boolean): Claim? = synchronized(this) {
        if (!isWanted()) return null
        val claim = Claim(deviceId)
        holder = claim
        if (!platform.routeTo(deviceId)) {
            release(claim)
            return null
        }
        claim
    }

    fun isConnected(claim: Claim): Boolean = synchronized(this) {
        holder === claim && platform.communicationDeviceId == claim.deviceId
    }

    /** Re-picks the Voice Mode device after a headset appears or disappears. */
    fun refreshVoice() {
        synchronized(this) {
            if (holder === voice) platform.routeVoice()
        }
    }

    fun releaseVoice(isWanted: () -> Boolean = { true }) {
        synchronized(this) {
            if (isWanted()) release(voice)
        }
    }

    fun release(claim: Claim?) {
        synchronized(this) {
            if (claim == null || holder !== claim) return
            holder = null
            platform.resetRoute()
        }
    }
}
