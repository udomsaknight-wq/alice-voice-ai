package com.alice.voiceai

import android.Manifest
import android.annotation.SuppressLint
import android.app.ActivityManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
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
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.webkit.WebViewAssetLoader
import org.json.JSONObject
import java.util.Locale

class MainActivity : AppCompatActivity(), TextToSpeech.OnInitListener {

    private lateinit var webView: WebView
    private lateinit var assetLoader: WebViewAssetLoader
    private var tts: TextToSpeech? = null
    private var bestThaiVoice: Voice? = null
    @Volatile private var ttsReady = false
    @Volatile private var ttsStatus = "initializing"
    @Volatile private var isTtsSpeaking = false
    @Volatile private var echoGuardEnabled = true

    private var speechRecognizer: SpeechRecognizer? = null
    @Volatile private var continuousListening = false
    @Volatile private var isAppInForeground = true
    private var consecutiveMicErrors = 0
    private var loadedLocalFallback = false
    private var speakSessionCounter = 0L
    private var activeLastUtteranceId: String? = null

    private var audioManager: AudioManager? = null
    private var audioFocusRequest: AudioFocusRequest? = null

    private val mainHandler = Handler(Looper.getMainLooper())
    private val micHandler = Handler(Looper.getMainLooper())
    private val prefs by lazy { getSharedPreferences("alis_native_prefs", Context.MODE_PRIVATE) }

    private val vercelUrl: String by lazy { BuildConfig.VERCEL_APP_URL.trim().trimEnd('/') }
    private val vercelOrigin: String by lazy { extractOrigin(vercelUrl) }

    companion object {
        private const val REQ_AUDIO_PERM = 1001
        private const val LOCAL_ASSET_ORIGIN = "https://appassets.androidplatform.net"
        private const val LOCAL_ASSET_URL = "$LOCAL_ASSET_ORIGIN/assets/index.html"
        private const val ECHO_RESUME_DELAY_MS = 550L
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

    private fun isNetworkAvailable(): Boolean {
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        val net = cm.activeNetwork ?: return false
        val caps = cm.getNetworkCapabilities(net) ?: return false
        return caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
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

    private fun requestSpeechAudioFocus() {
        val am = audioManager ?: return
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val attrs = AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_ASSISTANT)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build()
                val req = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
                    .setAudioAttributes(attrs)
                    .setAcceptsDelayedFocusGain(false)
                    .build()
                audioFocusRequest = req
                am.requestAudioFocus(req)
            } else {
                @Suppress("DEPRECATION")
                am.requestAudioFocus(null, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
            }
        } catch (_: Exception) {}
    }

