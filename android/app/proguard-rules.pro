# Keep JavascriptInterface bridge methods when minification is enabled
-keepclassmembers class com.alice.voiceai.MainActivity$AlisNativeBridge {
    @android.webkit.JavascriptInterface <methods>;
}
-keepattributes *Annotation*
