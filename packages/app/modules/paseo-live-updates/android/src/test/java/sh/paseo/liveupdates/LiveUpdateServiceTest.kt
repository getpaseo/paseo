package sh.paseo.liveupdates

import android.app.Notification
import android.app.NotificationManager
import android.content.ComponentName
import android.content.Intent
import android.content.IntentFilter
import android.os.Looper
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.LooperMode
import java.time.Duration

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], manifest = Config.NONE)
@LooperMode(LooperMode.Mode.PAUSED)
class LiveUpdateServiceTest {
  private lateinit var service: LiveUpdateService
  private val events = mutableListOf<String>()

  @Before fun startTask() {
    val context = RuntimeEnvironment.getApplication()
    shadowOf(context).grantPermissions(android.Manifest.permission.POST_NOTIFICATIONS)
    LiveUpdateService.ensureNotificationsAllowed(context, "Followed tasks")
    val component = ComponentName(context.packageName, "MainActivity")
    val pm = shadowOf(context.packageManager)
    pm.addActivityIfNotPresent(component)
    pm.addIntentFilterForActivity(component, IntentFilter(Intent.ACTION_MAIN).apply { addCategory(Intent.CATEGORY_LAUNCHER) })
    LiveUpdateService.emit = { event, id, _ -> events.add("$event:$id") }
    LiveUpdateService.desiredId = "one"
    val intent = Intent(context, LiveUpdateService::class.java).apply {
      action = LiveUpdateService.START
      putExtra("id", "one")
      putExtra("title", "Build the app")
      putExtra("text", "Working")
      putExtra("shortText", "Working")
      putExtra("url", "paseo://h/host/agent/task")
      putExtra("staleText", "Status may be out of date")
      putExtra("stopText", "Stop following")
    }
    service = Robolectric.buildService(LiveUpdateService::class.java, intent).create().get()
    service.onStartCommand(intent, 0, 1)
  }

  @After fun cleanup() {
    service.stopFollowing()
    service.onDestroy()
    LiveUpdateService.emit = null
    LiveUpdateService.desiredId = null
  }

  @Test fun buildsAnOngoingNotificationWithPromotionAndCompactStatus() {
    val notification = service.notification()
    assertTrue(notification.flags and Notification.FLAG_ONGOING_EVENT != 0)
    assertTrue(notification.extras.getBoolean("android.requestPromotedOngoing"))
    assertEquals("Build the app", notification.extras.getString(Notification.EXTRA_TITLE))
    assertEquals(Notification.VISIBILITY_PRIVATE, notification.visibility)
    assertEquals(LiveUpdateService.EXPIRE_MS, notification.timeoutAfter)
    assertNull(notification.contentView)
    assertNotNull(notification.contentIntent)
    assertEquals("Stop following", notification.actions.single().title)
  }

  @Test @Config(sdk = [36]) fun android16CarriesTheCompactStatusText() {
    assertEquals("Working", service.notification().shortCriticalText)
    // Robolectric's Android 16 snapshot still requires colorized notifications for
    // promotion, contrary to the released Live Updates contract. Check promotion
    // separately in System UI on Android 16 QPR1 or newer.
  }

  @Test fun tapTargetsTheAppAndExactAgent() {
    val intent = shadowOf(service.notification().contentIntent).savedIntent
    assertEquals(Intent.ACTION_VIEW, intent.action)
    assertEquals("paseo://h/host/agent/task", intent.dataString)
    assertEquals(service.packageName, intent.component?.packageName)
  }

  @Test fun changesToStaleWithoutPromotingWhenUpdatesStop() {
    shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(LiveUpdateService.STALE_MS))
    val notification = service.notification()
    assertEquals("Status may be out of date", notification.extras.getString(Notification.EXTRA_TEXT))
    assertFalse(notification.extras.getBoolean("android.requestPromotedOngoing"))
    assertTrue(events.contains("onTick:one"))
    service.update("one", "Build the app", "Waiting for input", "Input", "paseo://h/host/agent/task")
    assertEquals("Waiting for input", service.notification().extras.getString(Notification.EXTRA_TEXT))
    assertTrue(service.notification().extras.getBoolean("android.requestPromotedOngoing"))
  }

  @Test fun expiryStopsTheServiceWithoutWaitingForJavascript() {
    shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(LiveUpdateService.EXPIRE_MS))
    assertNull(LiveUpdateService.active)
    assertTrue(events.contains("onStopped:one"))
  }

  @Test fun anOldUpdateOrDismissalCannotAffectTheFollowedTask() {
    service.update("old", "Wrong task", "Working", "Working", "paseo://h/wrong/agent/task")
    service.onStartCommand(Intent(service, LiveUpdateService::class.java).apply {
      action = LiveUpdateService.STOP
      putExtra("id", "old")
    }, 0, 2)
    assertEquals("Build the app", service.notification().extras.getString(Notification.EXTRA_TITLE))
    assertSame(service, LiveUpdateService.active)
  }

  @Test fun stopActionEndsFollowing() {
    val intent = shadowOf(service.notification().actions.single().actionIntent).savedIntent
    service.onStartCommand(intent, 0, 2)
    assertNull(LiveUpdateService.active)
    assertTrue(events.contains("onStopped:one"))
  }

  @Test fun aCanceledStartDoesNotReplaceTheCurrentTask() {
    service.onStartCommand(Intent(service, LiveUpdateService::class.java).apply {
      action = LiveUpdateService.START
      putExtra("id", "old")
      putExtra("title", "Canceled task")
    }, 0, 2)
    assertEquals("one", service.followId)
    assertEquals("Build the app", service.notification().extras.getString(Notification.EXTRA_TITLE))
    assertSame(service, LiveUpdateService.active)
  }

  @Test fun aStartDeliveredAfterCancellationDoesNotResurrectFollowing() {
    service.stopFollowing()
    service.onStartCommand(Intent(service, LiveUpdateService::class.java).apply {
      action = LiveUpdateService.START
      putExtra("id", "one")
    }, 0, 2)
    assertNull(LiveUpdateService.active)
    assertNull(LiveUpdateService.desiredId)
  }

  @Test fun revokingNotificationPermissionStopsFollowing() {
    shadowOf(RuntimeEnvironment.getApplication()).denyPermissions(android.Manifest.permission.POST_NOTIFICATIONS)
    shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(LiveUpdateService.TICK_MS))
    assertNull(LiveUpdateService.active)
    assertTrue(events.contains("onStopped:one"))
  }

  @Test fun channelIsQuietButNotMinimumImportance() {
    val context = RuntimeEnvironment.getApplication()
    shadowOf(context).grantPermissions(android.Manifest.permission.POST_NOTIFICATIONS)
    LiveUpdateService.ensureNotificationsAllowed(context, "Followed tasks")
    val manager = context.getSystemService(NotificationManager::class.java)
    assertEquals(NotificationManager.IMPORTANCE_LOW, manager.getNotificationChannel(LiveUpdateService.CHANNEL).importance)
  }
}
