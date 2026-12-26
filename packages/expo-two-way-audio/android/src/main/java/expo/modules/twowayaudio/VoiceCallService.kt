package expo.modules.twowayaudio

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Person
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.drawable.Icon
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.util.Log

/** Keeps the process, its microphone and its audio alive while voice mode is on, like a phone call. */
class VoiceCallService : Service() {
    private var wakeLock: PowerManager.WakeLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_HANG_UP, ACTION_TOGGLE_MUTE -> {
                // A button of a notification left over from an ended call must not keep the service alive.
                if (!active) stopSelf() else onAction?.invoke(intent.action!!)
                return START_NOT_STICKY
            }
        }
        try {
            val notification = buildNotification()
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                startForeground(
                    NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE or
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK,
                )
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
            if (wakeLock == null) {
                // The screen may be off: the CPU has to stay up for capture and playback.
                wakeLock = (getSystemService(Context.POWER_SERVICE) as PowerManager)
                    .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "paseo:voice-call")
                    .apply { acquire() }
            }
            active = true
            current = this
        } catch (e: Exception) {
            Log.e("VoiceCallService", "Could not start the voice call service", e)
            stopSelf()
        }
        return START_NOT_STICKY
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        stopSelf()
    }

    override fun onDestroy() {
        active = false
        current = null
        wakeLock?.let { if (it.isHeld) it.release() }
        wakeLock = null
        super.onDestroy()
    }

    private fun buildNotification(): Notification {
        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val manager = getSystemService(NotificationManager::class.java)
            manager.createNotificationChannel(
                NotificationChannel(CHANNEL_ID, "Voice mode", NotificationManager.IMPORTANCE_LOW),
            )
            Notification.Builder(this, CHANNEL_ID)
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(this)
        }
        packageManager.getLaunchIntentForPackage(packageName)?.let {
            builder.setContentIntent(
                PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_IMMUTABLE),
            )
        }
        builder
            .setContentTitle("Voice mode is on")
            .setContentText(if (muted) "Microphone muted" else "Listening")
            .setSmallIcon(applicationInfo.icon)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
        val mute = Notification.Action.Builder(
            // The icon shows the microphone's state: crossed out while muted.
            Icon.createWithResource(this, if (muted) R.drawable.ic_voice_mic_off else R.drawable.ic_voice_mic),
            if (muted) "Unmute" else "Mute",
            actionIntent(ACTION_TOGGLE_MUTE),
        ).build()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            // A call-style notification stays when the user swipes it, which Android 14 allows for other ongoing ones.
            val caller = Person.Builder().setName("Voice mode").setImportant(true).build()
            builder.setStyle(Notification.CallStyle.forOngoingCall(caller, actionIntent(ACTION_HANG_UP)))
        } else {
            builder.addAction(
                Notification.Action.Builder(
                    Icon.createWithResource(this, android.R.drawable.ic_menu_close_clear_cancel),
                    "Hang up",
                    actionIntent(ACTION_HANG_UP),
                ).build(),
            )
        }
        return builder.addAction(mute).build()
    }

    private fun actionIntent(action: String): PendingIntent =
        PendingIntent.getService(
            this,
            0,
            Intent(this, VoiceCallService::class.java).setAction(action),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )

    private fun refreshMuted() {
        getSystemService(NotificationManager::class.java).notify(NOTIFICATION_ID, buildNotification())
    }

    companion object {
        private const val CHANNEL_ID = "voice-call"
        private const val NOTIFICATION_ID = 4711
        const val ACTION_HANG_UP = "expo.modules.twowayaudio.HANG_UP"
        const val ACTION_TOGGLE_MUTE = "expo.modules.twowayaudio.TOGGLE_MUTE"

        /** Set by the module: passes a button press on to JavaScript, which owns the voice session. */
        var onAction: ((String) -> Unit)? = null

        private var current: VoiceCallService? = null
        private var muted = false

        @Volatile
        var active = false
            private set

        fun start(context: Context) {
            // Set here as well: the activity can pause before onStartCommand has run.
            active = true
            muted = false
            val intent = Intent(context, VoiceCallService::class.java)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }

        fun setMuted(value: Boolean) {
            Handler(Looper.getMainLooper()).post {
                if (muted == value) return@post
                muted = value
                current?.refreshMuted()
            }
        }

        /**
         * Call once voice mode is on, so the microphone is allowed: Android 14 refuses a microphone service before
         * that.
         */
        fun confirm(context: Context) {
            if (current == null) start(context)
        }

        fun stop(context: Context) {
            active = false
            context.stopService(Intent(context, VoiceCallService::class.java))
        }
    }
}
