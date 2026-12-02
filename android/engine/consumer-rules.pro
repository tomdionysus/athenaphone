#
# AthenaPhone - Open Source SIP Softphone
#
# Copyright (C) 2026 Tom Cully <mail@tomcully.com>
# Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
#
# Native code finds these by name: PJSIP's camera classes, and the engine's
# emit(), which engine_jni.cpp calls with events.

-keep class org.pjsip.** { *; }
-keep class com.athenaphone.engine.PjsipEngine {
    private void emit(java.lang.String, java.lang.String);
    native <methods>;
}
