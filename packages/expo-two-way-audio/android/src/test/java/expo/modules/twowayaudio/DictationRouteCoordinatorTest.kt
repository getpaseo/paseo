package expo.modules.twowayaudio

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DictationRouteCoordinatorTest {
    private val builtin = ResolvedInputDevice(
        id = AudioInputDevicePolicy.BUILTIN_DEVICE_ID,
        label = AudioInputDevicePolicy.BUILTIN_DEVICE_LABEL,
        kind = AudioInputKind.BUILTIN,
        rawType = AudioDeviceTypes.TYPE_BUILTIN_MIC,
        systemId = 1,
        address = "bottom",
        productName = "Pixel",
    )

    private val bluetooth = ResolvedInputDevice(
        id = "android:bt:name:airpods",
        label = "AirPods",
        kind = AudioInputKind.BLUETOOTH,
        rawType = AudioDeviceTypes.TYPE_BLUETOOTH_SCO,
        systemId = 2,
        address = "",
        productName = "AirPods",
    )

    private val usb = ResolvedInputDevice(
        id = "android:usb:name:rode",
        label = "Rode",
        kind = AudioInputKind.USB,
        rawType = AudioDeviceTypes.TYPE_USB_HEADSET,
        systemId = 3,
        address = "",
        productName = "Rode",
    )

    @Test
    fun selectingDeviceWhileIdleStoresNormalizedPreferenceWithoutStartingHandoff() {
        val coordinator = DictationRouteCoordinator()

        val selectBt = coordinator.selectPreferredDevice(bluetooth.id, isLiveDictation = false)
        assertEquals(bluetooth.id, selectBt.normalizedId)
        assertFalse(selectBt.shouldHandoff)
        assertEquals(bluetooth.id, coordinator.preferredDeviceId)
        assertFalse(coordinator.isSwitching)

        // Blank strings normalize to System default (null).
        val selectDefault = coordinator.selectPreferredDevice("   ", isLiveDictation = false)
        assertNull(selectDefault.normalizedId)
        assertNull(coordinator.preferredDeviceId)
    }

    @Test
    fun overlappingSelectionsSupersedeEarlierGenerations() {
        val coordinator = DictationRouteCoordinator()

        val first = coordinator.selectPreferredDevice(bluetooth.id, isLiveDictation = true)
        assertTrue(first.shouldHandoff)
        assertTrue(coordinator.isSwitching)

        val second = coordinator.selectPreferredDevice(usb.id, isLiveDictation = true)
        assertTrue(second.shouldHandoff)
        assertTrue(second.routeGeneration > first.routeGeneration)
        assertFalse(coordinator.isCurrentGeneration(first.routeGeneration))
        assertTrue(coordinator.isCurrentGeneration(second.routeGeneration))

        // Stale completion from the first attempt must be ignored.
        assertFalse(coordinator.completeRoute(first.routeGeneration, bluetooth))
        assertNull(coordinator.activeDevice)
        assertTrue(coordinator.isSwitching)

        // Current generation completes cleanly.
        assertTrue(coordinator.completeRoute(second.routeGeneration, usb))
        assertEquals(usb, coordinator.activeDevice)
        assertFalse(coordinator.isSwitching)
    }

    @Test
    fun enforcesSingleAutomaticFallbackPerSelectionAndResetsOnExplicitSelection() {
        val coordinator = DictationRouteCoordinator()
        val select = coordinator.selectPreferredDevice(bluetooth.id, isLiveDictation = true)

        val firstFallbackGen = coordinator.requestAutomaticFallback(select.routeGeneration)
        assertNotNull(firstFallbackGen)
        assertTrue(firstFallbackGen!! > select.routeGeneration)
        assertTrue(coordinator.fallbackUsed)
        assertTrue(coordinator.isSwitching)

        // Second automatic fallback during the same selection is suppressed to prevent flapping.
        assertNull(coordinator.requestAutomaticFallback(firstFallbackGen))

        // Explicit user selection resets the single-fallback latch.
        val explicit = coordinator.selectPreferredDevice(bluetooth.id, isLiveDictation = true)
        assertFalse(coordinator.fallbackUsed)
        assertNotNull(coordinator.requestAutomaticFallback(explicit.routeGeneration))
    }

    @Test
    fun triggersDisconnectFallbackForExplicitExternalDeviceWhilePreservingPreference() {
        val coordinator = DictationRouteCoordinator()
        val select = coordinator.selectPreferredDevice(bluetooth.id, isLiveDictation = true)
        assertTrue(coordinator.completeRoute(select.routeGeneration, bluetooth))

        // Still connected -> no fallback.
        assertNull(
            coordinator.evaluateDeviceDisconnect(
                currentDevices = listOf(builtin, bluetooth),
                isDictationActive = true,
                isSwitchingState = false,
            ),
        )

        // Disconnected -> returns active generation to trigger fallback, keeps preferredDeviceId.
        val disconnectGen = coordinator.evaluateDeviceDisconnect(
            currentDevices = listOf(builtin),
            isDictationActive = true,
            isSwitchingState = false,
        )
        assertEquals(select.routeGeneration, disconnectGen)
        assertEquals(bluetooth.id, coordinator.preferredDeviceId)
    }

    @Test
    fun failsFastWhenPreferredBluetoothDeviceDisconnectsWhileSwitching() {
        val coordinator = DictationRouteCoordinator()
        val select = coordinator.selectPreferredDevice(bluetooth.id, isLiveDictation = true)

        val disconnectGen = coordinator.evaluateDeviceDisconnect(
            currentDevices = listOf(builtin),
            isDictationActive = true,
            isSwitchingState = true,
        )
        assertEquals(select.routeGeneration, disconnectGen)
    }

    @Test
    fun doesNotTriggerDisconnectFallbackForSystemDefaultOrInactiveDictation() {
        val coordinator = DictationRouteCoordinator()
        val start = coordinator.beginDictationSession(DictationRoutePlan.SystemDefault)
        assertTrue(coordinator.completeRoute(start.routeGeneration, usb))

        // System default (preferredDeviceId == null) lets Android re-route without a forced fallback toast.
        assertNull(
            coordinator.evaluateDeviceDisconnect(
                currentDevices = listOf(builtin),
                isDictationActive = true,
                isSwitchingState = false,
            ),
        )

        // Explicit preference when not dictating (e.g. idle or Voice Mode) must never trigger dictation fallback.
        coordinator.selectPreferredDevice(bluetooth.id, isLiveDictation = false)
        assertNull(
            coordinator.evaluateDeviceDisconnect(
                currentDevices = listOf(builtin),
                isDictationActive = false,
                isSwitchingState = false,
            ),
        )
    }

    @Test
    fun isolatesCommunicationRouteOwnershipBetweenDictationGenerationsAndVoiceMode() {
        val coordinator = DictationRouteCoordinator()
        val btStart = coordinator.beginDictationSession(DictationRoutePlan.BluetoothInput(bluetooth))
        coordinator.claimDictationCommunicationRoute(btStart.routeGeneration)
        assertEquals(CommunicationRouteOwner.DICTATION, coordinator.communicationRouteOwner)

        // Voice Mode takes over communication routing after dictation is cancelled.
        coordinator.invalidateActiveRoute()
        coordinator.claimConversationCommunicationRoute()
        assertEquals(CommunicationRouteOwner.CONVERSATION, coordinator.communicationRouteOwner)

        // Cancelled dictation generation must NOT release Voice Mode's route.
        assertFalse(coordinator.releaseDictationCommunicationRouteIfOwned(btStart.routeGeneration))
        assertEquals(CommunicationRouteOwner.CONVERSATION, coordinator.communicationRouteOwner)

        // Voice Mode releases its own route cleanly.
        assertTrue(coordinator.releaseAnyCommunicationRoute())
        assertEquals(CommunicationRouteOwner.NONE, coordinator.communicationRouteOwner)

        // Newer dictation generation is also protected from an older cancelled generation.
        val gen1 = coordinator.beginDictationSession(DictationRoutePlan.BluetoothInput(bluetooth)).routeGeneration
        coordinator.claimDictationCommunicationRoute(gen1)
        val gen2 = coordinator.selectPreferredDevice(bluetooth.id, isLiveDictation = true).routeGeneration
        coordinator.claimDictationCommunicationRoute(gen2)
        assertFalse(coordinator.releaseDictationCommunicationRouteIfOwned(gen1))
        assertEquals(CommunicationRouteOwner.DICTATION, coordinator.communicationRouteOwner)
        assertTrue(coordinator.releaseDictationCommunicationRouteIfOwned(gen2))
        assertEquals(CommunicationRouteOwner.NONE, coordinator.communicationRouteOwner)
    }

    @Test
    fun clearActiveSessionPreservesPreferredDeviceForPauseResume() {
        val coordinator = DictationRouteCoordinator()
        val select = coordinator.selectPreferredDevice(bluetooth.id, isLiveDictation = true)
        coordinator.completeRoute(select.routeGeneration, bluetooth)

        val hadActive = coordinator.clearActiveSession()
        assertTrue(hadActive)
        assertNull(coordinator.activeDevice)
        assertFalse(coordinator.isSwitching)
        assertEquals(bluetooth.id, coordinator.preferredDeviceId)

        // Calling clearActiveSession again while already idle reports false so onPause emits no spurious event.
        assertFalse(coordinator.clearActiveSession())
    }
}
