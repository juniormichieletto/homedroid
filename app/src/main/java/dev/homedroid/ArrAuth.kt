package dev.homedroid

import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL

/**
 * Local file status inspection and authenticated loopback setup for `*arr` apps (Prowlarr,
 * Radarr, Sonarr). Never logs or echoes credentials.
 */
object ArrAuth {
    data class SetupResult(
        val status: Int,
        val body: JSONObject,
    )

    private data class HttpReply(
        val code: Int,
        val body: String,
    )

    private const val MARKER_FILE = ".homedroid-lan-after-auth"
    private const val CONNECT_TIMEOUT_MS = 5_000
    private const val READ_TIMEOUT_MS = 10_000

    private val setupLock = Any()

    /**
     * Reads [app]'s local `config.xml` inside [alpineRoot] to report whether first-run login setup
     * is pending. Performs zero network I/O and spawns no processes.
     */
    fun statusFor(alpineRoot: File, app: AppDef): ArrAuthCore.LoginSetupStatus? {
        val spec = app.authSetup ?: return null
        if (spec.kind != "arr") return null
        val configFile = File(alpineRoot, spec.config.trimStart('/'))
        val xml = try {
            if (!configFile.isFile) return null
            configFile.readText()
        } catch (_: IOException) {
            return null
        }
        return ArrAuthCore.status(xml)
    }

    /**
     * Returns true when [app] does not require first-run setup or already has authentication enabled
     * on disk. Missing/unreadable `*arr` configs return false (fail closed for proxy gating).
     */
    fun isLoginConfigured(alpineRoot: File, app: AppDef): Boolean {
        val spec = app.authSetup ?: return true
        if (spec.kind != "arr") return true
        val configFile = File(alpineRoot, spec.config.trimStart('/'))
        val xml = try {
            if (!configFile.isFile) return false
            configFile.readText()
        } catch (_: IOException) {
            return false
        }
        return ArrAuthCore.status(xml) == null
    }

    /**
     * Creates the initial username and password for [app] over loopback using its local API key,
     * and promotes `BindAddress` beyond loopback when `.homedroid-lan-after-auth` is present.
     */
    fun setupLogin(
        alpineRoot: File,
        app: AppDef,
        username: String,
        password: String,
        confirmPassword: String?,
        host: String = "127.0.0.1",
        port: Int = app.port,
        onRestartFallback: () -> Unit = {},
        onNotice: (String) -> Unit = {},
    ): SetupResult {
        val spec = app.authSetup
        if (spec == null || spec.kind != "arr") {
            return error(400, "${app.name} does not support dashboard login setup")
        }
        ArrAuthCore.validateCredentials(username, password, confirmPassword)?.let {
            return error(400, it)
        }

        synchronized(setupLock) {
            val configFile = File(alpineRoot, spec.config.trimStart('/'))
            val xml = try {
                if (!configFile.isFile) return error(409, "${app.name} is still starting; try again in a moment")
                configFile.readText()
            } catch (_: IOException) {
                return error(500, "Could not read ${app.name}'s configuration")
            }

            if (ArrAuthCore.status(xml) == null) {
                return error(409, "${app.name} login is already configured")
            }
            val cfg = ArrAuthCore.parseConfig(xml)
            val apiKey = cfg.apiKey?.takeIf { it.isNotEmpty() }
                ?: return error(409, "${app.name} is not ready yet; try again in a moment")

            val base = "http://$host:$port${cfg.urlBase}/api/${spec.api}"
            val hostReply = try {
                request("GET", "$base/config/host", apiKey)
            } catch (_: IOException) {
                return error(503, "Couldn't reach ${app.name}; wait until it is running and try again")
            }
            if (hostReply.code !in 200..299) {
                return error(503, "Couldn't reach ${app.name} (HTTP ${hostReply.code})")
            }

            val hostJson = try {
                JSONObject(hostReply.body)
            } catch (_: Exception) {
                return error(502, "Received an unexpected response from ${app.name}")
            }
            ArrAuthCore.ensureSetupAllowed(hostJson)?.let {
                return error(409, "${app.name} login is already configured")
            }

            val markerFile = File(configFile.parentFile, MARKER_FILE)
            val lanTarget = try {
                if (markerFile.isFile) ArrAuthCore.readLanTarget(markerFile.readText()) else null
            } catch (_: IOException) {
                null
            }

            val payload = ArrAuthCore.buildSetupPayload(hostJson, username, password, lanTarget)
            val hostId = hostJson.optInt("id", 1).takeIf { it > 0 } ?: 1
            val putReply = try {
                request("PUT", "$base/config/host/$hostId", apiKey, payload.json.toString())
            } catch (_: IOException) {
                return error(503, "Couldn't reach ${app.name} to save login settings")
            }
            if (putReply.code in 400..499) {
                return error(400, ArrAuthCore.parseArrError(putReply.body) ?: "${app.name} rejected the login settings")
            }
            if (putReply.code !in 200..299) {
                return error(502, "${app.name} couldn't save login settings (HTTP ${putReply.code})")
            }

            val exposedToLan = payload.promotedBind != null
            if (exposedToLan) {
                // PUT /config/host has already persisted BindAddress and Forms auth to config.xml.
                // Remove the marker before requesting a restart so auth_guard does not restart twice.
                markerFile.delete()
                val restartOk = try {
                    request("POST", "$base/system/restart", apiKey, emptyPost = true).code in 200..299
                } catch (_: IOException) {
                    false
                }
                if (!restartOk) onRestartFallback()
                onNotice("Homedroid media stack: ${app.name} login is set and now reachable on your network. Homedroid connects it to the other media apps for you.")
            } else {
                onNotice("Homedroid media stack: ${app.name} login is set. Homedroid connects it to the other media apps for you.")
            }

            return SetupResult(
                status = 200,
                body = JSONObject()
                    .put("ok", true)
                    .put("exposedToLan", exposedToLan),
            )
        }
    }

    private fun request(
        method: String,
        url: String,
        apiKey: String,
        jsonBody: String? = null,
        emptyPost: Boolean = false,
    ): HttpReply {
        val conn = (URL(url).openConnection() as HttpURLConnection).apply {
            requestMethod = method
            instanceFollowRedirects = false
            connectTimeout = CONNECT_TIMEOUT_MS
            readTimeout = READ_TIMEOUT_MS
            setRequestProperty("X-Api-Key", apiKey)
            setRequestProperty("Accept", "application/json")
            if (jsonBody != null) {
                val bytes = jsonBody.toByteArray(Charsets.UTF_8)
                doOutput = true
                setRequestProperty("Content-Type", "application/json; charset=utf-8")
                setFixedLengthStreamingMode(bytes.size)
                outputStream.use { it.write(bytes) }
            } else if (emptyPost) {
                doOutput = true
                setFixedLengthStreamingMode(0)
                outputStream.close()
            }
        }
        return try {
            val code = conn.responseCode
            val stream = if (code >= 400) conn.errorStream else conn.inputStream
            val text = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }.orEmpty()
            HttpReply(code, text)
        } finally {
            conn.disconnect()
        }
    }

    private fun error(status: Int, message: String) =
        SetupResult(status, JSONObject().put("error", message))
}
