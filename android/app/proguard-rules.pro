# Keep JavascriptInterface bridge methods and services when minification is enabled
-keepclassmembers class com.alice.voiceai.MainActivity$AlisNativeBridge {
    @android.webkit.JavascriptInterface <methods>;
}
-keep class com.alice.voiceai.WakeWordService { *; }
-keep class com.alice.voiceai.DeviceController { *; }
-keepattributes *Annotation*
