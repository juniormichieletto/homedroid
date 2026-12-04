package dev.homedroid

import org.json.JSONArray
import org.json.JSONObject

/**
 * Pure XML, validation, and host-config transformations for authenticated first-run login setup
 * on *arr services (Prowlarr, Radarr, Sonarr). No Android framework dependencies.
 */
object ArrAuthCore {
    data class ConfigState(
        val bindAddress: String?,
        val authenticationMethod: String?,
        val authenticationEnabled: Boolean,
        val apiKey: String?,
        val urlBase: String,
    )

    data class LoginSetupStatus(
        val pending: Boolean,
        val localOnly: Boolean,
    ) {
        fun toJson(): JSONObject = JSONObject()
            .put("pending", pending)
            .put("localOnly", localOnly)
    }

    data class SetupPayload(
        val json: JSONObject,
        val promotedBind: String?,
    )

    /** Removes XML comments so commented-out tags never shadow live settings. */
    fun stripXmlComments(xml: String): String {
        val sb = StringBuilder(xml.length)
        var i = 0
        while (i < xml.length) {
            val start = xml.indexOf("<!--", i)
            if (start < 0) {
                sb.append(xml, i, xml.length)
                break
            }
            sb.append(xml, i, start)
            val end = xml.indexOf("-->", start + 4)
            if (end < 0) break
            i = end + 3
        }
        return sb.toString()
    }

    /** Extracts the trimmed text content of `<tag>...</tag>` outside XML comments, or null. */
    fun xmlTag(xml: String, tag: String): String? {
        val clean = stripXmlComments(xml)
        val open = "<$tag>"
        val close = "</$tag>"
        val start = clean.indexOf(open)
        if (start < 0) return null
        val valStart = start + open.length
        val end = clean.indexOf(close, valStart)
        if (end < 0) return null
        return clean.substring(valStart, end).trim().ifEmpty { null }
    }

    fun normalizeUrlBase(raw: String?): String {
        val trimmed = raw.orEmpty().trim().trim('/')
        return if (trimmed.isEmpty()) "" else "/$trimmed"
    }

    fun isLoopback(bind: String?): Boolean = when (bind.orEmpty().trim().lowercase()) {
        "127.0.0.1", "localhost", "::1", "[::1]" -> true
        else -> false
    }

    fun parseConfig(xml: String): ConfigState = ConfigState(
        bindAddress = xmlTag(xml, "BindAddress"),
        authenticationMethod = xmlTag(xml, "AuthenticationMethod"),
        authenticationEnabled = xmlTag(xml, "AuthenticationEnabled").equals("true", ignoreCase = true),
        apiKey = xmlTag(xml, "ApiKey"),
        urlBase = normalizeUrlBase(xmlTag(xml, "UrlBase")),
    )

    /**
     * Reports whether first-run login creation is still pending according to [configXml].
     * Returns null once authentication is enabled or the config file is absent/empty.
     */
    fun status(configXml: String?): LoginSetupStatus? {
        if (configXml.isNullOrBlank()) return null
        val cfg = parseConfig(configXml)
        val method = cfg.authenticationMethod?.lowercase().orEmpty()
        val pending = (method.isEmpty() || method == "none") && !cfg.authenticationEnabled
        if (!pending) return null
        return LoginSetupStatus(pending = true, localOnly = isLoopback(cfg.bindAddress))
    }

    /**
     * Reads `.homedroid-lan-after-auth` marker content. Returns the target bind address when the
     * app should be exposed beyond loopback after auth is created, or null if it should stay local.
     */
    fun readLanTarget(markerContent: String?): String? {
        if (markerContent == null) return null
        val line = markerContent.substringBefore('\n').trim('\r', ' ', '\t')
        val target = if (line.isEmpty() || '<' in line || '>' in line) "*" else line
        return if (isLoopback(target)) null else target
    }

    /** Validates dashboard-supplied first-run credentials without echoing secrets back. */
    fun validateCredentials(username: String, password: String, confirmPassword: String?): String? {
        val user = username.trim()
        if (user.isEmpty()) return "Enter a username"
        if (user.length > 64) return "Username must be 64 characters or fewer"
        if (user.any { it.code < 0x20 || it.code == 0x7f }) return "Username contains invalid control characters"
        if (password.isEmpty()) return "Enter a password"
        if (password.length < 8) return "Use a password of at least 8 characters"
        if (password.length > 128) return "Password must be 128 characters or fewer"
        if (password.any { it.code < 0x20 || it.code == 0x7f }) return "Password contains invalid control characters"
        // Sonarr v5 treats "********" as "keep existing password" and saves Forms auth without creating a user.
        if (password == "********") return "Choose a different password"
        if (confirmPassword != null && password != confirmPassword) return "Passwords do not match"
        return null
    }

    /**
     * Ensures the live `*arr` host config has not already been claimed by another user.
     * Returns an error message if already configured, or null if first-run setup is allowed.
     */
    fun ensureSetupAllowed(host: JSONObject): String? {
        val method = host.str("authenticationMethod").trim().lowercase()
        val user = host.str("username").trim()
        val pass = host.str("password").trim()
        val unconfiguredMethod = method.isEmpty() || method == "none"
        return if (unconfiguredMethod && user.isEmpty() && pass.isEmpty()) null else "Login is already configured"
    }

    /**
     * Builds the `PUT /config/host/{id}` payload that enables Forms auth and promotes
     * `bindAddress` from `127.0.0.1` to [lanTarget] when a LAN promotion marker is active.
     */
    fun buildSetupPayload(
        host: JSONObject,
        username: String,
        password: String,
        lanTarget: String?,
    ): SetupPayload {
        val copy = JSONObject(host.toString())
        copy.put("authenticationMethod", "forms")
        copy.put("authenticationRequired", "enabled")
        copy.put("username", username.trim())
        copy.put("password", password)
        copy.put("passwordConfirmation", password)
        val currentBind = host.str("bindAddress").trim()
        val promoted = if (lanTarget != null && currentBind == "127.0.0.1" && !isLoopback(lanTarget)) {
            copy.put("bindAddress", lanTarget)
            lanTarget
        } else {
            null
        }
        return SetupPayload(copy, promoted)
    }

    /** Extracts a safe, concise error message from a `*arr` HTTP error payload. */
    fun parseArrError(body: String): String? {
        val trimmed = body.trim()
        if (trimmed.isEmpty()) return null
        val raw: String? = try {
            when {
                trimmed.startsWith("[") -> {
                    val arr = JSONArray(trimmed)
                    (0 until arr.length()).firstNotNullOfOrNull { idx ->
                        arr.optJSONObject(idx)?.let { obj ->
                            obj.str("errorMessage").ifBlank { obj.str("message") }.ifBlank { obj.str("error") }.ifBlank { null }
                        }
                    }
                }
                trimmed.startsWith("{") -> {
                    val obj = JSONObject(trimmed)
                    obj.str("message").ifBlank { obj.str("errorMessage") }.ifBlank { obj.str("error") }.ifBlank { null }
                }
                else -> null
            }
        } catch (_: Exception) {
            null
        }
        return raw?.replace(Regex("[\\r\\n\\t]+"), " ")?.trim()?.take(200)?.ifEmpty { null }
    }

    private fun JSONObject.str(key: String): String =
        if (isNull(key)) "" else optString(key, "")
}
