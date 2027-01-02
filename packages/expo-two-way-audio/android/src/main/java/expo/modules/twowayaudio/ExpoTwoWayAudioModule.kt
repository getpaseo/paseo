package expo.modules.twowayaudio

import AudioEngine
import android.content.Context
import android.media.AudioManager
import androidx.core.os.bundleOf
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import expo.modules.kotlin.functions.Queues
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
    }

    override fun definition() = ModuleDefinition {
        Name("ExpoTwoWayAudio")
        AsyncFunction("initialize") { promise: Promise ->
            try {
                if (audioEngine != null) {
                    promise.resolve(true)
                    return@AsyncFunction
                }
                audioEngine = appContext.reactContext?.let { AudioEngine(it, appPaused = isActivityPaused()) }
                setupCallbacks()
                promise.resolve(true)
            } catch (e: Exception) {
                promise.resolve(false)
            }
        }.runOnQueue(Queues.MAIN) // Activity pause and resume also run on main, so none can slip in between.

         Function("releaseAudioSession") {
             audioEngine?.releaseAudioSession()
             null
         }

         Function("isRecording") {
             audioEngine?.isRecording ?: false
         }

         Function("startDictation") { inputDeviceId: String? ->
             val isRecording = audioEngine?.startDictation(inputDeviceId) ?: false
             sendEvent(ON_RECORDING_CHANGE_EVENT, mapOf("data" to isRecording))
             isRecording
         }

         Function("getInputDevices") {
             val devices = audioEngine?.getInputDevices()
                 ?: currentAudioManager()?.let { AudioInputDeviceCatalog.fromAudioManager(it).devices }
                 ?: emptyList()
             devices.map { it.toMap() }
         }

         Function("getActiveInputDevice") {
             val device = audioEngine?.getActiveInputDevice()
                 ?: currentAudioManager()?.let { AudioInputDeviceCatalog.fromAudioManager(it).defaultDevice() }
             device?.toMap()
         }

         Function("resolveInputDevice") { deviceId: String ->
             val catalog = currentAudioManager()?.let { AudioInputDeviceCatalog.fromAudioManager(it) }
             val resolved = catalog?.findDevice(deviceId)
                 ?: AudioInputDeviceCatalog.fallbackDeviceForId(deviceId)
             resolved.toMap()
         }

         AsyncFunction("switchDictationInput") { inputDeviceId: String?, promise: Promise ->
             val engine = audioEngine
             if (engine == null) {
                 promise.resolve(
                     mapOf(
                         "activeDevice" to null,
                         "switching" to false,
                         "fallbackReason" to null,
                         "targetDevice" to null,
                     )
                 )
                 return@AsyncFunction
             }
             engine.switchDictationInput(inputDeviceId) { routeState ->
                 promise.resolve(routeState.toMap())
             }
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

         Function("tearDown") {
             audioEngine?.tearDown()
             audioEngine = null
             null
         }

         Function("restart") {
             audioEngine?.restart()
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

        Function ("setMicrophoneModeIOS") {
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
            ON_AUDIO_INPUT_ROUTE_CHANGE_EVENT
        )
    }

    /** The engine is created on first use, so it can miss a pause that already happened. */
    private fun isActivityPaused(): Boolean {
        val activity = appContext.currentActivity as? LifecycleOwner ?: return false
        return !activity.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)
    }

    private fun currentAudioManager(): AudioManager? =
        appContext.reactContext?.getSystemService(Context.AUDIO_SERVICE) as? AudioManager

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
            onAudioInputDevicesCallback = { devices ->
                sendEvent(
                    ON_AUDIO_INPUT_DEVICES_CHANGE_EVENT,
                    mapOf("devices" to devices.map { it.toMap() }),
                )
            }
            onAudioInputRouteCallback = { routeState ->
                sendEvent(ON_AUDIO_INPUT_ROUTE_CHANGE_EVENT, routeState.toMap())
            }
        }
    }
}