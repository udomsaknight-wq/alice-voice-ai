import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
}

android {
    namespace = "com.alice.voiceai"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.alice.voiceai"
        minSdk = 24
        targetSdk = 35
        versionCode = 55
        versionName = "5.0.5"
        multiDexEnabled = true
        val rawUrl = (project.findProperty("VERCEL_APP_URL") as String?)?.trim()?.ifEmpty { "https://alice-voice-ai.vercel.app" }
            ?: "https://alice-voice-ai.vercel.app"
        val escapedUrl = rawUrl.replace("\\", "\\\\").replace("\"", "\\\"")
        buildConfigField("String", "VERCEL_APP_URL", "\"$escapedUrl\"")
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
    }

    buildFeatures {
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.webkit:webkit:1.12.1")
}
