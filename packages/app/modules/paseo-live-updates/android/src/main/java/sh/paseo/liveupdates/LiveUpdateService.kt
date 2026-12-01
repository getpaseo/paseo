package sh.paseo.liveupdates

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.SystemClock

class LiveUpdateService : Service() {
  companion object {
    const val CHANNEL = "followed-task"
    const val NOTIFICATION_ID = 9455
    const val START = "sh.paseo.liveupdates.START"
    const val STOP = "sh.paseo.liveupdates.STOP"
    const val TICK_MS = 10_000L
    const val STALE_MS = 30_000L
    const val EXPIRE_MS = 90_000L
    var active: LiveUpdateService? = null
    var desiredId: String? = null
    var emit: ((String, String, String?) -> Unit)? = null

    fun notificationsAllowed(context: Context): Boolean {
      val manager = context.getSystemService(NotificationManager::class.java)
      return manager.areNotificationsEnabled() &&
        (Build.VERSION.SDK_INT < 26 || manager.getNotificationChannel(CHANNEL)?.importance != NotificationManager.IMPORTANCE_NONE) &&
        (Build.VERSION.SDK_INT < 33 || context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED)
    }

    fun ensureNotificationsAllowed(context: Context, channelName: String) {
      val manager = context.getSystemService(NotificationManager::class.java)
      if (Build.VERSION.SDK_INT >= 26) {
        manager.createNotificationChannel(NotificationChannel(CHANNEL, channelName, NotificationManager.IMPORTANCE_LOW))
        check(manager.getNotificationChannel(CHANNEL).importance != NotificationManager.IMPORTANCE_NONE) {
          "Enable task notifications in Android Settings."
        }
      }
      check(manager.areNotificationsEnabled()) { "Enable Paseo notifications in Android Settings." }
      if (Build.VERSION.SDK_INT >= 33) {
        check(context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) {
          "Allow notifications to follow a task."
        }
      }
    }
  }

