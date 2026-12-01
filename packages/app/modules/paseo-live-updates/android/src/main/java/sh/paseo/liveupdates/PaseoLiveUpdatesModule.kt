package sh.paseo.liveupdates

import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.Looper
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactContext
import com.facebook.react.jstasks.HeadlessJsTaskConfig
import com.facebook.react.jstasks.HeadlessJsTaskContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record
import expo.modules.kotlin.functions.Queues

class LiveUpdateRecord : Record {
  @Field var id: String = ""
  @Field var title: String = ""
  @Field var text: String = ""
  @Field var shortText: String = ""
  @Field var url: String = ""
  @Field var channelName: String = ""
  @Field var staleText: String = ""
  @Field var stopText: String = ""
}

class PaseoLiveUpdatesModule : Module() {
  private val backgroundTask = FollowTask { id ->
    val context = requireNotNull(appContext.reactContext as? ReactContext)
    val tasks = HeadlessJsTaskContext.getInstance(context)
    val data = Arguments.createMap().apply { putString("id", id) }
    // Use the existing React context. HeadlessJsTaskService would also acquire a
    // wake lock; this task only enables JS timers while our foreground service lives.
    val taskId = tasks.startTask(HeadlessJsTaskConfig("PaseoLiveUpdates", data, 0, true))
    val release: () -> Unit = {
      // JS normally finishes its promise on onStopped. Bound cleanup if JS has
      // stalled, without double-finishing a task that React Native already released.
      Handler(Looper.getMainLooper()).postDelayed({
        if (tasks.isTaskRunning(taskId)) tasks.finishTask(taskId)
      }, 1_000)
      Unit
    }
    release
  }

  override fun definition() = ModuleDefinition {
    Name("PaseoLiveUpdates")
    Events("onTick", "onStopped")
    OnCreate {
      LiveUpdateService.emit = { event, id, reason ->
        if (event == "onStopped") backgroundTask.stop(id)
        sendEvent(event, mapOf("id" to id, "reason" to reason))
      }
    }
    OnDestroy {
      backgroundTask.clear()
      LiveUpdateService.desiredId = null
      LiveUpdateService.emit = null
      LiveUpdateService.active?.stopFollowing()
    }
    AsyncFunction("start") { record: LiveUpdateRecord ->
      val context = requireNotNull(appContext.reactContext)
      val activity = requireNotNull(appContext.currentActivity) { "Open Paseo to follow a task." }
      check(!activity.isFinishing && !activity.isDestroyed) { "Open Paseo to follow a task." }
      require(record.id.isNotBlank() && record.url.startsWith("paseo://"))
      LiveUpdateService.ensureNotificationsAllowed(context, record.channelName)
      LiveUpdateService.desiredId = record.id
      val intent = Intent(context, LiveUpdateService::class.java).apply {
        action = LiveUpdateService.START
        putExtra("id", record.id)
        putExtra("title", record.title.take(160))
        putExtra("text", record.text.take(500))
        putExtra("shortText", record.shortText)
        putExtra("url", record.url)
        putExtra("staleText", record.staleText)
        putExtra("stopText", record.stopText)
      }
      try {
        backgroundTask.start(record.id)
        if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent)
        else context.startService(intent)
      } catch (error: Exception) {
        backgroundTask.stop(record.id)
        if (LiveUpdateService.desiredId == record.id) LiveUpdateService.desiredId = null
        throw error
      }
      // Service starts return ComponentName, which is not an Expo bridge value.
      Unit
    }.runOnQueue(Queues.MAIN)
    AsyncFunction("update") { record: LiveUpdateRecord ->
      LiveUpdateService.active?.update(record.id, record.title.take(160), record.text.take(500), record.shortText, record.url)
    }.runOnQueue(Queues.MAIN)
    AsyncFunction("stop") { id: String ->
      backgroundTask.stop(id)
      if (LiveUpdateService.desiredId == id) LiveUpdateService.desiredId = null
      LiveUpdateService.active?.let { if (it.followId == id) it.stopFollowing() }
    }.runOnQueue(Queues.MAIN)
  }
}
