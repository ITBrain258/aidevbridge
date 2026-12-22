import java.util.Properties
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("rust")
}

val tauriProperties = Properties().apply {
    val propFile = file("tauri.properties")
    if (propFile.exists()) {
        propFile.inputStream().use { load(it) }
    }
}

// Signs the release build with the upload key (Android spec 2026-10-27
// §6.2): from `keystore.properties` next to settings.gradle (not in the
// repository, see .gitignore) or from the environment variables below.
// Without either, the release build stays unsigned. CI always builds
// unsigned: its build job gets no secrets, and the sign job of android.yml
// signs the finished APK and App Bundle with apksigner and jarsigner.
val keystoreProperties = Properties().apply {
    val propFile = rootProject.file("keystore.properties")
    if (propFile.exists()) {
        propFile.inputStream().use { load(it) }
    }
}

fun signingValue(property: String, env: String): String? =
    System.getenv(env)?.takeIf { it.isNotEmpty() } ?: keystoreProperties.getProperty(property)

android {
    compileSdk = 37
    // The same NDK as for the Rust library (android.yml, NDK_VERSION); it
    // also extracts the symbol table for Play (release below).
    ndkVersion = "29.0.14206865"
    signingConfigs {
        val storePath = signingValue("storeFile", "ANDROID_KEYSTORE_PATH")
        if (storePath != null) {
            create("release") {
                storeFile = rootProject.file(storePath)
                storePassword = signingValue("storePassword", "ANDROID_KEYSTORE_PASSWORD")
                keyAlias = signingValue("keyAlias", "ANDROID_KEY_ALIAS")
                keyPassword = signingValue("keyPassword", "ANDROID_KEY_PASSWORD")
            }
        }
    }
    namespace = "io.github.itbrain258.aidevbridge"
    defaultConfig {
        manifestPlaceholders["usesCleartextTraffic"] = "false"
        applicationId = "io.github.itbrain258.aidevbridge"
        minSdk = 24
        targetSdk = 37
        versionCode = tauriProperties.getProperty("tauri.android.versionCode", "1").toInt()
        versionName = tauriProperties.getProperty("tauri.android.versionName", "1.0")
    }
    buildTypes {
        getByName("debug") {
            manifestPlaceholders["usesCleartextTraffic"] = "true"
            isDebuggable = true
            isJniDebuggable = true
            isMinifyEnabled = false
            // No `packaging { jniLibs.keepDebugSymbols... }` here, unlike
            // Tauri's template: `packaging` applies to every build type, not
            // only to this one, so the release app would keep the symbol
            // table too, and nothing would be extracted for Play.
        }
        getByName("release") {
            signingConfigs.findByName("release")?.let { signingConfig = it }
            // The symbol table of the Rust library goes into the App Bundle,
            // not into the app: Play then shows crashes in the native part
            // with function names instead of bare addresses.
            ndk.debugSymbolLevel = "SYMBOL_TABLE"
            isMinifyEnabled = true
            proguardFiles(
                *fileTree(".") { include("**/*.pro") }
                    .plus(getDefaultProguardFile("proguard-android-optimize.txt"))
                    .toList().toTypedArray()
            )
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
    buildFeatures {
        buildConfig = true
    }
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_1_8
    }
}

rust {
    rootDirRel = "../../../"
}

// Every Java and Kotlin library of the app is listed with its version in
// `gradle.lockfile`; if resolution differs from it, the build fails. The
// Android license selection binds that file (Android spec 2026-10-27 §8): a
// new or changed library needs a new license decision.
// Rewrite the lockfile with `gradlew :app:dependencies --write-locks`.
dependencyLocking {
    lockAllConfigurations()
}

dependencies {
    implementation("androidx.webkit:webkit:1.18.0")
    implementation("androidx.appcompat:appcompat:1.8.0")
    implementation("androidx.activity:activity-ktx:1.13.0")
    implementation("com.google.android.material:material:1.14.0")
    implementation("androidx.lifecycle:lifecycle-process:2.11.0")
    // Tauri's Android library asks for Jackson 2.15.3, which has known
    // advisories (SECURITY.md). The BOM of databind moves the other Jackson
    // modules along.
    constraints {
        implementation("com.fasterxml.jackson.core:jackson-databind:2.18.13")
    }
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation("androidx.test.ext:junit:1.1.4")
    androidTestImplementation("androidx.test.espresso:espresso-core:3.5.0")
}

apply(from = file("tauri.build.gradle.kts"))