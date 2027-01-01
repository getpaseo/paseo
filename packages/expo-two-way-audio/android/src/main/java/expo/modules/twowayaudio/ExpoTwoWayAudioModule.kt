package expo.modules.twowayaudio

import AudioEngine
import android.content.Context
import android.media.AudioManager
import android.os.Build
import androidx.core.os.bundleOf
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.Promise
import expo.modules.interfaces.permissions.Permissions

class ExpoTwoWayAudioModule : Module() {
    companion object {
        private const val ON_MIC_DATA_EVENT = "onMicrophoneData"
        private const val ON_INPUT_VOLUME_LEVEL_EVENT = "onInputVolumeLevelData"
        private const val ON_OUTPUT_VOLUME_LEVEL_EVENT = "onOutputVolumeLevelData"
        private const val ON_RECORDING_CHANGE_EVENT = "onRecordingChange"
        private const val ON_RECORDING_DRAIN_COMPLETE_EVENT = "onRecordingDrainComplete"
        private const val ON_AUDIO_INTERRUPTION_EVENT = "onAudioInterruption"
        private const val ON_AUDIO_INPUT_DEVICES_CHANGE_EVENT = "onAudioInputDevicesChange"
        private const val ON_AUDIO_INPUT_ROUTE_CHANGE_EVENT = "onAudioInputRouteChange"
        var audioEngine: AudioEngine? = null
        @Volatile
        private var pendingDictationInputDeviceId: String? = null
    }

    override fun definition() = ModuleDefinition {
        Name("ExpoTwoWayAudio")
        AsyncFunction("initialize") { promise: Promise ->
            try {
                if (audioEngine != null) {
                    promise.resolve(true)
                    return@AsyncFunction
                }
                val engine = appContext.reactContext?.let { AudioEngine(it) }
                engine?.restorePreferredDictationDeviceId(pendingDictationInputDeviceId)
                audioEngine = engine
                setupCallbacks()
                promise.resolve(true)
            } catch (e: Exception) {
                promise.resolve(false)
            }
        }

        Function("releaseAudioSession") {
            audioEngine?.releaseAudioSession()
            null
        }

        Function("isRecording") {
            audioEngine?.isRecording ?: false
        }

        Function("startDictation") {
            val isRecording = audioEngine?.startDictation() ?: false
            sendEvent(ON_RECORDING_CHANGE_EVENT, mapOf("data" to isRecording))
            isRecording
        }

        Function("toggleRecording") { value: Boolean ->
            audioEngine?.let { engine ->
                val isRecording = engine.toggleRecording(value)
                sendEvent(ON_RECORDING_CHANGE_EVENT, mapOf("data" to isRecording))
                isRecording
            } ?: false
        }

        Function("beginStopRecording") { requestId: Int ->
            val engine = audioEngine ?: return@Function false
            engine.stopRecordingAsync {
                sendEvent(ON_RECORDING_CHANGE_EVENT, bundleOf("data" to false))
                sendEvent(ON_RECORDING_DRAIN_COMPLETE_EVENT, bundleOf("requestId" to requestId))
            }
        }

        Function("getInputDevices") {
            val devices = audioEngine?.getInputDevices() ?: enumerateDevicesWithoutEngine()
            devices.map { it.toWireMap() }
        }

        Function("getActiveInputDevice") {
            audioEngine?.getActiveInputDevice()?.toWireMap()
        }

        AsyncFunction("setDictationInputDevice") { deviceId: String?, promise: Promise ->
            val normalizedId = deviceId?.takeIf { it.isNotBlank() }
            pendingDictationInputDeviceId = normalizedId
            val engine = audioEngine
            if (engine == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
                promise.resolve(
                    mapOf(
                        "activeDevice" to null,
                        "preferredDeviceId" to normalizedId,
                    ),
                )
                return@AsyncFunction
            }
            engine.setDictationInputDevice(normalizedId) { activeDevice, preferredId, fallbackReason ->
                val payload = mutableMapOf<String, Any?>(
                    "activeDevice" to activeDevice?.toWireMap(),
                    "preferredDeviceId" to preferredId,
                )
                if (fallbackReason != null) {
                    payload["fallbackReason"] = fallbackReason
                }
                promise.resolve(payload)
            }
        }

        Function("tearDown") {
            audioEngine?.tearDown()
            audioEngine = null
            null
        }

        Function("restart") {
            audioEngine?.resumeRecordingAndPlayer()
            sendEvent(ON_RECORDING_CHANGE_EVENT, mapOf(
                "data" to (audioEngine?.isRecording ?: false)
            ))
        }

        Function("playPCMData") { data: kotlin.ByteArray ->
            audioEngine?.playPCMData(data)
        }

        Function("bypassVoiceProcessing") { bypass: Boolean ->
            audioEngine?.bypassVoiceProcessing(bypass)
        }

        Function("isPlaying") {
            audioEngine?.isPlaying ?: false
        }

        Function("stopPlayback") {
            audioEngine?.stopPlayback()
        }

        Function("pausePlayback") {
            audioEngine?.pausePlayback()
        }

        Function("resumePlayback") {
            audioEngine?.resumePlayback()
        }

        Function("getMicrophoneModeIOS") {
            throw UnsupportedOperationException("getMicrophoneModeIOS is only supported on iOS")
        }

        Function("setMicrophoneModeIOS") {
            throw UnsupportedOperationException("setMicrophoneModeIOS is only supported on iOS")
        }

        AsyncFunction("getMicrophonePermissionsAsync") { promise: Promise ->
            Permissions.getPermissionsWithPermissionsManager(
                appContext.permissions,
                promise,
                android.Manifest.permission.RECORD_AUDIO
            )
        }

        AsyncFunction("requestMicrophonePermissionsAsync") { promise: Promise ->
            Permissions.askForPermissionsWithPermissionsManager(
                appContext.permissions,
                promise,
                android.Manifest.permission.RECORD_AUDIO
            )
        }

        // Register events
        Events(
            ON_MIC_DATA_EVENT,
            ON_INPUT_VOLUME_LEVEL_EVENT,
            ON_OUTPUT_VOLUME_LEVEL_EVENT,
            ON_RECORDING_CHANGE_EVENT,
            ON_RECORDING_DRAIN_COMPLETE_EVENT,
            ON_AUDIO_INTERRUPTION_EVENT,
            ON_AUDIO_INPUT_DEVICES_CHANGE_EVENT,
            ON_AUDIO_INPUT_ROUTE_CHANGE_EVENT,
        )
    }

