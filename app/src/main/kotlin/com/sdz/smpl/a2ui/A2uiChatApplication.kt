package com.sdz.smpl.a2ui

import android.app.Application
import com.sdz.smpl.a2ui.di.AppContainer
import com.sdz.smpl.a2ui.util.AppLog

/** Application class: owns the [AppContainer] for the lifetime of the process. */
class A2uiChatApplication : Application() {

    /** App-wide dependencies. Created lazily on first access. */
    val container: AppContainer by lazy { AppContainer(this) }

    override fun onCreate() {
        super.onCreate()
        AppLog.i(
            "App",
            "start: version=${BuildConfig.VERSION_NAME} (${BuildConfig.BUILD_TYPE}) server=${BuildConfig.AGENT_BASE_URL} " +
                "debugLogs=${AppLog.isDebugEnabled}",
        )
    }
}