  var followId = ""
    private set
  private var title = ""
  private var text = ""
  private var shortText = ""
  private var url = ""
  private var staleText = ""
  private var stopText = ""
  private var lastUpdate = 0L
  private var lastPosted = 0L
  private var stale = false
  private val handler = Handler(Looper.getMainLooper())
  private val pulse = object : Runnable {
    override fun run() {
      if (!notificationsAllowed(this@LiveUpdateService)) {
        stopFollowing("permission")
        return
      }
      val age = SystemClock.elapsedRealtime() - lastUpdate
      if (age >= EXPIRE_MS) {
        stopFollowing("expired")
        return
      }
      if (age >= STALE_MS && !stale) {
        stale = true
        if (!postNotification(EXPIRE_MS - age)) return
      }
      emit?.invoke("onTick", followId, null)
      handler.postDelayed(this, TICK_MS)
    }
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (intent?.action == STOP) {
      if (intent.getStringExtra("id") == followId) stopFollowing()
      else if (active == null && desiredId == null) stopSelfResult(startId)
      return START_NOT_STICKY
    }
    if (intent?.action != START) {
      if (active == null && desiredId == null) stopSelfResult(startId)
      return START_NOT_STICKY
    }
    // A canceled start can arrive after stop(), or after a newer follow has started.
    // Do not replace the active task or stop a newer queued start.
    if (intent.getStringExtra("id") != desiredId) {
      if (active == null && desiredId == null) stopSelfResult(startId)
      return START_NOT_STICKY
    }
    handler.removeCallbacks(pulse)
    followId = intent.getStringExtra("id") ?: ""
    title = intent.getStringExtra("title") ?: ""
    text = intent.getStringExtra("text") ?: ""
    shortText = intent.getStringExtra("shortText") ?: ""
    url = intent.getStringExtra("url") ?: ""
    staleText = intent.getStringExtra("staleText") ?: ""
    stopText = intent.getStringExtra("stopText") ?: ""
    lastUpdate = SystemClock.elapsedRealtime()
    lastPosted = lastUpdate
    stale = false
    active = this
    try {
      if (Build.VERSION.SDK_INT >= 34) {
        startForeground(NOTIFICATION_ID, notification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
      } else {
        startForeground(NOTIFICATION_ID, notification())
      }
      handler.postDelayed(pulse, TICK_MS)
    } catch (_: SecurityException) {
      stopFollowing("permission")
    } catch (_: IllegalStateException) {
      stopFollowing("unavailable")
    }
    return START_NOT_STICKY
  }

  fun update(id: String, nextTitle: String, nextText: String, nextShortText: String, nextUrl: String) {
    if (id != followId) return
    if (!notificationsAllowed(this)) {
      stopFollowing("permission")
      return
    }
    val changed = stale || title != nextTitle || text != nextText || url != nextUrl || shortText != nextShortText
    title = nextTitle
    text = nextText
    shortText = nextShortText
    url = nextUrl
    lastUpdate = SystemClock.elapsedRealtime()
    stale = false
    if (changed || lastUpdate - lastPosted >= TICK_MS) {
      if (!postNotification()) return
      lastPosted = lastUpdate
    }
  }

  private fun postNotification(timeout: Long = EXPIRE_MS): Boolean {
    return try {
      getSystemService(NotificationManager::class.java).notify(NOTIFICATION_ID, notification(timeout))
      true
    } catch (_: SecurityException) {
      stopFollowing("permission")
      false
    }
  }

  internal fun notification(timeout: Long = EXPIRE_MS): Notification {
    val launch = requireNotNull(packageManager.getLaunchIntentForPackage(packageName)).apply {
      action = Intent.ACTION_VIEW
      data = Uri.parse(url)
      flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
    }
    val tap = PendingIntent.getActivity(this, 0, launch, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    val stop = Intent(this, LiveUpdateService::class.java).apply {
      action = STOP
      data = Uri.parse("paseo-follow://stop/$followId")
      putExtra("id", followId)
    }
    val dismiss = PendingIntent.getService(this, 0, stop, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    val builder = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(this, CHANNEL) else Notification.Builder(this)
    val body = if (stale) staleText else text
    builder.setSmallIcon(R.drawable.ic_live_update)
      .setContentTitle(title)
      .setContentText(body)
      .setStyle(Notification.BigTextStyle().bigText(body))
      .setContentIntent(tap)
      .setDeleteIntent(dismiss)
      .setOnlyAlertOnce(true)
      .setOngoing(true)
      .setShowWhen(false)
      .setColorized(false)
      .setVisibility(Notification.VISIBILITY_PRIVATE)
      .addAction(Notification.Action.Builder(null, stopText, dismiss).build())
    if (Build.VERSION.SDK_INT >= 26) builder.setTimeoutAfter(timeout)
    if (Build.VERSION.SDK_INT >= 36) builder.setShortCriticalText(if (stale) null else shortText)
    // Android's documented extras contract also works when compiling against an older SDK.
    // Promotion is decided by the OS/OEM; an ordinary ongoing notification is the fallback.
    builder.addExtras(Bundle().apply {
      putBoolean("android.requestPromotedOngoing", !stale)
    })
    return builder.build()
  }

  fun stopFollowing(reason: String? = null) {
    if (desiredId == followId) desiredId = null
    handler.removeCallbacks(pulse)
    emit?.invoke("onStopped", followId, reason)
    stopForeground(STOP_FOREGROUND_REMOVE)
    stopSelf()
    if (active === this) active = null
  }

  override fun onTaskRemoved(rootIntent: Intent?) { stopFollowing() }

  override fun onDestroy() {
    handler.removeCallbacks(pulse)
    if (active === this) {
      active = null
      if (desiredId == followId) desiredId = null
      emit?.invoke("onStopped", followId, null)
    }
    super.onDestroy()
  }
}
