package sh.paseo.trace

import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.os.SystemClock
import android.view.FrameMetrics
import android.view.Window

/** Reports the observed window's frames, with the garbage collection that ran between them. */
internal class FrameDiagnostics(private val emit: (String, Map<String, String>) -> Unit) {
  private val main = Handler(Looper.getMainLooper())
  private val capture = FrameCapture(SystemClock::elapsedRealtime)
  private var stop: (() -> Unit)? = null

  fun milestone(name: String) = capture.milestone(name)

  /** Replaces the observed window. `null` stops observing. */
  fun observe(window: (() -> Window?)?) {
    if (Build.VERSION.SDK_INT < 26) return
    main.post {
      stop?.invoke()
      stop = null
      val target = window?.invoke() ?: return@post
      val thread = HandlerThread("PaseoFrameMetrics").apply { start() }
      val handler = Handler(thread.looper)
      val gc = GcDeltas()
      handler.post { gc.sample() }
      val listener = Window.OnFrameMetricsAvailableListener { _, frame, dropped ->
        runCatching {
          if (capture.includes(frame.getMetric(FrameMetrics.TOTAL_DURATION), dropped)) {
            emit(
              "android.frame.metrics",
              frameMetricsFields(frame::getMetric, clockOffsetNs(), dropped) + gc.sample(),
            )
          }
        }
      }
      try {
        target.addOnFrameMetricsAvailableListener(listener, handler)
        stop = {
          runCatching { target.removeOnFrameMetricsAvailableListener(listener) }
          thread.quitSafely()
        }
      } catch (_: RuntimeException) {
        thread.quitSafely()
      }
    }
  }

  // Frame timestamps use nanoTime. The recorder uses elapsedRealtime, which includes deep sleep.
  private fun clockOffsetNs(): Long {
    val before = System.nanoTime()
    val elapsed = SystemClock.elapsedRealtimeNanos()
    return elapsed - (before + (System.nanoTime() - before) / 2)
  }
}
