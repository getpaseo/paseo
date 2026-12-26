package expo.modules.twowayaudio

import android.app.Activity
import expo.modules.core.interfaces.ReactActivityLifecycleListener

class ExpoTwoWayAudioLifeCycleListener : ReactActivityLifecycleListener {
    override fun onPause(activity: Activity?) {
        super.onPause(activity)
        // Audio goes on in the background only during a voice call (VoiceCallService).
        if (VoiceCallService.active) return
        ExpoTwoWayAudioModule.audioEngine?.pauseRecordingAndPlayer()
    }

    override fun onResume(activity: Activity?) {
        super.onResume(activity)
        if (VoiceCallService.active) return
        ExpoTwoWayAudioModule.audioEngine?.resumeRecordingAndPlayer()
    }
}
