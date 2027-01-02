package com.alice.voiceai

import android.Manifest
import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.media.AudioManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import java.util.Locale

/**
 * บริการเบื้องหลังรอฟังคำปลุก "สวัสดี อลิส" แบบเสถียร 100%:
 * - ฟังเฉพาะตอน "หน้าจอดับหรือล็อคอยู่" เท่านั้น -> ไม่รบกวน/ไม่ปิดเสียง YouTube, Facebook หรือแอปอื่นตอนปลดล็อคหน้าจอ
 * - ตรวจสายโทรเข้า (AudioManager.mode) เสมอ เพื่อไม่แย่งไมค์ขณะคุยโทรศัพท์
 * - หยุดและคืนเสียงทันทีเมื่อปลดล็อคจอหรือเปิด MainActivity
 */
class WakeWordService : Service() {

    private var speechRecognizer: SpeechRecognizer? = null
    private var audioManager: AudioManager? = null
    private var powerManager: PowerManager? = null
    private var keyguardManager: KeyguardManager? = null
    private var wakeLock: PowerManager.WakeLock? = null

    private val handler = Handler(Looper.getMainLooper())
    private val audioLock = Any()
    private val mutedStreams = mutableSetOf<Int>()

    @Volatile private var mainActivityInForeground = false
    @Volatile private var isForegroundActive = false
    @Volatile private var wakeTriggeredRecentlyAt = 0L
    @Volatile private var receiverRegistered = false
    private var clientErrors = 0

