package com.alice.voiceai

import android.Manifest
import android.annotation.SuppressLint
import android.app.ActivityManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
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
    private val mainHandler = Handler(Looper.getMainLooper())
    private val prefs by lazy { getSharedPreferences("alice_native_prefs", Context.MODE_PRIVATE) }

    companion object {
        private const val REQ_AUDIO_PERM = 1001
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        tts = TextToSpeech(this, this)

        webView = WebView(this).apply {
            setBackgroundColor(0xFF050814.toInt())
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.databaseEnabled = true
            settings.mediaPlaybackRequiresUserGesture = false
            settings.mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
            settings.allowFileAccess = true
            settings.allowContentAccess = true
            addJavascriptInterface(AliceNativeBridge(), "AndroidNative")

            webViewClient = WebViewClient()
            webChromeClient = object : WebChromeClient() {
                override fun onPermissionRequest(request: PermissionRequest) {
                    request.grant(request.resources)
                }
            }
        }
        setContentView(webView)

        val vercelUrl = BuildConfig.VERCEL_APP_URL.trim()
        if (vercelUrl.startsWith("http://") || vercelUrl.startsWith("https://")) {
            webView.loadUrl(vercelUrl)
        } else {
            webView.loadUrl("file:///android_asset/index.html")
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

    override fun onInit(status: Int) {
        if (status == TextToSpeech.SUCCESS) {
            ttsReady = true
            tts?.language = Locale("th", "TH")
            tts?.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                override fun onStart(utteranceId: String?) {
                    notifyJs("window.onNativeSpeakingState && window.onNativeSpeakingState(true)")
                }
                override fun onDone(utteranceId: String?) {
                    notifyJs("window.onNativeSpeakingState && window.onNativeSpeakingState(false)")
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
            if (::webView.isInitialized) {
                webView.evaluateJavascript(script, null)
            }
        }
    }

    private fun ensureMicPermission(): Boolean {
        val granted = ContextCompat.checkSelfPermission(
            this, Manifest.permission.RECORD_AUDIO
        ) == PackageManager.PERMISSION_GRANTED
        if (!granted) {
            ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.RECORD_AUDIO), REQ_AUDIO_PERM)
        }
        return granted
    }

    override fun onRequestPermissionsResult(
        requestCode: Int, permissions: Array<out String>, grantResults: IntArray
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == REQ_AUDIO_PERM && grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
            if (continuousListening) startListeningInternal()
        } else {
            continuousListening = false
            notifyJs("window.onNativeMicSessionEnded && window.onNativeMicSessionEnded()")
        }
    }

    private fun startListeningInternal() {
        mainHandler.post {
            if (!continuousListening) return@post
            if (!SpeechRecognizer.isRecognitionAvailable(this)) {
                continuousListening = false
                notifyJs("window.onNativeMicSessionEnded && window.onNativeMicSessionEnded()")
                return@post
            }
            if (speechRecognizer == null) {
                speechRecognizer = SpeechRecognizer.createSpeechRecognizer(this).apply {
                    setRecognitionListener(object : RecognitionListener {
                        override fun onReadyForSpeech(params: Bundle?) {}
                        override fun onBeginningOfSpeech() {}
                        override fun onRmsChanged(rmsdB: Float) {
                            val norm = ((rmsdB + 2f) / 12f).coerceIn(0f, 1f)
                            notifyJs("window.onNativeMicLevel && window.onNativeMicLevel($norm)")
                        }
                        override fun onBufferReceived(buffer: ByteArray?) {}
                        override fun onEndOfSpeech() {
                            notifyJs("window.onNativeMicLevel && window.onNativeMicLevel(0)")
                        }
                        override fun onError(error: Int) {
                            if (continuousListening) {
                                mainHandler.postDelayed({ startListeningInternal() }, 450)
                            }
                        }
                        override fun onResults(results: Bundle?) {
                            val matches = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                            val text = matches?.firstOrNull()?.trim().orEmpty()
                            if (text.isNotEmpty()) {
                                val escaped = JSONObject.quote(text)
                                notifyJs("window.onNativeFinalSpeech && window.onNativeFinalSpeech($escaped)")
                            }
                            if (continuousListening) {
                                mainHandler.postDelayed({ startListeningInternal() }, 260)
                            }
                        }
                        override fun onPartialResults(partialResults: Bundle?) {
                            val matches = partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                            val text = matches?.firstOrNull()?.trim().orEmpty()
                            if (text.isNotEmpty()) {
                                val escaped = JSONObject.quote(text)
                                notifyJs("window.onNativePartialSpeech && window.onNativePartialSpeech($escaped)")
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
                mainHandler.postDelayed({ startListeningInternal() }, 600)
            }
        }
    }

    private fun stopListeningInternal() {
        continuousListening = false
        mainHandler.post {
            try {
                speechRecognizer?.stopListening()
                speechRecognizer?.cancel()
            } catch (_: Exception) {}
        }
    }

    inner class AliceNativeBridge {
        @JavascriptInterface
        fun saveNativeConfig(jsonStr: String) {
            prefs.edit().putString("cfg_json", jsonStr).apply()
            try {
                val obj = JSONObject(jsonStr)
                val key = obj.optString("apiKey", "")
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
            val availMb = mi.availMem / (1024 * 1024)
            return JSONObject().put("battery", bat).put("availRamMb", availMb).toString()
        }

        @JavascriptInterface
        fun startContinuousMicSession(mode: Int) {
            continuousListening = true
            if (ensureMicPermission()) {
                startListeningInternal()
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
                return
            }
            mainHandler.post {
                val isThai = text.any { it in '\u0E00'..'\u0E7F' }
                tts?.language = if (isThai) Locale("th", "TH") else Locale.US
                tts?.setSpeechRate(rate.coerceIn(0.6f, 1.8f))
                tts?.setPitch(pitch.coerceIn(0.6f, 1.8f))
                val id = UUID.randomUUID().toString()
                tts?.speak(text, TextToSpeech.QUEUE_FLUSH, null, id)
            }
        }

        @JavascriptInterface
        fun stopSpeaking() {
            mainHandler.post {
                tts?.stop()
                notifyJs("window.onNativeSpeakingState && window.onNativeSpeakingState(false)")
            }
        }
    }

    override fun onDestroy() {
        stopListeningInternal()
        speechRecognizer?.destroy()
        tts?.stop()
        tts?.shutdown()
        super.onDestroy()
    }
}
