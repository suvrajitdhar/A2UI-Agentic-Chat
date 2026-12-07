package com.sdz.smpl.a2ui.util

import android.util.Log
import com.sdz.smpl.a2ui.BuildConfig

/**
 * The app's logging entry point. All tags start with `A2UI/`, so one filter shows everything:
 *
 * ```
 * adb logcat -v time | grep ' A2UI/'      # or in Android Studio's Logcat: tag:A2UI/
 * ```
 *
 * Tags: `A2UI/Http` (requests, responses, SSE events), `A2UI/Chat` (turns and failures),
 * `A2UI/Render` (A2UI messages in, actions and client errors out), `A2UI/Checks` (validation).
 *
 * - [d] (debug) lines, which may contain payloads, are written only in debug builds.
 * - [i], [w] and [e] are always written; keep them free of user data.
 * - Messages longer than logcat's ~4 KB line limit are split into numbered parts.
 * - In plain-JVM unit tests (where `android.util.Log` is a stub) output goes to stdout instead.
 */
object AppLog {

    /** Whether payload-level debug logging is on. Check it before building expensive messages. */
    val isDebugEnabled: Boolean = BuildConfig.DEBUG

    fun d(tag: String, message: String) {
        if (isDebugEnabled) write(Log.DEBUG, tag, message, null)
    }

    fun i(tag: String, message: String) = write(Log.INFO, tag, message, null)

    fun w(tag: String, message: String, error: Throwable? = null) = write(Log.WARN, tag, message, error)

    fun e(tag: String, message: String, error: Throwable? = null) = write(Log.ERROR, tag, message, error)

    /** Shortens [text] for a log line: `first N chars… (+M chars)`. */
    fun clip(text: String, max: Int = 300): String =
        if (text.length <= max) text else "${text.take(max)}… (+${text.length - max} chars)"

    private fun write(priority: Int, tag: String, message: String, error: Throwable?) {
        val fullTag = "$TAG_PREFIX$tag"
        val parts = message.chunked(MAX_LINE)
        parts.forEachIndexed { index, part ->
            val text = if (parts.size > 1) "[${index + 1}/${parts.size}] $part" else part
            val stack = if (error != null && index == parts.lastIndex) "\n${error.stackTraceToString()}" else ""
            try {
                Log.println(priority, fullTag, text + stack)
            } catch (_: RuntimeException) {
                // Local unit tests: android.util.Log isn't implemented on the JVM.
                println("$fullTag: $text$stack")
            }
        }
    }

    private const val TAG_PREFIX = "A2UI/"
    private const val MAX_LINE = 3_500
}