    private fun abandonSpeechAudioFocus() {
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

    private fun loadSavedEchoGuard() {
        try {
            val raw = prefs.getString("cfg_json", null) ?: return
            echoGuardEnabled = JSONObject(raw).optBoolean("echoGuard", true)
        } catch (_: Exception) {}
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        audioManager = getSystemService(Context.AUDIO_SERVICE) as AudioManager
        loadSavedEchoGuard()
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
            settings.allowContentAccess = false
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
                    // เปิดลิงก์ภายนอกด้วยเบราว์เซอร์ เพื่อไม่ให้เว็บภายนอกเข้าถึง AndroidNative bridge
                    try {
                        startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(target)))
                    } catch (_: Exception) {}
                    return true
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
            }

            webChromeClient = object : WebChromeClient() {
                override fun onPermissionRequest(request: PermissionRequest) {
                    val origin = request.origin?.toString().orEmpty()
                    if (isTrustedOrigin(origin)) request.grant(request.resources) else request.deny()
                }
            }
        }
        setContentView(webView)

        if (vercelUrl.startsWith("https://") && isNetworkAvailable()) {
            loadedLocalFallback = false
            webView.loadUrl(vercelUrl)
        } else {
            loadedLocalFallback = true
            webView.loadUrl(LOCAL_ASSET_URL)
        }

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
        if (::webView.isInitialized) webView.onResume()
    }

    override fun onPause() {
        super.onPause()
        isAppInForeground = false
        if (::webView.isInitialized) webView.onPause()
        if (continuousListening) {
            stopListeningInternal()
            notifyJs("window.onNativeMicSessionEnded && window.onNativeMicSessionEnded('background')")
        }
        if (isTtsSpeaking) {
            stopSpeakingInternal(resumeMic = false)
        }
        updateKeepScreenOn()
    }

    override fun onInit(status: Int) {
        if (status != TextToSpeech.SUCCESS) {
            ttsReady = false
            ttsStatus = "failed"
            notifyJs("window.onNativeTtsStatus && window.onNativeTtsStatus('failed')")
            return
        }

        ttsReady = true
        val thaiLocale = Locale("th", "TH")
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
    }

    private fun onTtsSequenceFinished() {
        mainHandler.post {
            activeLastUtteranceId = null
            val wasSpeaking = isTtsSpeaking
            isTtsSpeaking = false
            abandonSpeechAudioFocus()
            updateKeepScreenOn()
            if (wasSpeaking) {
                notifyJs("window.onNativeSpeakingState && window.onNativeSpeakingState(false)")
            }
            if (continuousListening && isAppInForeground && echoGuardEnabled) {
                scheduleMicRestart(ECHO_RESUME_DELAY_MS)
            }
        }
    }

    private fun stopSpeakingInternal(resumeMic: Boolean) {
        mainHandler.post {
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
        val prepared = text.replace(Regex("([.!?。…])\\s+"), "$1\n")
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
        return if (result.isNotEmpty()) result else listOf(text.take(maxLen))
    }

    private fun ensureMicPermission(): Boolean {
        val granted = ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        if (!granted) {
            ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.RECORD_AUDIO), REQ_AUDIO_PERM)
        }
        return granted
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == REQ_AUDIO_PERM) {
            if (grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
                if (continuousListening && isAppInForeground) startListeningInternal()
            } else {
                continuousListening = false
                updateKeepScreenOn()
                notifyJs("window.onNativeMicSessionEnded && window.onNativeMicSessionEnded('permission')")
            }
        }
    }

    private fun pauseMicInternal() {
        micHandler.removeCallbacksAndMessages(null)
        try { speechRecognizer?.cancel() } catch (_: Exception) {}
        notifyJs("window.onNativeMicLevel && window.onNativeMicLevel(0)")
    }

    private fun scheduleMicRestart(delayMs: Long) {
        micHandler.removeCallbacksAndMessages(null)
        micHandler.postDelayed({
            if (continuousListening && isAppInForeground && !(echoGuardEnabled && isTtsSpeaking)) {
                startListeningInternal()
            }
        }, delayMs)
    }

    private fun startListeningInternal() {
        mainHandler.post {
            if (!continuousListening || !isAppInForeground) return@post
            if (echoGuardEnabled && isTtsSpeaking) return@post
            if (!SpeechRecognizer.isRecognitionAvailable(this)) {
                continuousListening = false
                updateKeepScreenOn()
                notifyJs("window.onNativeMicSessionEnded && window.onNativeMicSessionEnded('unavailable')")
                return@post
            }
            if (speechRecognizer == null) {
                speechRecognizer = SpeechRecognizer.createSpeechRecognizer(this).apply {
                    setRecognitionListener(object : RecognitionListener {
                        override fun onReadyForSpeech(params: Bundle?) { consecutiveMicErrors = 0 }
                        override fun onBeginningOfSpeech() {}
                        override fun onRmsChanged(rmsdB: Float) {
                            val norm = ((rmsdB + 2f) / 12f).coerceIn(0f, 1f)
                            notifyJs("window.onNativeMicLevel && window.onNativeMicLevel($norm)")
                        }
                        override fun onBufferReceived(buffer: ByteArray?) {}
                        override fun onEndOfSpeech() { notifyJs("window.onNativeMicLevel && window.onNativeMicLevel(0)") }
                        override fun onError(error: Int) {
                            notifyJs("window.onNativeMicLevel && window.onNativeMicLevel(0)")
                            if (!continuousListening || !isAppInForeground) return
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
                                    // เงียบปกติ ไม่ถือว่าเป็น error ร้ายแรง
                                    scheduleMicRestart(250L)
                                    return
                                }
                                SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> {
                                    try { speechRecognizer?.cancel() } catch (_: Exception) {}
                                    scheduleMicRestart(850L)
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
                            val delayMs = if (consecutiveMicErrors >= 3) 1400L else 550L
                            scheduleMicRestart(delayMs)
                        }
                        override fun onResults(results: Bundle?) {
                            consecutiveMicErrors = 0
                            notifyJs("window.onNativeMicLevel && window.onNativeMicLevel(0)")
                            val text = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()?.trim().orEmpty()
                            if (text.isNotEmpty()) {
                                notifyJs("window.onNativeFinalSpeech && window.onNativeFinalSpeech(${JSONObject.quote(text)})")
                            }
                            if (continuousListening && isAppInForeground && !(echoGuardEnabled && isTtsSpeaking)) {
                                scheduleMicRestart(240L)
                            }
                        }
                        override fun onPartialResults(partialResults: Bundle?) {
                            val text = partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()?.trim().orEmpty()
                            if (text.isNotEmpty()) {
                                notifyJs("window.onNativePartialSpeech && window.onNativePartialSpeech(${JSONObject.quote(text)})")
                            }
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
            }
            try {
                speechRecognizer?.startListening(intent)
            } catch (_: Exception) {
                scheduleMicRestart(700L)
            }
        }
    }

    private fun stopListeningInternal() {
        continuousListening = false
        consecutiveMicErrors = 0
        updateKeepScreenOn()
        mainHandler.post {
            micHandler.removeCallbacksAndMessages(null)
            try {
                speechRecognizer?.stopListening()
                speechRecognizer?.cancel()
            } catch (_: Exception) {}
            notifyJs("window.onNativeMicLevel && window.onNativeMicLevel(0)")
        }
    }

    inner class AlisNativeBridge {
        @JavascriptInterface
        fun saveNativeConfig(jsonStr: String) {
            prefs.edit().putString("cfg_json", jsonStr).apply()
            try {
                val obj = JSONObject(jsonStr)
                echoGuardEnabled = obj.optBoolean("echoGuard", true)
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
        fun getDeviceStatus(): String {
            val bm = getSystemService(Context.BATTERY_SERVICE) as BatteryManager
            val bat = bm.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY).coerceIn(0, 100)
            val am = getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
            val mi = ActivityManager.MemoryInfo()
            am.getMemoryInfo(mi)
            return JSONObject().put("battery", bat).put("availRamMb", mi.availMem / (1024 * 1024)).toString()
        }

        @JavascriptInterface
        fun startContinuousMicSession(mode: Int) {
            mainHandler.post {
                continuousListening = true
                consecutiveMicErrors = 0
                updateKeepScreenOn()
                if (ensureMicPermission() && isAppInForeground) {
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
                notifyJs("window.onNativeSpeakingState && window.onNativeSpeakingState(false)")
                notifyJs("window.onNativeTtsStatus && window.onNativeTtsStatus(${JSONObject.quote(ttsStatus)})")
                return
            }
            mainHandler.post {
                if (echoGuardEnabled && continuousListening) {
                    pauseMicInternal()
                }
                requestSpeechAudioFocus()
                speakSessionCounter += 1
                val session = speakSessionCounter
                val phrases = splitNaturalPhrases(text)
                if (phrases.isEmpty()) {
                    onTtsSequenceFinished()
                    return@post
                }

                tts?.setSpeechRate(rate.coerceIn(0.6f, 1.8f))
                tts?.setPitch(pitch.coerceIn(0.6f, 1.8f))

                val isThai = text.any { it in '\u0E00'..'\u0E7F' }
                if (isThai) {
                    if (bestThaiVoice != null) tts?.voice = bestThaiVoice
                    else tts?.language = Locale("th", "TH")
                } else {
                    tts?.language = Locale.US
                }

                val lastIdx = phrases.size - 1
                val lastUid = "s${session}_${lastIdx}"
                activeLastUtteranceId = lastUid

                phrases.forEachIndexed { idx, phrase ->
                    val uid = "s${session}_${idx}"
                    val queueMode = if (idx == 0) TextToSpeech.QUEUE_FLUSH else TextToSpeech.QUEUE_ADD
                    tts?.speak(phrase, queueMode, null, uid)
                    if (idx < lastIdx) {
                        tts?.playSilentUtterance(240L, TextToSpeech.QUEUE_ADD, "s${session}_p_${idx}")
                    }
                }
            }
        }

        @JavascriptInterface
        fun stopSpeaking() {
            stopSpeakingInternal(resumeMic = true)
        }
    }

    override fun onDestroy() {
        stopListeningInternal()
        abandonSpeechAudioFocus()
        micHandler.removeCallbacksAndMessages(null)
        mainHandler.removeCallbacksAndMessages(null)
        try { speechRecognizer?.destroy() } catch (_: Exception) {}
        speechRecognizer = null
        try {
            tts?.stop()
            tts?.shutdown()
        } catch (_: Exception) {}
        tts = null
        if (::webView.isInitialized) {
            try {
                webView.stopLoading()
                webView.removeJavascriptInterface("AndroidNative")
                webView.destroy()
            } catch (_: Exception) {}
        }
        super.onDestroy()
    }
}
