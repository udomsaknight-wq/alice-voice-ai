package com.alice.voiceai

import android.Manifest
import android.annotation.SuppressLint
import android.app.ActivityManager
import android.app.NotificationManager
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.audiofx.LoudnessEnhancer
import android.net.Uri
import android.os.BatteryManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.speech.tts.Voice
import android.view.KeyEvent
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewAssetLoader
import org.json.JSONObject
import java.util.Locale
import kotlin.math.roundToInt

class MainActivity : AppCompatActivity(), TextToSpeech.OnInitListener {

    private lateinit var webView: WebView
    private lateinit var assetLoader: WebViewAssetLoader
    private lateinit var deviceController: DeviceController

    private var tts: TextToSpeech? = null
    private var bestThaiVoice: Voice? = null
    @Volatile private var ttsReady = false
    @Volatile private var ttsStatus = "initializing"
    @Volatile private var isTtsSpeaking = false
    @Volatile private var isAiThinking = false
    @Volatile private var echoGuardEnabled = true
    @Volatile private var voiceBoostEnabled = false
    @Volatile private var isRequestingRuntimePermission = false
    @Volatile private var isOpeningFileChooser = false

    private var speechRecognizer: SpeechRecognizer? = null
    @Volatile private var continuousListening = false
    @Volatile private var isMicActivelyListening = false
    @Volatile private var isAppInForeground = true
    private var pendingMicMode = 0
    private var consecutiveMicErrors = 0
    private var consecutiveSilentTimeouts = 0
    private var clientBusyErrors = 0
    private var loadedLocalFallback = false
    private var speakSessionCounter = 0L
    private var activeLastUtteranceId: String? = null
    private var pendingSpeakWhenReady: Triple<String, Float, Float>? = null
    private var lastPartialSpeech: String = ""

