import java.io.File
import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
    id("com.google.devtools.ksp")
}

/**
 * Chat push turns on when app/google-services.json is present at build time
 * (it is git-ignored). Without it the build stays green and push stays off.
 */
val hasFcm = file("google-services.json").isFile
if (hasFcm) apply(plugin = "com.google.gms.google-services")

/**
 * Release signing: CORDUROY_KEYSTORE_FILE (+ _PASSWORD, CORDUROY_KEY_ALIAS,
 * CORDUROY_KEY_PASSWORD), else ~/.android/corduroy/signing.properties. Neither
 * is in the repo. Without them the release build is unsigned.
 */
val corduroySigning: Map<String, String>? = run {
    val env = System.getenv("CORDUROY_KEYSTORE_FILE")?.let { f ->
        mapOf(
            "storeFile" to f,
            "storePassword" to System.getenv("CORDUROY_KEYSTORE_PASSWORD").orEmpty(),
            "keyAlias" to (System.getenv("CORDUROY_KEY_ALIAS") ?: "corduroy"),
            "keyPassword" to (System.getenv("CORDUROY_KEY_PASSWORD") ?: System.getenv("CORDUROY_KEYSTORE_PASSWORD").orEmpty()),
        )
    }
    env ?: File(System.getProperty("user.home"), ".android/corduroy/signing.properties").takeIf { it.isFile }?.let { f ->
        val p = Properties().apply { f.inputStream().use { load(it) } }
        p.stringPropertyNames().associateWith { p.getProperty(it) }
    }
}?.takeIf { File(it["storeFile"].orEmpty()).isFile }

android {
    namespace = "cc.aaro.corduroy"
    compileSdk = 36

    defaultConfig {
        applicationId = "cc.aaro.corduroy"
        minSdk = 26
        targetSdk = 36
        // -PcorduroyVersionCode / -PcorduroyVersionName only for updater tests (a "newer" build).
        versionCode = (findProperty("corduroyVersionCode") as String?)?.toInt() ?: 18
        versionName = (findProperty("corduroyVersionName") as String?) ?: "0.4.6"
        buildConfigField("boolean", "HAS_FCM", hasFcm.toString())
    }

    signingConfigs {
        if (corduroySigning != null) {
            create("release") {
                storeFile = file(corduroySigning.getValue("storeFile"))
                storePassword = corduroySigning["storePassword"]
                keyAlias = corduroySigning["keyAlias"] ?: "corduroy"
                keyPassword = corduroySigning["keyPassword"] ?: corduroySigning["storePassword"]
            }
        }
    }

    buildTypes {
        debug {
            // The test server on Aaron's tailnet speaks plain HTTP.
            buildConfigField("String", "DEFAULT_SERVER", "\"http://xumbrel:7490\"")
        }
        release {
            buildConfigField("String", "DEFAULT_SERVER", "\"https://ski.aaro.cc\"")
            isMinifyEnabled = false
            if (corduroySigning != null) signingConfig = signingConfigs.getByName("release")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    testOptions {
        unitTests.isReturnDefaultValues = true
    }
}

kotlin {
    jvmToolchain(17)
}

ksp {
    arg("room.schemaLocation", "$projectDir/schemas")
}

dependencies {
    val composeBom = platform("androidx.compose:compose-bom:2026.06.01")
    implementation(composeBom)
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-graphics")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.ui:ui-tooling-preview")
    debugImplementation("androidx.compose.ui:ui-tooling")

    implementation("androidx.core:core-ktx:1.17.0")
    implementation("androidx.activity:activity-compose:1.11.0")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.9.2")
    implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.9.2")
    implementation("androidx.lifecycle:lifecycle-service:2.9.2")
    implementation("androidx.work:work-runtime-ktx:2.10.1")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.10.2")

    implementation("androidx.room:room-runtime:2.7.2")
    implementation("androidx.room:room-ktx:2.7.2")
    ksp("androidx.room:room-compiler:2.7.2")

    implementation("com.google.android.gms:play-services-location:21.3.0")

    // Compiled in always; it only starts when google-services.json configured Firebase (see hasFcm).
    implementation(platform("com.google.firebase:firebase-bom:33.7.0"))
    implementation("com.google.firebase:firebase-messaging")

    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20250517")
}