    private val screenReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            when (intent?.action) {
                Intent.ACTION_SCREEN_OFF -> {
                    // หน้าจอดับ/ล็อคแล้ว -> เริ่มรอฟังคำปลุก "สวัสดี อลิส"
                    scheduleStart(500L)
                }
                Intent.ACTION_USER_PRESENT -> {
                    // ผู้ใช้ปลดล็อคเข้าเครื่องเพื่อใช้แอปอื่น -> หยุดฟังและคืนเสียงทันที ไม่รบกวนแอปอื่น
                    pauseRecognizer()
                    destroyRecognizer()
                }
            }
        }
    }

    companion object {
        const val ACTION_START = "com.alice.voiceai.WAKE_START"
        const val ACTION_MAIN_RESUMED = "com.alice.voiceai.WAKE_MAIN_RESUMED"
        const val ACTION_MAIN_PAUSED = "com.alice.voiceai.WAKE_MAIN_PAUSED"
        const val ACTION_STOP = "com.alice.voiceai.WAKE_STOP"

        const val EXTRA_WAKE_TRIGGERED = "alis_wake_triggered"
        const val EXTRA_WAKE_COMMAND = "alis_wake_command"

        private const val CHANNEL_ID = "alis_wake_channel"
        private const val WAKE_ALERT_CHANNEL_ID = "alis_wake_alert_channel"
        private const val NOTIF_ID = 4001
        private const val WAKE_ALERT_NOTIF_ID = 4002

        private val WAKE_PATTERNS = listOf(
            "สวัสดีอลิส", "สวัสดีอลิซ", "สวัสดีอลิสา", "สวัสดีเอลิส", "สวัสดีเอลิซ",
            "หวัดดีอลิส", "หวัดดีอลิซ", "เฮ้อลิส", "เฮ้อลิซ", "โอเคอลิส", "โอเคอลิซ",
            "heyalis", "helloalis", "okalis", "heyalice", "helloalice", "okalice"
        )

        fun extractWakeCommand(rawText: String): Pair<Boolean, String> {
            val trimmed = rawText.trim()
            if (trimmed.isEmpty()) return Pair(false, "")
            val compact = trimmed.lowercase(Locale.ROOT).replace(Regex("[\\s.,!?\"'“”‘’\\-]+"), "")
            for (p in WAKE_PATTERNS) {
                if (compact.contains(p)) {
                    val regex = Regex(
                        "(?:สวัสดี|หวัดดี|เฮ้|โอเค|hey|hello|ok)\\s*(?:อลิส|อลิซ|อลิสา|เอลิส|เอลิซ|alis|alice)[\\s,.:!?]*",
                        RegexOption.IGNORE_CASE
                    )
                    val trailing = regex.replaceFirst(trimmed, "").trim()
                    return Pair(true, trailing)
                }
            }
            return Pair(false, "")
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        audioManager = getSystemService(Context.AUDIO_SERVICE) as? AudioManager
        powerManager = getSystemService(Context.POWER_SERVICE) as? PowerManager
        keyguardManager = getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
        createNotificationChannels()
        registerScreenReceiver()
    }

    private fun registerScreenReceiver() {
        if (receiverRegistered) return
        try {
            val filter = IntentFilter().apply {
                addAction(Intent.ACTION_SCREEN_OFF)
                addAction(Intent.ACTION_USER_PRESENT)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                registerReceiver(screenReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
            } else {
                registerReceiver(screenReceiver, filter)
            }
            receiverRegistered = true
        } catch (_: Exception) {}
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action ?: ACTION_START
        if (action == ACTION_STOP) {
            stopWakeListening()
            stopSelf()
            return START_NOT_STICKY
        }

        if (!hasMicPermission()) {
            stopSelf()
            return START_NOT_STICKY
        }
        if (!isForegroundActive && !promoteToForeground()) {
            stopSelf()
            return START_NOT_STICKY
        }

        when (action) {
            ACTION_MAIN_RESUMED -> {
                mainActivityInForeground = true
                pauseRecognizer()
                destroyRecognizer()
            }
            ACTION_MAIN_PAUSED -> {
                mainActivityInForeground = false
                // ฟังต่อเฉพาะเมื่อหน้าจอดับหรือยังล็อคอยู่ (ไม่แย่งเสียงตอนสลับไป YouTube/Facebook)
                if (isScreenOffOrLocked()) {
                    scheduleStart(450L)
                } else {
                    pauseRecognizer()
                    destroyRecognizer()
                }
            }
            ACTION_START -> {
                mainActivityInForeground = intent?.getBooleanExtra("main_foreground", true) != false
                if (!mainActivityInForeground && isScreenOffOrLocked()) {
                    scheduleStart(500L)
                } else {
                    pauseRecognizer()
                }
            }
        }
        return START_STICKY
    }

    private fun isScreenOffOrLocked(): Boolean {
        val screenOff = try { powerManager?.isInteractive == false } catch (_: Exception) { false }
        val locked = try { keyguardManager?.isKeyguardLocked == true } catch (_: Exception) { false }
        return screenOff || locked
    }

    private fun isInPhoneCall(): Boolean {
        val mode = try { audioManager?.mode ?: AudioManager.MODE_NORMAL } catch (_: Exception) { AudioManager.MODE_NORMAL }
        return mode == AudioManager.MODE_IN_CALL ||
            mode == AudioManager.MODE_IN_COMMUNICATION ||
            mode == AudioManager.MODE_RINGTONE
    }

    private fun shouldListenNow(): Boolean {
        return !mainActivityInForeground && isScreenOffOrLocked() && !isInPhoneCall() && hasMicPermission()
    }

    private fun hasMicPermission(): Boolean {
        return ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
    }

    private fun createNotificationChannels() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            val ch = NotificationChannel(
                CHANNEL_ID,
                "Alis Wake Word (สวัสดี อลิส)",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "รอรับคำสั่งปลุก สวัสดี อลิส ขณะหน้าจอล็อค"
                setShowBadge(false)
            }
            nm.createNotificationChannel(ch)

            val alertCh = NotificationChannel(
                WAKE_ALERT_CHANNEL_ID,
                "ปลุก Alis ขณะหน้าจอล็อค",
                NotificationManager.IMPORTANCE_HIGH
            ).apply {
                description = "เปิดหน้าจอ Alis อัตโนมัติเมื่อได้ยินคำปลุก"
                setSound(null, null)
                enableVibration(false)
            }
            nm.createNotificationChannel(alertCh)
        }
    }

    private fun buildOngoingNotification(): Notification {
        val openIntent = Intent(this, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        }
        val pi = PendingIntent.getActivity(
            this, 0, openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle("Alis พร้อมฟังคำสั่งปลุกขณะล็อคจอ")
            .setContentText("พูดว่า \"สวัสดี อลิส\" เมื่อหน้าจอล็อคเพื่อปลุกได้ทันที")
            .setOngoing(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setContentIntent(pi)
            .build()
    }

    private fun promoteToForeground(): Boolean {
        return try {
            val notif = buildOngoingNotification()
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
            } else {
                startForeground(NOTIF_ID, notif)
            }
            isForegroundActive = true
            true
        } catch (_: Exception) {
            false
        }
    }

    private fun muteBeepStreams() {
        val am = audioManager ?: return
        if (!isScreenOffOrLocked()) return
        synchronized(audioLock) {
            val targets = intArrayOf(AudioManager.STREAM_MUSIC, AudioManager.STREAM_SYSTEM)
            for (s in targets) {
                if (s in mutedStreams) continue
                try {
                    if (!am.isStreamMute(s)) {
                        am.adjustStreamVolume(s, AudioManager.ADJUST_MUTE, 0)
                        mutedStreams.add(s)
                    }
                } catch (_: Exception) {}
            }
        }
    }

    private fun unmuteBeepStreams() {
        val am = audioManager ?: return
        synchronized(audioLock) {
            if (mutedStreams.isEmpty()) return
            val it = mutedStreams.iterator()
            while (it.hasNext()) {
                val s = it.next()
                try { am.adjustStreamVolume(s, AudioManager.ADJUST_UNMUTE, 0) } catch (_: Exception) {}
                it.remove()
            }
        }
    }

    private fun scheduleStart(delayMs: Long) {
        handler.removeCallbacksAndMessages(null)
        handler.postDelayed({
            if (shouldListenNow()) startRecognizerInternal()
            else unmuteBeepStreams()
        }, delayMs)
    }

    private fun pauseRecognizer() {
        handler.removeCallbacksAndMessages(null)
        try { speechRecognizer?.cancel() } catch (_: Exception) {}
        unmuteBeepStreams()
    }

    private fun destroyRecognizer() {
        try { speechRecognizer?.destroy() } catch (_: Exception) {}
        speechRecognizer = null
    }

    private fun startRecognizerInternal() {
        if (!shouldListenNow()) {
            pauseRecognizer()
            return
        }
        if (!SpeechRecognizer.isRecognitionAvailable(this)) return

        if (speechRecognizer == null) {
            speechRecognizer = SpeechRecognizer.createSpeechRecognizer(this).apply {
                setRecognitionListener(object : RecognitionListener {
                    override fun onReadyForSpeech(params: Bundle?) { clientErrors = 0 }
                    override fun onBeginningOfSpeech() {}
                    override fun onRmsChanged(rmsdB: Float) {}
                    override fun onBufferReceived(buffer: ByteArray?) {}
                    override fun onEndOfSpeech() {}

                    override fun onPartialResults(partialResults: Bundle?) {
                        val text = partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull().orEmpty()
                        handleHeardText(text, isFinal = false)
                    }

                    override fun onResults(results: Bundle?) {
                        val text = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull().orEmpty()
                        if (!handleHeardText(text, isFinal = true) && shouldListenNow()) {
                            scheduleStart(500L)
                        }
                    }

                    override fun onError(error: Int) {
                        if (!shouldListenNow()) {
                            pauseRecognizer()
                            return
                        }
                        if (error == SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS) {
                            pauseRecognizer()
                            return
                        }
                        if (error == SpeechRecognizer.ERROR_CLIENT || error == SpeechRecognizer.ERROR_RECOGNIZER_BUSY) {
                            clientErrors += 1
                            if (clientErrors >= 2) {
                                clientErrors = 0
                                destroyRecognizer()
                                scheduleStart(1200L)
                                return
                            }
                        }
                        val delay = when (error) {
                            SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> 700L
                            SpeechRecognizer.ERROR_NETWORK, SpeechRecognizer.ERROR_NETWORK_TIMEOUT -> 3000L
                            else -> 1500L
                        }
                        scheduleStart(delay)
                    }

                    override fun onEvent(eventType: Int, params: Bundle?) {}
                })
            }
        }

        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            putExtra(RecognizerIntent.EXTRA_LANGUAGE, "th-TH")
            putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
            putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
            putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_MINIMUM_LENGTH_MILLIS, 12000L)
        }

        try {
            muteBeepStreams()
            speechRecognizer?.startListening(intent)
        } catch (_: Exception) {
            destroyRecognizer()
            if (shouldListenNow()) scheduleStart(1500L)
        }
    }

    private fun handleHeardText(text: String, isFinal: Boolean): Boolean {
        if (!shouldListenNow() || text.isBlank()) return false
        val now = System.currentTimeMillis()
        if ((now - wakeTriggeredRecentlyAt) < 3500L) return false

        val (matched, trailing) = extractWakeCommand(text)
        if (!matched) return false
        if (!isFinal && trailing.isNotEmpty() && trailing.length < 4) return false

        wakeTriggeredRecentlyAt = now
        mainActivityInForeground = true
        pauseRecognizer()
        destroyRecognizer()
        wakeUpMainActivity(trailing)
        return true
    }

    private fun wakeUpMainActivity(trailingCommand: String) {
        try {
            val pm = powerManager ?: (getSystemService(Context.POWER_SERVICE) as PowerManager)
            wakeLock?.let { if (it.isHeld) it.release() }
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "alis:wakeup").apply {
                acquire(10_000L)
            }
        } catch (_: Exception) {}

        val launchIntent = Intent(this, MainActivity::class.java).apply {
            addFlags(
                Intent.FLAG_ACTIVITY_NEW_TASK or
                    Intent.FLAG_ACTIVITY_SINGLE_TOP or
                    Intent.FLAG_ACTIVITY_REORDER_TO_FRONT
            )
            putExtra(EXTRA_WAKE_TRIGGERED, true)
            putExtra(EXTRA_WAKE_COMMAND, trailingCommand)
        }

        try {
            startActivity(launchIntent)
        } catch (_: Exception) {}

        try {
            val fullPi = PendingIntent.getActivity(
                this, 2, launchIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            val wakeNotif = NotificationCompat.Builder(this, WAKE_ALERT_CHANNEL_ID)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle("สวัสดีค่ะ อลิสตื่นแล้ว")
                .setContentText(if (trailingCommand.isNotEmpty()) trailingCommand else "พูดคำสั่งต่อได้เลยค่ะ")
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setCategory(NotificationCompat.CATEGORY_CALL)
                .setAutoCancel(true)
                .setTimeoutAfter(4000L)
                .setFullScreenIntent(fullPi, true)
                .build()
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            nm.notify(WAKE_ALERT_NOTIF_ID, wakeNotif)
        } catch (_: Exception) {}
    }

    private fun stopWakeListening() {
        mainActivityInForeground = true
        pauseRecognizer()
        destroyRecognizer()
        try {
            wakeLock?.let { if (it.isHeld) it.release() }
        } catch (_: Exception) {}
        wakeLock = null
    }

    override fun onDestroy() {
        isForegroundActive = false
        if (receiverRegistered) {
            try { unregisterReceiver(screenReceiver) } catch (_: Exception) {}
            receiverRegistered = false
        }
        stopWakeListening()
        unmuteBeepStreams()
        super.onDestroy()
    }
}