    // รองรับการแนบรูปภาพและไฟล์ขนาดใหญ่ใน WebView (Samsung Gallery / My Files / Google Drive)
    private var fileChooserCallback: ValueCallback<Array<Uri>>? = null
    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        isOpeningFileChooser = false
        val cb = fileChooserCallback
        fileChooserCallback = null
        if (cb != null) {
            val data = result.data
            var uris = WebChromeClient.FileChooserParams.parseResult(result.resultCode, data)
            if (uris == null && result.resultCode == RESULT_OK && data != null) {
                val clip = data.clipData
                if (clip != null && clip.itemCount > 0) {
                    uris = Array(clip.itemCount) { i -> clip.getItemAt(i).uri }
                } else if (data.data != null) {
                    uris = arrayOf(data.data!!)
                }
            }
            cb.onReceiveValue(uris)
        }
    }

    private var audioManager: AudioManager? = null
    private var audioFocusRequest: AudioFocusRequest? = null
    private var loudnessEnhancer: LoudnessEnhancer? = null
    private val audioLock = Any()
    private val mutedByUsStreams = mutableSetOf<Int>()
    @Volatile private var lastKnownMediaVolumePct = 100
    @Volatile private var lastUserVolumeKeyAt = 0L

    private val mainHandler = Handler(Looper.getMainLooper())
    private val micHandler = Handler(Looper.getMainLooper())
    private var ttsPendingStartRunnable: Runnable? = null
    private var ttsWatchdogRunnable: Runnable? = null
    private var micReadyWatchdogRunnable: Runnable? = null
    private var delayedUnmuteRunnable: Runnable? = null
    private var pendingStartListenRunnable: Runnable? = null
    private var thinkingWatchdogRunnable: Runnable? = null
    private val prefs by lazy { getSharedPreferences("alis_native_prefs", Context.MODE_PRIVATE) }

    private val vercelUrl: String by lazy { BuildConfig.VERCEL_APP_URL.trim().trimEnd('/') }
    private val vercelOrigin: String by lazy { extractOrigin(vercelUrl) }

    companion object {
        private const val REQ_AUDIO_PERM = 1001
        private const val REQ_LOCATION_PERM = 1002
        private const val REQ_CONTACTS_PERM = 1003
        private const val REQ_ASSISTANT_PERMS = 1005

        private const val LOCAL_ASSET_ORIGIN = "https://appassets.androidplatform.net"
        private const val LOCAL_ASSET_URL = "$LOCAL_ASSET_ORIGIN/assets/index.html"
        private const val ECHO_RESUME_DELAY_MS = 480L
        private const val MIC_RELEASE_SETTLE_MS = 160L
        private const val MIC_READY_WATCHDOG_MS = 6000L
        private const val MUTE_SETTLE_BEFORE_START_MS = 65L  // รอ AudioFlinger ปิดเสียง 65ms ก่อนเริ่มฟัง (กันเสียงติ๊งแรกหลุด)
        private const val UNMUTE_AFTER_CANCEL_MS = 340L      // รอเสียงจบไมค์หายสนิทก่อนคืนเสียง (กันเสียงต่องตอนหยุด/หมดเวลา)
        private const val LOUDNESS_BOOST_MB = 500
        private const val MAX_SILENT_TIMEOUTS = 12
        private const val THINKING_WATCHDOG_MS = 40_000L
    }

    private fun extractOrigin(url: String): String {
        if (url.isEmpty()) return ""
        return try {
            val u = Uri.parse(url)
            val scheme = u.scheme ?: return ""
            val host = u.host ?: return ""
            val port = if (u.port != -1) ":${u.port}" else ""
            "$scheme://$host$port".lowercase(Locale.US)
        } catch (_: Exception) {
            ""
        }
    }

    private fun isTrustedOrigin(urlOrOrigin: String): Boolean {
        val origin = extractOrigin(urlOrOrigin)
        if (origin.isEmpty()) return false
        if (origin == LOCAL_ASSET_ORIGIN) return true
        if (vercelOrigin.isNotEmpty() && origin == vercelOrigin) return true
        return false
    }

    private fun updateKeepScreenOn() {
        mainHandler.post {
            if (continuousListening || isTtsSpeaking) {
                window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            } else {
                window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            }
        }
    }

    private fun buildMediaSpeechAttributes(): AudioAttributes {
        return AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_MEDIA)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
            .build()
    }

    private fun canSafelyMuteNotificationStream(am: AudioManager): Boolean {
        return try {
            if (am.ringerMode != AudioManager.RINGER_MODE_NORMAL) return false
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            nm == null || nm.currentInterruptionFilter == NotificationManager.INTERRUPTION_FILTER_ALL
        } catch (_: Exception) {
            false
        }
    }

    /** ปิดเสียงติ๊งไมค์ตลอดช่วงการฟังต่อเนื่อง (คืนค่า true ถ้าเพิ่งปิดเสียงใหม่เพื่อให้รอ AudioFlinger 65ms) */
    private fun muteMicBeepStreams(): Boolean {
        cancelDelayedUnmute()
        val am = audioManager ?: return false
        if (isTtsSpeaking) return false
        val userAdjustingVolume = (System.currentTimeMillis() - lastUserVolumeKeyAt) < 3500L
        var newlyMuted = false
        synchronized(audioLock) {
            if (!userAdjustingVolume && AudioManager.STREAM_MUSIC !in mutedByUsStreams) {
                lastKnownMediaVolumePct = readRawMediaVolumePercent()
            }
            val streams = mutableListOf<Int>()
            if (!userAdjustingVolume) streams.add(AudioManager.STREAM_MUSIC)
            streams.add(AudioManager.STREAM_SYSTEM)
            if (canSafelyMuteNotificationStream(am)) {
                streams.add(AudioManager.STREAM_NOTIFICATION)
            }

            for (stream in streams) {
                if (stream in mutedByUsStreams) continue
                try {
                    if (!am.isStreamMute(stream)) {
                        am.adjustStreamVolume(stream, AudioManager.ADJUST_MUTE, 0)
                        mutedByUsStreams.add(stream)
                        newlyMuted = true
                    }
                } catch (_: Exception) {}
            }
        }
        return newlyMuted
    }

    private fun cancelDelayedUnmute() {
        delayedUnmuteRunnable?.let { mainHandler.removeCallbacks(it) }
        delayedUnmuteRunnable = null
    }

    private fun scheduleDelayedUnmute(delayMs: Long = UNMUTE_AFTER_CANCEL_MS) {
        cancelDelayedUnmute()
        val r = Runnable {
            if (!isMicActivelyListening && (!continuousListening || isAiThinking || !isAppInForeground)) {
                unmuteMicBeepStreams()
            }
        }
        delayedUnmuteRunnable = r
        mainHandler.postDelayed(r, delayMs)
    }

    private fun unmuteMediaStreamOnly() {
        val am = audioManager ?: return
        synchronized(audioLock) {
            if (AudioManager.STREAM_MUSIC in mutedByUsStreams) {
                try {
                    am.adjustStreamVolume(AudioManager.STREAM_MUSIC, AudioManager.ADJUST_UNMUTE, 0)
                } catch (_: Exception) {}
                mutedByUsStreams.remove(AudioManager.STREAM_MUSIC)
            }
        }
    }

    private fun unmuteMicBeepStreams() {
        cancelDelayedUnmute()
        val am = audioManager ?: return
        synchronized(audioLock) {
            if (mutedByUsStreams.isEmpty()) return
            val it = mutedByUsStreams.iterator()
            while (it.hasNext()) {
                val stream = it.next()
                try {
                    am.adjustStreamVolume(stream, AudioManager.ADJUST_UNMUTE, 0)
                } catch (_: Exception) {}
                it.remove()
            }
        }
    }

    private fun prepareLoudAudioOutput() {
        unmuteMicBeepStreams()
        val am = audioManager ?: return
        try {
            if (am.mode == AudioManager.MODE_IN_COMMUNICATION || am.mode == AudioManager.MODE_IN_CALL) {
                am.mode = AudioManager.MODE_NORMAL
            }
        } catch (_: Exception) {}

        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val req = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
                    .setAudioAttributes(buildMediaSpeechAttributes())
                    .setAcceptsDelayedFocusGain(false)
                    .build()
                audioFocusRequest = req
                am.requestAudioFocus(req)
            } else {
                @Suppress("DEPRECATION")
                am.requestAudioFocus(null, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
            }
        } catch (_: Exception) {}

        // เคารพระดับเสียงจากปุ่ม เพิ่ม-ลด เสียงของเครื่อง 100%
        val curVol = try { am.getStreamVolume(AudioManager.STREAM_MUSIC) } catch (_: Exception) { 1 }
        if (voiceBoostEnabled && curVol > 0) {
            enableLoudnessBoost()
        } else {
            disableLoudnessBoost()
        }
    }

    private fun enableLoudnessBoost() {
        try {
            if (loudnessEnhancer == null) {
                loudnessEnhancer = LoudnessEnhancer(0)
            }
            loudnessEnhancer?.setTargetGain(LOUDNESS_BOOST_MB)
            loudnessEnhancer?.enabled = true
        } catch (_: Exception) {
            disableLoudnessBoost()
        }
    }

    private fun disableLoudnessBoost() {
        try {
            loudnessEnhancer?.enabled = false
            loudnessEnhancer?.release()
        } catch (_: Exception) {}
        loudnessEnhancer = null
    }

    private fun abandonSpeechAudioFocus() {
        disableLoudnessBoost()
        val am = audioManager ?: return
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                audioFocusRequest?.let { am.abandonAudioFocusRequest(it) }
                audioFocusRequest = null
            } else {
                @Suppress("DEPRECATION")
                am.abandonAudioFocus(null)
            }
        } catch (_: Exception) {}
    }

    private fun readRawMediaVolumePercent(): Int {
        val am = audioManager ?: return 100
        return try {
            val maxVol = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
            if (maxVol <= 0) 100
            else ((am.getStreamVolume(AudioManager.STREAM_MUSIC) * 100f) / maxVol).roundToInt().coerceIn(0, 100)
        } catch (_: Exception) {
            100
        }
    }

    private fun getMediaVolumePercentInternal(): Int {
        synchronized(audioLock) {
            if (AudioManager.STREAM_MUSIC in mutedByUsStreams) return lastKnownMediaVolumePct
        }
        val pct = readRawMediaVolumePercent()
        lastKnownMediaVolumePct = pct
        return pct
    }

    private fun setMediaVolumePercentInternal(percent: Int): Int {
        val am = audioManager ?: return 100
        return try {
            unmuteMediaStreamOnly()
            val maxVol = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
            if (maxVol <= 0) return 100
            val p = percent.coerceIn(0, 100)
            val target = ((p / 100f) * maxVol).roundToInt().coerceIn(0, maxVol)
            am.setStreamVolume(AudioManager.STREAM_MUSIC, target, 0)
            val res = ((target * 100f) / maxVol).roundToInt().coerceIn(0, 100)
            lastKnownMediaVolumePct = res
            res
        } catch (_: Exception) {
            getMediaVolumePercentInternal()
        }
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (event.action == KeyEvent.ACTION_DOWN &&
            (event.keyCode == KeyEvent.KEYCODE_VOLUME_UP || event.keyCode == KeyEvent.KEYCODE_VOLUME_DOWN)
        ) {
            lastUserVolumeKeyAt = System.currentTimeMillis()
            unmuteMediaStreamOnly()
        }
        return super.dispatchKeyEvent(event)
    }

    private fun loadSavedFlags() {
        try {
            val raw = prefs.getString("cfg_json", null) ?: return
            val obj = JSONObject(raw)
            echoGuardEnabled = obj.optBoolean("echoGuard", true)
            voiceBoostEnabled = obj.optBoolean("voiceBoost", false)
        } catch (_: Exception) {}
    }

    private fun requestPermissionsSafely(perms: Array<String>, reqCode: Int) {
        isRequestingRuntimePermission = true
        ActivityCompat.requestPermissions(this, perms, reqCode)
    }

    private fun releaseMicAndAudioBeforeExternalApp() {
        unmuteMicBeepStreams()
        mainHandler.post { pauseMicInternal() }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        volumeControlStream = AudioManager.STREAM_MUSIC
        audioManager = getSystemService(Context.AUDIO_SERVICE) as AudioManager
        deviceController = DeviceController(this)
        deviceController.warmCachesAsync()
        loadSavedFlags()
        tts = TextToSpeech(this, this)

        assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        webView = WebView(this).apply {
            setBackgroundColor(0xFF050814.toInt())
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.mediaPlaybackRequiresUserGesture = false
            settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            settings.allowFileAccess = false
            // อนุญาต content:// URI ที่ผู้ใช้เลือกผ่าน File Chooser เพื่อให้แนบรูปและไฟล์ขนาดใหญ่จาก Samsung Gallery / My Files ได้ลื่น
            settings.allowContentAccess = true
            settings.builtInZoomControls = false
            settings.displayZoomControls = false
            settings.cacheMode = WebSettings.LOAD_DEFAULT
            addJavascriptInterface(AlisNativeBridge(), "AndroidNative")

            webViewClient = object : WebViewClient() {
                override fun shouldInterceptRequest(view: WebView?, request: WebResourceRequest?): WebResourceResponse? {
                    val uri = request?.url ?: return null
                    return assetLoader.shouldInterceptRequest(uri)
                }

                override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                    val target = request?.url?.toString().orEmpty()
                    if (isTrustedOrigin(target)) return false
                    try {
                        startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(target)))
                    } catch (_: Exception) {}
                    return true
                }

                override fun onPageFinished(view: WebView?, url: String?) {
                    super.onPageFinished(view, url)
                }

                override fun onReceivedError(view: WebView?, request: WebResourceRequest?, error: WebResourceError?) {
                    super.onReceivedError(view, request, error)
                    if (request?.isForMainFrame == true && !loadedLocalFallback) {
                        loadedLocalFallback = true
                        view?.loadUrl(LOCAL_ASSET_URL)
                    }
                }

                override fun onReceivedHttpError(view: WebView?, request: WebResourceRequest?, errorResponse: WebResourceResponse?) {
                    super.onReceivedHttpError(view, request, errorResponse)
                    val code = errorResponse?.statusCode ?: 0
                    if (request?.isForMainFrame == true && code >= 400 && !loadedLocalFallback) {
                        loadedLocalFallback = true
                        view?.loadUrl(LOCAL_ASSET_URL)
                    }
                }

                override fun onRenderProcessGone(view: WebView?, detail: RenderProcessGoneDetail?): Boolean {
                    if (isDestroyed || isFinishing) return true
                    mainHandler.post {
                        if (!isDestroyed && !isFinishing) {
                            try { recreate() } catch (_: Exception) {}
                        }
                    }
                    return true
                }
            }

            webChromeClient = object : WebChromeClient() {
                override fun onPermissionRequest(request: PermissionRequest) {
                    val origin = request.origin?.toString().orEmpty()
                    if (isTrustedOrigin(origin)) request.grant(request.resources) else request.deny()
                }

                override fun onShowFileChooser(
                    webView: WebView?,
                    filePathCallback: ValueCallback<Array<Uri>>?,
                    fileChooserParams: FileChooserParams?
                ): Boolean {
                    fileChooserCallback?.onReceiveValue(null)
                    fileChooserCallback = filePathCallback
                    return try {
                        val acceptTypes = fileChooserParams?.acceptTypes?.filter { it.isNotBlank() }.orEmpty()
                        val chooserIntent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                            addCategory(Intent.CATEGORY_OPENABLE)
                            type = if (acceptTypes.size == 1 && acceptTypes[0].contains("/")) acceptTypes[0] else "*/*"
                            if (acceptTypes.size > 1) {
                                putExtra(Intent.EXTRA_MIME_TYPES, acceptTypes.toTypedArray())
                            }
                            if (fileChooserParams?.mode == FileChooserParams.MODE_OPEN_MULTIPLE) {
                                putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                            }
                        }
                        isOpeningFileChooser = true
                        fileChooserLauncher.launch(chooserIntent)
                        true
                    } catch (_: Exception) {
                        try {
                            val fallback = fileChooserParams?.createIntent() ?: Intent(Intent.ACTION_GET_CONTENT).apply {
                                addCategory(Intent.CATEGORY_OPENABLE)
                                type = "*/*"
                            }
                            isOpeningFileChooser = true
                            fileChooserLauncher.launch(fallback)
                            true
                        } catch (_: Exception) {
                            isOpeningFileChooser = false
                            fileChooserCallback = null
                            false
                        }
                    }
                }
            }
        }

        val rootContainer = FrameLayout(this).apply {
            setBackgroundColor(0xFF050814.toInt())
            addView(
                webView,
                FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.MATCH_PARENT
                )
            )
        }
        setContentView(rootContainer)

        ViewCompat.setOnApplyWindowInsetsListener(rootContainer) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.ime())
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            insets
        }
        try {
            WindowCompat.getInsetsController(window, rootContainer).apply {
                isAppearanceLightStatusBars = false
                isAppearanceLightNavigationBars = false
            }
        } catch (_: Exception) {}

        // โหลด UI จาก Local Assets ใน APK ทันที (<15ms ไม่ค้างจอดำเมื่อเน็ตช้า และตรงรุ่นกับ Native Bridge 100%)
        // ส่วนการเรียก AI, สภาพอากาศ และ Supabase จะเชื่อมต่อกับ vercelUrl ผ่าน getDefaultApiBase() อัตโนมัติ
        loadedLocalFallback = true
        webView.loadUrl(LOCAL_ASSET_URL)

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                webView.evaluateJavascript("window.onNativeBackPress ? window.onNativeBackPress() : false") { res ->
                    if (res != "true") {
                        finish()
                    }
                }
            }
        })
    }

    override fun onResume() {
        super.onResume()
        isAppInForeground = true
        if (fileChooserCallback == null) isOpeningFileChooser = false
        if (::webView.isInitialized) webView.onResume()
        deviceController.refreshLocationAsync()
        if (continuousListening && !isTtsSpeaking && !isAiThinking && !isRequestingRuntimePermission && !isOpeningFileChooser && hasRecordAudioPermission()) {
            scheduleMicRestart(250L)
        }
    }

    override fun onPause() {
        super.onPause()
        isAppInForeground = false
        if (::webView.isInitialized) webView.onPause()
        if (isRequestingRuntimePermission || isOpeningFileChooser) {
            pauseMicInternal()
            unmuteMicBeepStreams()
            return
        }
        if (continuousListening) {
            stopListeningInternal()
            notifyJs("window.onNativeMicSessionEnded && window.onNativeMicSessionEnded('background')")
        }
        stopSpeakingInternal(resumeMic = false)
        unmuteMicBeepStreams()
        updateKeepScreenOn()
    }

    override fun onStop() {
        super.onStop()
        // ด่านสำรอง: คืนเสียงลำโพง/ระบบเสมอเมื่อแอปถูกสลับออกหรือกำลังปัดปิด
        unmuteMicBeepStreams()
    }

    override fun onInit(status: Int) {
        if (status != TextToSpeech.SUCCESS) {
            ttsReady = false
            ttsStatus = "failed"
            pendingSpeakWhenReady = null
            notifyJs("window.onNativeTtsStatus && window.onNativeTtsStatus('failed')")
            notifyJs("window.onNativeSpeakingState && window.onNativeSpeakingState(false)")
            if (continuousListening && isAppInForeground) scheduleMicRestart(150L)
            return
        }

        ttsReady = true
        try {
            tts?.setAudioAttributes(buildMediaSpeechAttributes())
        } catch (_: Exception) {}

        val thaiLocale = Locale.forLanguageTag("th-TH")
        val langResult = tts?.setLanguage(thaiLocale) ?: TextToSpeech.LANG_NOT_SUPPORTED
        if (langResult == TextToSpeech.LANG_MISSING_DATA || langResult == TextToSpeech.LANG_NOT_SUPPORTED) {
            ttsStatus = "no_thai"
            notifyJs("window.onNativeTtsStatus && window.onNativeTtsStatus('no_thai')")
        } else {
            ttsStatus = "ready"
            try {
                val thaiVoices = tts?.voices?.filter { it.locale?.language == "th" }.orEmpty()
                bestThaiVoice = thaiVoices
                    .filter { !it.isNetworkConnectionRequired }
                    .maxByOrNull { it.quality }
                    ?: thaiVoices.maxByOrNull { it.quality }
                bestThaiVoice?.let { tts?.voice = it }
            } catch (_: Exception) {}
            notifyJs("window.onNativeTtsStatus && window.onNativeTtsStatus('ready')")
        }

        tts?.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
            override fun onStart(utteranceId: String?) {
                if (utteranceId == null || !utteranceId.startsWith("s${speakSessionCounter}_")) return
                if (!isTtsSpeaking) {
                    isTtsSpeaking = true
                    updateKeepScreenOn()
                    notifyJs("window.onNativeSpeakingState && window.onNativeSpeakingState(true)")
                }
            }

            override fun onDone(utteranceId: String?) {
                if (utteranceId == activeLastUtteranceId) {
                    onTtsSequenceFinished()
                }
            }

            override fun onError(utteranceId: String?, errorCode: Int) {
                if (utteranceId == activeLastUtteranceId || utteranceId?.startsWith("s${speakSessionCounter}_") == true) {
                    onTtsSequenceFinished()
                }
            }

            @Deprecated("Deprecated in Java")
            override fun onError(utteranceId: String?) {
                if (utteranceId == activeLastUtteranceId || utteranceId?.startsWith("s${speakSessionCounter}_") == true) {
                    onTtsSequenceFinished()
                }
            }
        })

        pendingSpeakWhenReady?.let { (text, rate, pitch) ->
            pendingSpeakWhenReady = null
            mainHandler.post {
                speakSessionCounter += 1
                executeSpeak(speakSessionCounter, text, rate, pitch)
            }
        }
    }

    private fun cancelTtsTimers() {
        ttsPendingStartRunnable?.let { mainHandler.removeCallbacks(it) }
        ttsPendingStartRunnable = null
        ttsWatchdogRunnable?.let { mainHandler.removeCallbacks(it) }
        ttsWatchdogRunnable = null
    }

    private fun onTtsSequenceFinished() {
        mainHandler.post {
            cancelTtsTimers()
            activeLastUtteranceId = null
            val wasSpeaking = isTtsSpeaking
            isTtsSpeaking = false
            abandonSpeechAudioFocus()
            updateKeepScreenOn()
            if (wasSpeaking) {
                notifyJs("window.onNativeSpeakingState && window.onNativeSpeakingState(false)")
            }
            if (continuousListening && isAppInForeground) {
                scheduleMicRestart(ECHO_RESUME_DELAY_MS)
            }
        }
    }

    private fun stopSpeakingInternal(resumeMic: Boolean) {
        mainHandler.post {
            cancelTtsTimers()
            pendingSpeakWhenReady = null
            speakSessionCounter += 1
            activeLastUtteranceId = null
            val wasSpeaking = isTtsSpeaking
            isTtsSpeaking = false
            try { tts?.stop() } catch (_: Exception) {}
            abandonSpeechAudioFocus()
            updateKeepScreenOn()
            if (wasSpeaking) {
                notifyJs("window.onNativeSpeakingState && window.onNativeSpeakingState(false)")
            }
            if (resumeMic && continuousListening && isAppInForeground) {
                pauseMicInternal()
                scheduleMicRestart(ECHO_RESUME_DELAY_MS)
            }
        }
    }

    private fun notifyJs(script: String) {
        mainHandler.post {
            if (::webView.isInitialized && !isDestroyed) {
                webView.evaluateJavascript(script, null)
            }
        }
    }

    private fun splitNaturalPhrases(text: String): List<String> {
        val maxLen = (TextToSpeech.getMaxSpeechInputLength() - 100).coerceIn(200, 3500)
        val cleaned = text
            .replace(Regex("[*#_`~>•|\\\\]+"), " ")
            .replace(Regex("[\\u2500-\\u257F]+"), " ")
            .replace(Regex("[-–—―_=~•·]{2,}"), " ")
            .replace(Regex("(?:^|\\s)[-–—―]+(?=\\s|$)"), " ")
            .replace(Regex("\\.{2,}|…"), " ")
            .trim()
        if (cleaned.isEmpty()) return emptyList()
        val prepared = cleaned.replace(Regex("([.!?。])\\s+"), "$1\n")
        val rawChunks = prepared.split(Regex("\\n+|\\s{2,}"))
            .map { it.trim() }
            .filter { it.isNotEmpty() }
        val result = mutableListOf<String>()
        for (chunk in rawChunks) {
            if (chunk.length <= 140) {
                result.add(chunk)
            } else {
                val words = chunk.split(Regex("\\s+"))
                var current = StringBuilder()
                for (w in words) {
                    if (w.length > maxLen) {
                        if (current.isNotEmpty()) {
                            result.add(current.toString().trim())
                            current = StringBuilder()
                        }
                        var i = 0
                        while (i < w.length) {
                            result.add(w.substring(i, minOf(i + 150, w.length)))
                            i += 150
                        }
                        continue
                    }
                    if (current.length + w.length + 1 > 120 && current.isNotEmpty()) {
                        result.add(current.toString().trim())
                        current = StringBuilder(w)
                    } else {
                        if (current.isNotEmpty()) current.append(" ")
                        current.append(w)
                    }
                }
                if (current.isNotEmpty()) result.add(current.toString().trim())
            }
        }
        return if (result.isNotEmpty()) result else listOf(cleaned.take(maxLen))
    }

    private fun hasRecordAudioPermission(): Boolean {
        return ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
    }

    private fun ensureMicPermission(): Boolean {
        val granted = hasRecordAudioPermission()
        if (!granted) {
            requestPermissionsSafely(arrayOf(Manifest.permission.RECORD_AUDIO), REQ_AUDIO_PERM)
        }
        return granted
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        isRequestingRuntimePermission = false
        val granted = grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED
        when (requestCode) {
            REQ_AUDIO_PERM -> {
                if (granted) {
                    if (continuousListening && isAppInForeground && pendingMicMode == 0) {
                        startListeningInternal()
                    }
                } else {
                    continuousListening = false
                    updateKeepScreenOn()
                    notifyJs("window.onNativeMicSessionEnded && window.onNativeMicSessionEnded('permission')")
                }
            }
            REQ_LOCATION_PERM -> {
                if (granted) deviceController.refreshLocationAsync()
                notifyJs("window.onNativePermissionResult && window.onNativePermissionResult('location', $granted)")
            }
            REQ_CONTACTS_PERM -> {
                notifyJs("window.onNativePermissionResult && window.onNativePermissionResult('contacts', $granted)")
            }
            REQ_ASSISTANT_PERMS -> {
                deviceController.warmCachesAsync()
                notifyJs("window.onNativePermissionResult && window.onNativePermissionResult('assistant', true)")
            }
        }
    }

    private fun cancelMicWatchdog() {
        micReadyWatchdogRunnable?.let { micHandler.removeCallbacks(it) }
        micReadyWatchdogRunnable = null
    }

    private fun cancelPendingStartListen() {
        pendingStartListenRunnable?.let { micHandler.removeCallbacks(it) }
        pendingStartListenRunnable = null
    }

    private fun destroySpeechRecognizer() {
        cancelMicWatchdog()
        cancelPendingStartListen()
        isMicActivelyListening = false
        try { speechRecognizer?.destroy() } catch (_: Exception) {}
        speechRecognizer = null
    }

    private fun pauseMicInternal() {
        cancelMicWatchdog()
        cancelPendingStartListen()
        micHandler.removeCallbacksAndMessages(null)
        isMicActivelyListening = false
        try {
            speechRecognizer?.cancel()
        } catch (_: Exception) {}
        notifyJs("window.onNativeMicLevel && window.onNativeMicLevel(0)")
    }

    private fun scheduleMicRestart(delayMs: Long) {
        micHandler.removeCallbacksAndMessages(null)
        micHandler.postDelayed({
            if (continuousListening && isAppInForeground && !isAiThinking && !(echoGuardEnabled && isTtsSpeaking)) {
                startListeningInternal()
            }
        }, delayMs)
    }

    private fun startListeningInternal() {
        mainHandler.post {
            if (!continuousListening || !isAppInForeground || isAiThinking) return@post
            if (echoGuardEnabled && isTtsSpeaking) return@post
            if (!SpeechRecognizer.isRecognitionAvailable(this)) {
                continuousListening = false
                updateKeepScreenOn()
                notifyJs("window.onNativeMicSessionEnded && window.onNativeMicSessionEnded('unavailable')")
                return@post
            }
            if (speechRecognizer == null) {
                speechRecognizer = try {
                    SpeechRecognizer.createSpeechRecognizer(this).apply {
                        setRecognitionListener(object : RecognitionListener {
                            override fun onReadyForSpeech(params: Bundle?) {
                                cancelMicWatchdog()
                                isMicActivelyListening = true
                                consecutiveMicErrors = 0
                                clientBusyErrors = 0
                            }
                            override fun onBeginningOfSpeech() {}
                            override fun onRmsChanged(rmsdB: Float) {
                                val norm = ((rmsdB + 2f) / 12f).coerceIn(0f, 1f)
                                notifyJs("window.onNativeMicLevel && window.onNativeMicLevel($norm)")
                            }
                            override fun onBufferReceived(buffer: ByteArray?) {}
                            override fun onEndOfSpeech() {
                                isMicActivelyListening = false
                                notifyJs("window.onNativeMicLevel && window.onNativeMicLevel(0)")
                            }
                            override fun onError(error: Int) {
                                cancelMicWatchdog()
                                isMicActivelyListening = false
                                notifyJs("window.onNativeMicLevel && window.onNativeMicLevel(0)")
                                if (!continuousListening || !isAppInForeground || isAiThinking) return
                                if (echoGuardEnabled && isTtsSpeaking) return

                                when (error) {
                                    SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> {
                                        stopListeningInternal()
                                        notifyJs("window.onNativeMicSessionEnded && window.onNativeMicSessionEnded('permission')")
                                        return
                                    }
                                    SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED,
                                    SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE -> {
                                        stopListeningInternal()
                                        notifyJs("window.onNativeMicSessionEnded && window.onNativeMicSessionEnded('language')")
                                        return
                                    }
                                    SpeechRecognizer.ERROR_NO_MATCH,
                                    SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> {
                                        // หากมีข้อความที่ฟังได้บางส่วนอยู่แล้ว ส่งให้ AI ตอบทันที ไม่ทิ้งคำพูดผู้ใช้
                                        val fallbackPartial = lastPartialSpeech.trim()
                                        lastPartialSpeech = ""
                                        if (fallbackPartial.isNotEmpty()) {
                                            consecutiveSilentTimeouts = 0
                                            notifyJs("window.onNativeFinalSpeech && window.onNativeFinalSpeech(${JSONObject.quote(fallbackPartial)})")
                                            scheduleMicRestart(1600L)
                                            return
                                        }
                                        consecutiveSilentTimeouts += 1
                                        if (consecutiveSilentTimeouts >= MAX_SILENT_TIMEOUTS) {
                                            stopListeningInternal()
                                            notifyJs("window.onNativeMicSessionEnded && window.onNativeMicSessionEnded('idle')")
                                            return
                                        }
                                        val delay = if (consecutiveSilentTimeouts <= 3) 480L else 1000L
                                        scheduleMicRestart(delay)
                                        return
                                    }
                                    SpeechRecognizer.ERROR_RECOGNIZER_BUSY,
                                    SpeechRecognizer.ERROR_CLIENT -> {
                                        clientBusyErrors += 1
                                        if (clientBusyErrors >= 2) {
                                            clientBusyErrors = 0
                                            destroySpeechRecognizer()
                                            scheduleMicRestart(450L)
                                        } else {
                                            try { speechRecognizer?.cancel() } catch (_: Exception) {}
                                            scheduleMicRestart(650L)
                                        }
                                        return
                                    }
                                }

                                consecutiveMicErrors += 1
                                if (error == SpeechRecognizer.ERROR_AUDIO && consecutiveMicErrors >= 3) {
                                    stopListeningInternal()
                                    notifyJs("window.onNativeMicSessionEnded && window.onNativeMicSessionEnded('audio')")
                                    return
                                }
                                if (consecutiveMicErrors >= 6) {
                                    stopListeningInternal()
                                    notifyJs("window.onNativeMicSessionEnded && window.onNativeMicSessionEnded('error')")
                                    return
                                }
                                val delayMs = if (consecutiveMicErrors >= 3) 1300L else 500L
                                scheduleMicRestart(delayMs)
                            }
                            override fun onResults(results: Bundle?) {
                                cancelMicWatchdog()
                                isMicActivelyListening = false
                                consecutiveMicErrors = 0
                                consecutiveSilentTimeouts = 0
                                clientBusyErrors = 0
                                notifyJs("window.onNativeMicLevel && window.onNativeMicLevel(0)")
                                val finalText = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()?.trim().orEmpty()
                                val text = finalText.ifEmpty { lastPartialSpeech.trim() }
                                lastPartialSpeech = ""
                                if (text.isNotEmpty()) {
                                    notifyJs("window.onNativeFinalSpeech && window.onNativeFinalSpeech(${JSONObject.quote(text)})")
                                    scheduleMicRestart(1600L)
                                } else if (continuousListening && isAppInForeground && !isAiThinking && !(echoGuardEnabled && isTtsSpeaking)) {
                                    scheduleMicRestart(300L)
                                }
                            }
                            override fun onPartialResults(partialResults: Bundle?) {
                                cancelMicWatchdog()
                                val text = partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()?.trim().orEmpty()
                                if (text.isNotEmpty()) {
                                    lastPartialSpeech = text
                                    consecutiveSilentTimeouts = 0
                                    notifyJs("window.onNativePartialSpeech && window.onNativePartialSpeech(${JSONObject.quote(text)})")
                                }
                            }
                            override fun onEvent(eventType: Int, params: Bundle?) {}
                        })
                    }
                } catch (_: Exception) {
                    null
                }
                if (speechRecognizer == null) {
                    scheduleMicRestart(800L)
                    return@post
                }
            }
            val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
                putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                putExtra(RecognizerIntent.EXTRA_LANGUAGE, "th-TH")
                putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
                putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
                // ไม่ตั้ง minimum utterance length เพื่อส่งคำพูดผู้ใช้ทันทีที่หยุดพูด (1.5 วิ)
                putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, 1500)
                putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS, 1200)
            }
            val launchRecognizer = Runnable {
                if (!continuousListening || !isAppInForeground || isAiThinking || (echoGuardEnabled && isTtsSpeaking)) return@Runnable
                try {
                    lastPartialSpeech = ""
                    isMicActivelyListening = true
                    speechRecognizer?.startListening(intent)
                    cancelMicWatchdog()
                    val wd = Runnable {
                        if (continuousListening && isAppInForeground && isMicActivelyListening && !isAiThinking && !(echoGuardEnabled && isTtsSpeaking)) {
                            destroySpeechRecognizer()
                            scheduleMicRestart(450L)
                        }
                    }
                    micReadyWatchdogRunnable = wd
                    micHandler.postDelayed(wd, MIC_READY_WATCHDOG_MS)
                } catch (_: Exception) {
                    isMicActivelyListening = false
                    destroySpeechRecognizer()
                    scheduleMicRestart(600L)
                }
            }
            val newlyMuted = muteMicBeepStreams()
            cancelPendingStartListen()
            if (newlyMuted) {
                pendingStartListenRunnable = launchRecognizer
                micHandler.postDelayed(launchRecognizer, MUTE_SETTLE_BEFORE_START_MS)
            } else {
                launchRecognizer.run()
            }
        }
    }

    private fun stopListeningInternal() {
        continuousListening = false
        consecutiveMicErrors = 0
        consecutiveSilentTimeouts = 0
        clientBusyErrors = 0
        updateKeepScreenOn()
        mainHandler.post {
            pauseMicInternal()
            // รอเสียงจบไมค์ 340ms ให้เงียบสนิทก่อนคืนเสียง (ไม่ให้เสียงต่องหลุดออกลำโพง)
            scheduleDelayedUnmute(UNMUTE_AFTER_CANCEL_MS)
        }
    }

    private fun executeSpeak(session: Long, text: String, rate: Float, pitch: Float) {
        if (session != speakSessionCounter || isDestroyed) return
        val phrases = splitNaturalPhrases(text)
        if (phrases.isEmpty()) {
            onTtsSequenceFinished()
            return
        }

        prepareLoudAudioOutput()
        isTtsSpeaking = true
        updateKeepScreenOn()
        notifyJs("window.onNativeSpeakingState && window.onNativeSpeakingState(true)")

        try { tts?.setAudioAttributes(buildMediaSpeechAttributes()) } catch (_: Exception) {}
        tts?.setSpeechRate(rate.coerceIn(0.6f, 1.8f))
        tts?.setPitch(pitch.coerceIn(0.6f, 1.8f))

        val isThai = text.any { it in '\u0E00'..'\u0E7F' }
        try {
            if (isThai) {
                if (bestThaiVoice != null) tts?.voice = bestThaiVoice
                else tts?.language = Locale.forLanguageTag("th-TH")
            } else {
                tts?.language = Locale.US
            }
        } catch (_: Exception) {
            try { tts?.language = Locale.forLanguageTag("th-TH") } catch (_: Exception) {}
        }

        val ttsParams = Bundle().apply {
            putFloat(TextToSpeech.Engine.KEY_PARAM_VOLUME, 1.0f)
            putInt(TextToSpeech.Engine.KEY_PARAM_STREAM, AudioManager.STREAM_MUSIC)
        }

        val lastIdx = phrases.size - 1
        val lastUid = "s${session}_${lastIdx}"
        activeLastUtteranceId = lastUid

        var speakFailed = false
        phrases.forEachIndexed { idx, phrase ->
            val uid = "s${session}_${idx}"
            val queueMode = if (idx == 0) TextToSpeech.QUEUE_FLUSH else TextToSpeech.QUEUE_ADD
            val rc = tts?.speak(phrase, queueMode, ttsParams, uid) ?: TextToSpeech.ERROR
            if (rc == TextToSpeech.ERROR && idx == 0) speakFailed = true
            if (!speakFailed && idx < lastIdx) {
                tts?.playSilentUtterance(180L, TextToSpeech.QUEUE_ADD, "s${session}_p_${idx}")
            }
        }

        if (speakFailed) {
            onTtsSequenceFinished()
            try { tts?.shutdown() } catch (_: Exception) {}
            ttsReady = false
            ttsStatus = "initializing"
            tts = TextToSpeech(this, this)
            return
        }

        val estMs = ((text.length * 150L) / rate.coerceIn(0.6f, 1.8f)).toLong().coerceIn(3500L, 90000L) + 3500L
        val watchdog = Runnable {
            if (session == speakSessionCounter && isTtsSpeaking && tts?.isSpeaking != true) {
                onTtsSequenceFinished()
            }
        }
        ttsWatchdogRunnable = watchdog
        mainHandler.postDelayed(watchdog, estMs)
    }

    inner class AlisNativeBridge {
        @JavascriptInterface
        fun saveNativeConfig(jsonStr: String) {
            prefs.edit().putString("cfg_json", jsonStr).apply()
            try {
                val obj = JSONObject(jsonStr)
                echoGuardEnabled = obj.optBoolean("echoGuard", true)
                voiceBoostEnabled = obj.optBoolean("voiceBoost", false)
                val key = obj.optString("apiKey", "")
                if (key.isNotBlank()) prefs.edit().putString("api_key", key).apply()
                else prefs.edit().remove("api_key").apply()
            } catch (_: Exception) {}
        }

        @JavascriptInterface
        fun getNativeConfig(): String = prefs.getString("cfg_json", "") ?: ""

        @JavascriptInterface
        fun getDefaultApiBase(): String = vercelUrl

        @JavascriptInterface
        fun getAppVersion(): String = BuildConfig.VERSION_NAME

        @JavascriptInterface
        fun getTtsStatus(): String = ttsStatus

        @JavascriptInterface
        fun getSavedApiKey(): String = prefs.getString("api_key", "") ?: ""

        @JavascriptInterface
        fun hasMicPermission(): Boolean = hasRecordAudioPermission()

        @JavascriptInterface
        fun getMediaVolume(): Int = getMediaVolumePercentInternal()

        @JavascriptInterface
        fun setMediaVolume(percent: Int): Int = setMediaVolumePercentInternal(percent)

        @JavascriptInterface
        fun getDeviceStatus(): String {
            val bm = getSystemService(Context.BATTERY_SERVICE) as BatteryManager
            val bat = bm.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY).coerceIn(0, 100)
            val am = getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
            val mi = ActivityManager.MemoryInfo()
            am.getMemoryInfo(mi)
            return JSONObject()
                .put("battery", bat)
                .put("availRamMb", mi.availMem / (1024 * 1024))
                .put("volume", getMediaVolumePercentInternal())
                .toString()
        }

        /* ---------------- Device Control (Samsung S24 Ultra Apps, Nearby Maps, Calls, GPS, Export) ---------------- */

        @JavascriptInterface
        fun listInstalledApps(): String = deviceController.listInstalledAppsJson().toString()

        @JavascriptInterface
        fun openApp(query: String): String {
            releaseMicAndAudioBeforeExternalApp()
            return deviceController.openApp(query).toString()
        }

        @JavascriptInterface
        fun searchNearbyMaps(query: String, autoNavigate: Boolean): String {
            releaseMicAndAudioBeforeExternalApp()
            return deviceController.searchNearbyMaps(query, autoNavigate).toString()
        }

        @JavascriptInterface
        fun navigateMaps(destination: String, mode: String): String {
            releaseMicAndAudioBeforeExternalApp()
            return deviceController.navigateMaps(destination, mode).toString()
        }

        @JavascriptInterface
        fun callContact(query: String): String {
            releaseMicAndAudioBeforeExternalApp()
            val res = deviceController.callContact(query)
            if (res.optString("needsPermission") == "contacts") {
                mainHandler.post {
                    requestPermissionsSafely(
                        arrayOf(Manifest.permission.READ_CONTACTS, Manifest.permission.CALL_PHONE),
                        REQ_CONTACTS_PERM
                    )
                }
            }
            return res.toString()
        }

        @JavascriptInterface
        fun getCachedLocationSilent(): String = deviceController.getCachedLocationInstant().toString()

        @JavascriptInterface
        fun getDeviceLocation(): String {
            val res = deviceController.getLocationJson()
            if (res.optString("needsPermission") == "location") {
                mainHandler.post {
                    requestPermissionsSafely(
                        arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION),
                        REQ_LOCATION_PERM
                    )
                }
            }
            return res.toString()
        }

        @JavascriptInterface
        fun setAlarm(hour: Int, minute: Int, label: String): String {
            releaseMicAndAudioBeforeExternalApp()
            return deviceController.setAlarm(hour, minute, label).toString()
        }

        @JavascriptInterface
        fun toggleFlashlight(on: Boolean): String = deviceController.toggleFlashlight(on).toString()

        @JavascriptInterface
        fun openUrl(url: String): String {
            releaseMicAndAudioBeforeExternalApp()
            return deviceController.openUrl(url).toString()
        }

        @JavascriptInterface
        fun copyToClipboard(text: String): Boolean {
            return try {
                val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                cm.setPrimaryClip(ClipData.newPlainText("Alis Voice AI", text))
                true
            } catch (_: Exception) {
                false
            }
        }

        @JavascriptInterface
        fun shareText(title: String, text: String): Boolean {
            return try {
                val sendIntent = Intent(Intent.ACTION_SEND).apply {
                    type = "text/plain"
                    putExtra(Intent.EXTRA_SUBJECT, title.ifBlank { "Alis Voice AI Export" })
                    putExtra(Intent.EXTRA_TEXT, text)
                }
                val chooser = Intent.createChooser(sendIntent, title.ifBlank { "ส่งออกข้อความจาก Alis" })
                chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                startActivity(chooser)
                true
            } catch (_: Exception) {
                false
            }
        }

        @JavascriptInterface
        fun requestAssistantPermissions() {
            mainHandler.post {
                val perms = mutableListOf(
                    Manifest.permission.RECORD_AUDIO,
                    Manifest.permission.ACCESS_FINE_LOCATION,
                    Manifest.permission.ACCESS_COARSE_LOCATION,
                    Manifest.permission.READ_CONTACTS,
                    Manifest.permission.CALL_PHONE
                )
                val missing = perms.filter {
                    ContextCompat.checkSelfPermission(this@MainActivity, it) != PackageManager.PERMISSION_GRANTED
                }
                if (missing.isNotEmpty()) {
                    requestPermissionsSafely(missing.toTypedArray(), REQ_ASSISTANT_PERMS)
                } else {
                    deviceController.warmCachesAsync()
                    notifyJs("window.onNativePermissionResult && window.onNativePermissionResult('assistant', true)")
                }
            }
        }

        /* ---------------- Mic & Speech ---------------- */

        @JavascriptInterface
        fun setThinkingState(thinking: Boolean) {
            isAiThinking = thinking
            mainHandler.post {
                thinkingWatchdogRunnable?.let { mainHandler.removeCallbacks(it) }
                thinkingWatchdogRunnable = null
                if (thinking) {
                    // กันสถานะ "กำลังคิด" ค้างถาวรหาก JS เกิด error กลางทาง: ปลดล็อกอัตโนมัติหลัง 40 วินาที
                    val wd = Runnable {
                        if (isAiThinking) {
                            isAiThinking = false
                            if (continuousListening && isAppInForeground && !isTtsSpeaking) scheduleMicRestart(300L)
                        }
                    }
                    thinkingWatchdogRunnable = wd
                    mainHandler.postDelayed(wd, THINKING_WATCHDOG_MS)
                    // พักไมค์ระหว่างรอ AI คิด และคงปิดเสียงติ๊งไว้ 340ms เพื่อไม่ให้เสียง cancel ดังออกลำโพง
                    pauseMicInternal()
                    scheduleDelayedUnmute(UNMUTE_AFTER_CANCEL_MS)
                } else if (continuousListening && isAppInForeground && !isTtsSpeaking && pendingSpeakWhenReady == null) {
                    scheduleMicRestart(350L)
                }
            }
        }

        @JavascriptInterface
        fun startContinuousMicSession(mode: Int) {
            mainHandler.post {
                continuousListening = true
                pendingMicMode = mode
                consecutiveMicErrors = 0
                consecutiveSilentTimeouts = 0
                clientBusyErrors = 0
                updateKeepScreenOn()
                if (ensureMicPermission() && isAppInForeground && mode == 0) {
                    startListeningInternal()
                }
            }
        }

        @JavascriptInterface
        fun stopContinuousMicSession() {
            stopListeningInternal()
        }

        @JavascriptInterface
        fun speak(text: String, rate: Float, pitch: Float) {
            if (!ttsReady) {
                if (ttsStatus == "initializing") {
                    pendingSpeakWhenReady = Triple(text, rate, pitch)
                    return
                }
                notifyJs("window.onNativeSpeakingState && window.onNativeSpeakingState(false)")
                notifyJs("window.onNativeTtsStatus && window.onNativeTtsStatus(${JSONObject.quote(ttsStatus)})")
                if (continuousListening && isAppInForeground && !isAiThinking) scheduleMicRestart(150L)
                return
            }
            mainHandler.post {
                cancelTtsTimers()
                speakSessionCounter += 1
                val session = speakSessionCounter
                val wasMicActive = isMicActivelyListening
                if (echoGuardEnabled && (wasMicActive || continuousListening)) {
                    pauseMicInternal()
                }
                // ป้องกัน setThinkingState(false) ที่ตามมาติดๆ ไปสั่งเปิดไมค์แข่งกับ TTS
                isTtsSpeaking = true
                if (wasMicActive) {
                    val startRun = Runnable { executeSpeak(session, text, rate, pitch) }
                    ttsPendingStartRunnable = startRun
                    mainHandler.postDelayed(startRun, MIC_RELEASE_SETTLE_MS)
                } else {
                    executeSpeak(session, text, rate, pitch)
                }
            }
        }

        @JavascriptInterface
        fun stopSpeaking() {
            stopSpeakingInternal(resumeMic = true)
        }

        @JavascriptInterface
        fun cancelSpeakingSilently() {
            stopSpeakingInternal(resumeMic = false)
        }
    }

    override fun onDestroy() {
        fileChooserCallback?.onReceiveValue(null)
        fileChooserCallback = null
        cancelTtsTimers()
        cancelMicWatchdog()
        stopListeningInternal()
        unmuteMicBeepStreams()
        abandonSpeechAudioFocus()
        if (::deviceController.isInitialized) deviceController.shutdown()
        micHandler.removeCallbacksAndMessages(null)
        mainHandler.removeCallbacksAndMessages(null)
        destroySpeechRecognizer()
        try {
            tts?.stop()
            tts?.shutdown()
        } catch (_: Exception) {}
        tts = null
        if (::webView.isInitialized) {
            try {
                webView.stopLoading()
                webView.removeJavascriptInterface("AndroidNative")
                (webView.parent as? ViewGroup)?.removeView(webView)
                webView.destroy()
            } catch (_: Exception) {}
        }
        super.onDestroy()
    }
}
