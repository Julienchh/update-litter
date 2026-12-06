plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "fr.julienchh.updatelitter"
    compileSdk = 35

    defaultConfig {
        applicationId = "fr.julienchh.updatelitter"
        minSdk = 26
        targetSdk = 35
        versionCode = 2
        versionName = "1.0.1"
    }

    buildTypes {
        release {
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
}

// ponytail: zero external dependencies — pure Android SDK Activity + WebView keeps the APK tiny (~150 KB).
dependencies {}