    private fun enumerateDevicesWithoutEngine(): List<ResolvedInputDevice> {
        val context = appContext.reactContext ?: return emptyList()
        val manager = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
            ?: return emptyList()
        val rawInputs = manager.getDevices(AudioManager.GET_DEVICES_INPUTS)
            .map { AudioInputDevicePolicy.fromAudioDeviceInfo(it) }
        val commSinks = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            manager.availableCommunicationDevices
                .map { AudioInputDevicePolicy.fromAudioDeviceInfo(it) }
        } else {
            emptyList()
        }
        return AudioInputDevicePolicy.enumerateInputDevices(
            rawInputs = rawInputs,
            communicationSinks = commSinks,
            deviceModel = Build.MODEL.orEmpty(),
        )
    }

    private fun setupCallbacks() {
        audioEngine?.apply {
            onMicDataCallback = { data ->
                sendEvent(ON_MIC_DATA_EVENT, bundleOf("data" to data))
            }
            onInputVolumeCallback = { level ->
                sendEvent(ON_INPUT_VOLUME_LEVEL_EVENT, bundleOf("data" to level))
            }
            onOutputVolumeCallback = { level ->
                sendEvent(ON_OUTPUT_VOLUME_LEVEL_EVENT, bundleOf("data" to level))
            }
            onAudioInterruptionCallback = { data ->
                sendEvent(ON_AUDIO_INTERRUPTION_EVENT, bundleOf("data" to data))
                sendEvent(ON_RECORDING_CHANGE_EVENT, bundleOf(
                    "data" to (audioEngine?.isRecording ?: false)
                ))
            }
            onAudioInputDevicesChangeCallback = { devices ->
                sendEvent(
                    ON_AUDIO_INPUT_DEVICES_CHANGE_EVENT,
                    mapOf("devices" to devices.map { it.toWireMap() }),
                )
            }
            onAudioInputRouteChangeCallback = { activeDevice, preferredDeviceId, switching, fallbackReason ->
                val payload = mutableMapOf<String, Any?>(
                    "activeDevice" to activeDevice?.toWireMap(),
                    "preferredDeviceId" to preferredDeviceId,
                    "switching" to switching,
                )
                if (fallbackReason != null) {
                    payload["fallbackReason"] = fallbackReason
                }
                sendEvent(ON_AUDIO_INPUT_ROUTE_CHANGE_EVENT, payload)
            }
        }
    }
}
