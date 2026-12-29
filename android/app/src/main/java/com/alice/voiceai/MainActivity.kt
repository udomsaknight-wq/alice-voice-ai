package com.alice.voiceai

import android.Manifest
import android.annotation.SuppressLint
import android.app.ActivityManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.BatteryManager
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.util.Locale
import java.util.UUID

class MainActivity : AppCompatActivity(), TextToSpeech.OnInitListener {

    private lateinit var webView: WebView
    private var tts: TextToSpeech? = null
    private var ttsReady = false
    private var speechRecognizer: SpeechRecognizer? = null
    private var continuousListening = false
    private var isAppInForeground = true
    private var consecutiveMicErrors = 0
    private var loadedLocalFallback = false
    private var activeLastUtteranceId: String? = null

    private val mainHandler = Handler(Looper.getMainLooper())
    private val micHandler = Handler(Looper.getMainLooper())
    private val prefs by lazy { getSharedPreferences("alis_native_prefs", Context.MODE_PRIVATE) }

    companion object {
        private const val REQ_AUDIO_PERM = 1001
        private const val LOCAL_ASSET_URL = "file:///android_asset/index.html"
    }

    private fun isNetworkAvailable(): Boolean {
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        val net = cm.activeNetwork ?: return false
        val caps = cm.getNetworkCapabilities(net) ?: return false
        return caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        tts = TextToSpeech(this, this)
        val vercelUrl = BuildConfig.VERCEL_APP_URL.trim()

        webView = WebView(this).apply {
            setBackgroundColor(0xFF050814.toInt())
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.databaseEnabled = true
            settings.mediaPlaybackRequiresUserGesture = false
            settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            settings.allowFileAccess = true
            settings.allowContentAccess = true
            settings.builtInZoomControls = false
            settings.displayZoomControls = false
            settings.cacheMode = WebSettings.LOAD_DEFAULT
            addJavascriptInterface(AlisNativeBridge(), "AndroidNative")

            webViewClient = object : WebViewClient() {
                override fun onReceivedError(view: WebView?, request: WebResourceRequest?, error: WebResourceError?) {
                    super.onReceivedError(view, request, error)
                    if (request?.isForMainFrame == true && !loadedLocalFallback) {
                        loadedLocalFallback = true
                        view?.loadUrl(LOCAL_ASSET_URL)
                    }
                }
            }

            webChromeClient = object : WebChromeClient() {
                override fun onPermissionRequest(request: PermissionRequest) {
                    val origin = request.origin?.toString().orEmpty()
                    val isTrusted = origin.startsWith("file://") ||
                        (vercelUrl.isNotEmpty() && origin.startsWith(vercelUrl)) ||
                        origin.endsWith(".vercel.app") ||
                        origin.endsWith(".vercel.app/")
                    if (isTrusted) request.grant(request.resources) else request.deny()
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
                        isEnabled = false
                        onBackPressedDispatcher.onBackPressed()
                    }
                }
            }
        })
    }

    override fun onResume() {
        super.onResume()
        isAppInForeground = true
    }

    override fun onPause() {
        super.onPause()
        isAppInForeground = false
        if (continuousListening) {
            stopListeningInternal()
            notifyJs("window.onNativeMicSessionEnded && window.onNativeMicSessionEnded()")
        }
    }

    override fun onInit(status: Int) {
        if (status == TextToSpeech.SUCCESS) {
            ttsReady = true
            tts?.language = Locale("th", "TH")
            try {
                val bestThaiVoice = tts?.voices
                    ?.filter { it.locale?.language == "th" && !it.isNetworkConnectionRequired }
                    ?.maxByOrNull { it.quality }
                    ?: tts?.voices?.firstOrNull { it.locale?.language == "th" }
                if (bestThaiVoice != null) {
                    tts?.voice = bestThaiVoice
                }
            } catch (_: Exception) {}

            tts?.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                override fun onStart(utteranceId: String?) {
                    notifyJs("window.onNativeSpeakingState && window.onNativeSpeakingState(true)")
                }
                override fun onDone(utteranceId: String?) {
                    if (utteranceId == activeLastUtteranceId) {
                        notifyJs("window.onNativeSpeakingState && window.onNativeSpeakingState(false)")
                    }
                }
                @Deprecated("Deprecated in Java")
                override fun onError(utteranceId: String?) {
                    notifyJs("window.onNativeSpeakingState && window.onNativeSpeakingState(false)")
                }
            })
        }
    }

    private fun notifyJs(script: String) {
        mainHandler.post {
            if (::webView.isInitialized) webView.evaluateJavascript(script, null)
        }
    }

    private fun splitNaturalPhrases(text: String): List<String> {
        val prepared = text.replace(Regex("([.!?。])\\s+"), "$1\n")
        val rawChunks = prepared.split(Regex("\\n+|\\s{2,}"))
            .map { it.trim() }
            .filter { it.isNotEmpty() }
        val result = mutableListOf<String>()
        for (chunk in rawChunks) {
            if (chunk.length <= 125) {
                result.add(chunk)
            } else {
                val words = chunk.split(Regex("\\s+"))
                var current = StringBuilder()
                for (w in words) {
                    if (current.length + w.length + 1 > 110 && current.isNotEmpty()) {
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
        return if (result.isNotEmpty()) result else listOf(text)
    }

    private fun ensureMicPermission(): Boolean {
        val granted = ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        if (!granted) ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.RECORD_AUDIO), REQ_AUDIO_PERM)
        return granted
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == REQ_AUDIO_PERM && grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
            if (continuousListening && isAppInForeground) startListeningInternal()
        } else {
            continuousListening = false
            notifyJs("window.onNativeMicSessionEnded && window.onNativeMicSessionEnded()")
        }
    }

    private fun startListeningInternal() {
        mainHandler.post {
            if (!continuousListening || !isAppInForeground) return@post
            if (!SpeechRecognizer.isRecognitionAvailable(this)) {
                continuousListening = false
                notifyJs("window.onNativeMicSessionEnded && window.onNativeMicSessionEnded()")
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
                            if (!continuousListening || !isAppInForeground) return
                            consecutiveMicErrors += 1
                            val delayMs = when {
                                error == SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> 850L
                                consecutiveMicErrors >= 5 -> 1400L
                                else -> 450L
                            }
                            micHandler.postDelayed({ startListeningInternal() }, delayMs)
                        }
                        override fun onResults(results: Bundle?) {
                            consecutiveMicErrors = 0
                            val text = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()?.trim().orEmpty()
                            if (text.isNotEmpty()) {
                                notifyJs("window.onNativeFinalSpeech && window.onNativeFinalSpeech(${JSONObject.quote(text)})")
                            }
                            if (continuousListening && isAppInForeground) micHandler.postDelayed({ startListeningInternal() }, 240)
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
            try { speechRecognizer?.startListening(intent) }
            catch (_: Exception) { micHandler.postDelayed({ startListeningInternal() }, 700) }
        }
    }

    private fun stopListeningInternal() {
        continuousListening = false
        consecutiveMicErrors = 0
        mainHandler.post {
            micHandler.removeCallbacksAndMessages(null)
            try {
                speechRecognizer?.stopListening()
                speechRecognizer?.cancel()
            } catch (_: Exception) {}
        }
    }

    inner class AlisNativeBridge {
        @JavascriptInterface
        fun saveNativeConfig(jsonStr: String) {
            prefs.edit().putString("cfg_json", jsonStr).apply()
            try {
                val key = JSONObject(jsonStr).optString("apiKey", "")
                if (key.isNotBlank()) prefs.edit().putString("api_key", key).apply()
            } catch (_: Exception) {}
        }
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
            continuousListening = true
            if (ensureMicPermission() && isAppInForeground) startListeningInternal()
        }
        @JavascriptInterface
        fun stopContinuousMicSession() { stopListeningInternal() }
        @JavascriptInterface
        fun speak(text: String, rate: Float, pitch: Float) {
            if (!ttsReady) { notifyJs("window.onNativeSpeakingState && window.onNativeSpeakingState(false)"); return }
            mainHandler.post {
                val isThai = text.any { it in '\u0E00'..'\u0E7F' }
                tts?.language = if (isThai) Locale("th", "TH") else Locale.US
                tts?.setSpeechRate(rate.coerceIn(0.6f, 1.8f))
                tts?.setPitch(pitch.coerceIn(0.6f, 1.8f))
                val phrases = splitNaturalPhrases(text)
                val lastIdx = phrases.size - 1
                phrases.forEachIndexed { idx, phrase ->
                    val uid = UUID.randomUUID().toString()
                    if (idx == lastIdx) activeLastUtteranceId = uid
                    val queueMode = if (idx == 0) TextToSpeech.QUEUE_FLUSH else TextToSpeech.QUEUE_ADD
                    tts?.speak(phrase, queueMode, null, uid)
                    if (idx < lastIdx) {
                        tts?.playSilentUtterance(260L, TextToSpeech.QUEUE_ADD, "pause_$uid")
                    }
                }
            }
        }
        @JavascriptInterface
        fun stopSpeaking() {
            mainHandler.post {
                activeLastUtteranceId = null
                tts?.stop()
                notifyJs("window.onNativeSpeakingState && window.onNativeSpeakingState(false)")
                // Flush active mic buffer to discard any residual TTS echo, then resume listening cleanly
                if (continuousListening && isAppInForeground) {
                    micHandler.removeCallbacksAndMessages(null)
                    try { speechRecognizer?.cancel() } catch (_: Exception) {}
                    micHandler.postDelayed({
                        if (continuousListening && isAppInForeground) startListeningInternal()
                    }, 700)
                }
            }
        }
    }

    override fun onDestroy() {
        stopListeningInternal()
        micHandler.removeCallbacksAndMessages(null)
        mainHandler.removeCallbacksAndMessages(null)
        speechRecognizer?.destroy()
        tts?.stop()
        tts?.shutdown()
        super.onDestroy()
    }
}
