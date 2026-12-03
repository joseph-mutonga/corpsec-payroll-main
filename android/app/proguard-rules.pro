# ProGuard / R8 keep rules for CorpSec Guard Portal (Capacitor 6 + Background Geolocation)

# Preserve Capacitor plugin annotations & reflection entry points
-keepattributes *Annotation*,Signature,InnerClasses,EnclosingMethod,JavascriptInterface,SourceFile,LineNumberTable
-keep @com.getcapacitor.annotation.CapacitorPlugin class * { *; }
-keepclassmembers class * {
    @com.getcapacitor.PluginMethod <methods>;
    @com.getcapacitor.annotation.PermissionCallback <methods>;
    @com.getcapacitor.annotation.ActivityCallback <methods>;
    @android.webkit.JavascriptInterface <methods>;
}

# Keep Capacitor Core, Bridge, and our custom native plugins intact under R8 minification
-keep class com.getcapacitor.** { *; }
-keep class com.corpsec.guardportal.** { *; }
-keepclassmembers class com.corpsec.guardportal.** { *; }

# Keep @capacitor-community/background-geolocation service, plugin, and binder classes
-keep class com.equimaps.capacitor_background_geolocation.** { *; }
-keepclassmembers class com.equimaps.capacitor_background_geolocation.** { *; }

# Keep Google Play Services Location & Tasks callbacks used by BackgroundGeolocation
-keep class com.google.android.gms.location.** { *; }
-keep class com.google.android.gms.tasks.** { *; }
-keep class androidx.localbroadcastmanager.** { *; }
-keep class androidx.core.splashscreen.** { *; }
-keep class androidx.work.** { *; }
-keep class org.json.** { *; }

-dontwarn com.google.errorprone.annotations.**
-dontwarn javax.annotation.**
-dontwarn org.codehaus.mojo.animal_sniffer.**
