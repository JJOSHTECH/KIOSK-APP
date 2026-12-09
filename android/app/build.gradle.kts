plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.serialization")
    id("com.google.devtools.ksp")
}

// Signatur aus Umgebungsvariablen; der Schlüssel liegt nie im Repo.
val keystorePath: String? = System.getenv("KIOSK_KEYSTORE")

// Bauvariante mit eingebettetem Server für den zusätzlichen Betriebsmodus Standalone (Betriebsmodi-Konzept):
// KIOSK_VOLL=1, gebaut im Image kiosk-android-build-node (NDK, CMake, nodejs-mobile), vorher android/server/bau.sh.
// Ohne KIOSK_VOLL entsteht die normale App wie bisher: ohne Server, ohne native Teile, gleiche Größe.
val voll = System.getenv("KIOSK_VOLL") == "1"

android {
    namespace = "com.kiosk"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.kiosk"
        minSdk = 26
        targetSdk = 34
        versionCode = (System.getenv("KIOSK_VERSION_CODE") ?: "2").toInt()
        versionName = System.getenv("KIOSK_VERSION_NAME") ?: "1.1.0"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        buildConfigField("boolean", "VOLL", voll.toString())
        // Testversionen neben der installierten Kiosk-App (z. B. ".standalone"); sonst gleiche App
        // Testversion neben der installierten App: eigene Kennung und eigener Name („Kiosk Test“)
        val suffix = System.getenv("KIOSK_APP_ID_SUFFIX")
        suffix?.let { applicationIdSuffix = it }
        manifestPlaceholders["appLabel"] = when (suffix) { null -> "@string/app_name"; ".beta" -> "Kiosk Beta"; else -> "Kiosk Test" }
        if (voll) {
            // Tablets sind arm64; für den Emulator KIOSK_ABIS=x86_64
            ndk { abiFilters += (System.getenv("KIOSK_ABIS") ?: "arm64-v8a").split(",") }
            externalNativeBuild { cmake { arguments += listOf("-DANDROID_STL=c++_shared") } }
        }
    }

    if (voll) {
        ndkVersion = "27.2.12479018"
        ndkPath = System.getenv("NDK_PATH") ?: "/opt/zusatz/android-ndk-r27c"
        externalNativeBuild {
            cmake {
                path = file("src/main/cpp/CMakeLists.txt")
                version = "3.22.1"
            }
        }
        sourceSets["main"].jniLibs.srcDir((System.getenv("NODE_MOBILE") ?: "/opt/zusatz/nodejs-mobile") + "/bin")
        sourceSets["main"].assets.srcDir("build/server-assets")
        packaging { jniLibs.useLegacyPackaging = true }
        androidResources { noCompress += "zip" }
    }

    signingConfigs {
        if (keystorePath != null) {
            create("release") {
                storeFile = file(keystorePath)
                storePassword = System.getenv("KIOSK_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("KIOSK_KEY_ALIAS") ?: "kiosk"
                keyPassword = System.getenv("KIOSK_KEY_PASSWORD") ?: System.getenv("KIOSK_KEYSTORE_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.findByName("release")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
    buildFeatures {
        compose = true
        buildConfig = true
    }
    composeOptions {
        kotlinCompilerExtensionVersion = "1.5.14"
    }
    packaging {
        resources.excludes += setOf("/META-INF/{AL2.0,LGPL2.1}", "META-INF/versions/9/previous-compilation-data.bin")
    }
    testOptions {
        unitTests.isReturnDefaultValues = true
    }
}

ksp {
    arg("room.schemaLocation", "$projectDir/schemas")
}

dependencies {
    val composeBom = platform("androidx.compose:compose-bom:2024.06.00")
    implementation(composeBom)
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.activity:activity-compose:1.9.1")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.8.4")
    implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.8.4")
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material:material-icons-extended")

    implementation("androidx.room:room-runtime:2.6.1")
    implementation("androidx.room:room-ktx:2.6.1")
    ksp("androidx.room:room-compiler:2.6.1")

    implementation("androidx.work:work-runtime-ktx:2.9.1")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    // Produktbilder laden und auf der Platte zwischenspeichern (auch offline)
    implementation("io.coil-kt:coil-compose:2.7.0")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.6.3")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.8.1")

    testImplementation("junit:junit:4.13.2")
    testImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.8.1")
    testImplementation("com.squareup.okhttp3:mockwebserver:4.12.0")
}
