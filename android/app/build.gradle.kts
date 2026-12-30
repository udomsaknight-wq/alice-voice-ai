plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.alice.voiceai"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.alice.voiceai"
        minSdk = 24
        targetSdk = 34
        versionCode = 34
        versionName = "3.0.0"
        val rawUrl = (project.findProperty("VERCEL_APP_URL") as String?)?.trim() ?: ""
        val escapedUrl = rawUrl.replace("\\", "\\\\").replace("\"", "\\\"")
        buildConfigField("String", "VERCEL_APP_URL", "\"$escapedUrl\"")
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
    }

    buildFeatures { buildConfig = true }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.webkit:webkit:1.11.0")
}
