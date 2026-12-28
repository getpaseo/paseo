package sh.paseo.trace

import android.os.SystemClock
import android.os.Trace
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class PaseoNativeTraceModule : Module() {
  // Read on the main thread when frame observation attaches.
  @Volatile private var recorder: DiagnosticRecorder? = null

  private fun observeFrames() {
    recorder?.observeFrames { recorder?.let { appContext.currentActivity?.window } }
  }

  override fun definition() = ModuleDefinition {
    Name("PaseoNativeTrace")

    Function("startRecorder") { metadata: Map<String, String> ->
      if (recorder == null) {
        appContext.reactContext?.applicationContext?.let { recorder = DiagnosticRecorder(it, metadata) }
        observeFrames()
      }
      HeartbeatTiming.intervalMs
    }
    Function("elapsedMs") { SystemClock.elapsedRealtimeNanos() / 1e6 }
    Function("record") { name: String, data: Map<String, String> -> recorder?.record(name, data) }
    Function("heartbeat") { recorder?.heartbeat() }
    OnActivityEntersForeground {
      recorder?.active(true)
      observeFrames()
    }
    OnActivityEntersBackground {
      recorder?.active(false)
      recorder?.observeFrames(null)
    }
    OnDestroy { recorder?.close(); recorder = null }

    Function("beginSection") { name: String ->
      Trace.beginSection(name.take(127))
    }

    Function("endSection") {
      Trace.endSection()
    }
  }
}
