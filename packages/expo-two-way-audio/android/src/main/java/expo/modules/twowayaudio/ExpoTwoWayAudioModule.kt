package expo.modules.twowayaudio

import AudioEngine
import androidx.core.os.bundleOf
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactContext
import com.facebook.react.bridge.UiThreadUtil
import com.facebook.react.jstasks.HeadlessJsTaskConfig
import com.facebook.react.jstasks.HeadlessJsTaskContext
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
        private const val ON_AUDIO_INTERRUPTION_EVENT = "onAudioInterruption"
        private const val ON_VOICE_CALL_ACTION_EVENT = "onVoiceCallAction"
        var audioEngine: AudioEngine? = null
    }

    private var timerTaskId: Int? = null

    // React Native stops JavaScript timers while the app is in the background unless a headless task runs. Without them
    // a connection that drops with the screen off is not re-opened until the screen comes on again.
    private fun keepTimersRunning(context: ReactContext?) {
        if (context == null) return
        UiThreadUtil.runOnUiThread {
            if (timerTaskId == null) {
                timerTaskId = HeadlessJsTaskContext.getInstance(context)
                    .startTask(HeadlessJsTaskConfig("PaseoVoiceCall", Arguments.createMap(), 0, true))
            }
        }
    }

    private fun stopTimerTask(context: ReactContext?) {
        if (context == null) return
        UiThreadUtil.runOnUiThread {
            val tasks = HeadlessJsTaskContext.getInstance(context)
            timerTaskId?.let { if (tasks.isTaskRunning(it)) tasks.finishTask(it) }
            timerTaskId = null
        }
    }

    override fun definition() = ModuleDefinition {
        Name("ExpoTwoWayAudio")
        AsyncFunction("initialize") { promise: Promise ->
            try {
                if (audioEngine != null) {
                    promise.resolve(true)
                    return@AsyncFunction
                }
                audioEngine = appContext.reactContext?.let { AudioEngine(it) }
                setupCallbacks()
                promise.resolve(true)
            } catch (e: Exception) {
                promise.resolve(false)
            }
        }

         Function("startVoiceCall") {
             VoiceCallService.onAction = { action ->
                 val name = if (action == VoiceCallService.ACTION_HANG_UP) "hangUp" else "toggleMute"
                 sendEvent(ON_VOICE_CALL_ACTION_EVENT, bundleOf("data" to name))
             }
             appContext.reactContext?.let {
                 VoiceCallService.start(it)
                 keepTimersRunning(it as? ReactContext)
             }
             null
         }

         Function("stopVoiceCall") {
             appContext.reactContext?.let {
                 stopTimerTask(it as? ReactContext)
                 VoiceCallService.stop(it)
             }
             null
         }

         Function("confirmVoiceCall") {
             appContext.reactContext?.let { VoiceCallService.confirm(it) }
             null
         }

         Function("setVoiceCallMuted") { muted: Boolean ->
             VoiceCallService.setMuted(muted)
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
            ON_AUDIO_INTERRUPTION_EVENT,
            ON_VOICE_CALL_ACTION_EVENT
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
        }
    }
}