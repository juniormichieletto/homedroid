package dev.homedroid

import com.sun.net.httpserver.HttpServer
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.util.concurrent.CopyOnWriteArrayList

class ArrAuthCoreTest {
    @Rule
    @JvmField
    val tmp = TemporaryFolder()

    private fun arrApp(id: String = "radarr", port: Int = 7878, api: String = "v3") = AppDef(
        id = id,
        name = id.replaceFirstChar { it.uppercase() },
        description = "test",
        port = port,
        size = "100 MB",
        install = "true",
        uninstall = "true",
        data = listOf("/var/lib/$id"),
        run = listOf("/bin/true"),
        env = emptyMap(),
        storagePath = "/media",
        storageLabel = "Media",
        storageShared = "Media",
        noticePattern = Regex("^Homedroid media stack: (.+)$"),
        noticeText = "$1",
        images = emptyMap(),
        services = emptyList(),
        arches = emptyList(),
        update = UpdateSpec("manual"),
        openable = true,
        authSetup = AuthSetupSpec("arr", "/var/lib/$id/config.xml", api),
    )

    @Test fun parsesXmlIgnoringCommentsAndNormalizesUrlBase() {
        val xml = """
            <Config>
              <!-- <BindAddress>*</BindAddress>
                   <AuthenticationMethod>Forms</AuthenticationMethod> -->
              <BindAddress>127.0.0.1</BindAddress>
              <AuthenticationMethod>None</AuthenticationMethod>
              <AuthenticationEnabled>False</AuthenticationEnabled>
              <UrlBase> /radarr/ </UrlBase>
              <ApiKey>abc123def456</ApiKey>
            </Config>
        """.trimIndent()

        val cfg = ArrAuthCore.parseConfig(xml)
        assertEquals("127.0.0.1", cfg.bindAddress)
        assertEquals("None", cfg.authenticationMethod)
        assertFalse(cfg.authenticationEnabled)
        assertEquals("/radarr", cfg.urlBase)
        assertEquals("abc123def456", cfg.apiKey)

        val st = ArrAuthCore.status(xml)
        assertNotNull(st)
        assertTrue(st!!.pending)
        assertTrue(st.localOnly)
    }

    @Test fun statusReturnsNullOnceConfiguredOrLegacyEnabled() {
        assertNull(ArrAuthCore.status(null))
        assertNull(ArrAuthCore.status(""))
        assertNull(ArrAuthCore.status("<Config><BindAddress>*</BindAddress><AuthenticationMethod>Forms</AuthenticationMethod></Config>"))
        assertNull(ArrAuthCore.status("<Config><BindAddress>127.0.0.1</BindAddress><AuthenticationMethod>None</AuthenticationMethod><AuthenticationEnabled>True</AuthenticationEnabled></Config>"))

        val multiline = ArrAuthCore.status("<Config>\n  <BindAddress>\n    127.0.0.1\n  </BindAddress>\n  <AuthenticationMethod>None</AuthenticationMethod>\n</Config>")
        assertNotNull(multiline)
        assertTrue(multiline!!.pending)
        assertTrue(multiline.localOnly)

        val wildcardPending = ArrAuthCore.status("<Config><BindAddress>*</BindAddress><AuthenticationMethod>None</AuthenticationMethod></Config>")
        assertNotNull(wildcardPending)
        assertTrue(wildcardPending!!.pending)
        assertFalse(wildcardPending.localOnly)
    }

    @Test fun isLoginConfiguredReflectsDiskConfigSafely() {
        val alpine = tmp.newFolder("alpine-cfg")
        val radarr = arrApp()
        assertFalse(ArrAuth.isLoginConfigured(alpine, radarr))

        val cfg = File(alpine, "var/lib/radarr/config.xml").apply { parentFile!!.mkdirs() }
        cfg.writeText("<Config><BindAddress>127.0.0.1</BindAddress><AuthenticationMethod>None</AuthenticationMethod></Config>")
        assertFalse(ArrAuth.isLoginConfigured(alpine, radarr))

        cfg.writeText("<Config><BindAddress>*</BindAddress><AuthenticationMethod>Forms</AuthenticationMethod></Config>")
        assertTrue(ArrAuth.isLoginConfigured(alpine, radarr))

        cfg.writeText("<Config><BindAddress>127.0.0.1</BindAddress><AuthenticationMethod>External</AuthenticationMethod></Config>")
        assertTrue(ArrAuth.isLoginConfigured(alpine, radarr))

        val nonArr = AppDef(
            id = "jellyfin", name = "Jellyfin", description = "d", port = 8096, size = "100 MB",
            install = "true", uninstall = "true", data = emptyList(), run = emptyList(),
            env = emptyMap(), storagePath = null, storageLabel = null, storageShared = null,
            noticePattern = null, noticeText = null, images = emptyMap(), services = emptyList(),
            arches = emptyList(), authSetup = null,
        )
        assertTrue(ArrAuth.isLoginConfigured(alpine, nonArr))
    }

    @Test fun validatesCredentialsAndRejectsControlCharacters() {
        assertEquals("Enter a username", ArrAuthCore.validateCredentials("   ", "ValidPass123", "ValidPass123"))
        assertEquals("Enter a password", ArrAuthCore.validateCredentials("admin", "", ""))
        assertEquals("Use a password of at least 8 characters", ArrAuthCore.validateCredentials("admin", "short7", "short7"))
        assertEquals("Passwords do not match", ArrAuthCore.validateCredentials("admin", "ValidPass123", "Different123"))
        assertEquals("Choose a different password", ArrAuthCore.validateCredentials("admin", "********", "********"))
        assertEquals("Username contains invalid control characters", ArrAuthCore.validateCredentials("adm\nin", "ValidPass123", "ValidPass123"))
        assertEquals("Password contains invalid control characters", ArrAuthCore.validateCredentials("admin", "Valid\nPass123", "Valid\nPass123"))
        assertNull(ArrAuthCore.validateCredentials(" admin ", "  ValidPass123  ", "  ValidPass123  "))
        assertNull(ArrAuthCore.validateCredentials("admin", "My****Pass123", "My****Pass123"))
        assertNull(ArrAuthCore.validateCredentials("admin", "ValidPass123", null))
    }

    @Test fun ensureSetupAllowedRejectsConfiguredAndPlaceholderAccounts() {
        assertNull(ArrAuthCore.ensureSetupAllowed(JSONObject().put("authenticationMethod", "none").put("username", "").put("password", "")))
        assertNull(ArrAuthCore.ensureSetupAllowed(JSONObject().put("authenticationMethod", JSONObject.NULL).put("username", JSONObject.NULL).put("password", JSONObject.NULL)))
        assertNotNull(ArrAuthCore.ensureSetupAllowed(JSONObject().put("authenticationMethod", "forms").put("username", "").put("password", "")))
        assertNotNull(ArrAuthCore.ensureSetupAllowed(JSONObject().put("authenticationMethod", "external").put("username", "").put("password", "")))
        // Sonarr v5 returns "********" for password when configured
        assertNotNull(ArrAuthCore.ensureSetupAllowed(JSONObject().put("authenticationMethod", "none").put("username", "admin").put("password", "********")))
    }

    @Test fun buildsPayloadPromotingBindWhenMarkerPresent() {
        val host = JSONObject()
            .put("id", 1)
            .put("bindAddress", "127.0.0.1")
            .put("port", 7878)
            .put("urlBase", "")
            .put("authenticationMethod", "none")
            .put("authenticationRequired", "enabled")
            .put("username", "")
            .put("password", "")
            .put("passwordConfirmation", "")
            .put("analyticsEnabled", false)

        val promoted = ArrAuthCore.buildSetupPayload(host, " admin ", "SuperSecret1!", "*")
        assertEquals("*", promoted.promotedBind)
        assertEquals("*", promoted.json.getString("bindAddress"))
        assertEquals("forms", promoted.json.getString("authenticationMethod"))
        assertEquals("enabled", promoted.json.getString("authenticationRequired"))
        assertEquals("admin", promoted.json.getString("username"))
        assertEquals("SuperSecret1!", promoted.json.getString("password"))
        assertEquals("SuperSecret1!", promoted.json.getString("passwordConfirmation"))
        assertEquals(7878, promoted.json.getInt("port"))

        val localOnly = ArrAuthCore.buildSetupPayload(host, "admin", "SuperSecret1!", null)
        assertNull(localOnly.promotedBind)
        assertEquals("127.0.0.1", localOnly.json.getString("bindAddress"))

        assertEquals("*", ArrAuthCore.readLanTarget(""))
        assertEquals("192.168.1.50", ArrAuthCore.readLanTarget("192.168.1.50\n"))
        assertNull(ArrAuthCore.readLanTarget("127.0.0.1\n"))
        assertNull(ArrAuthCore.readLanTarget(null))
    }

    @Test fun setupLoginPromotesBindDeletesMarkerAndTriggersRestart() {
        val alpine = tmp.newFolder("alpine")
        val cfgDir = File(alpine, "var/lib/radarr").apply { mkdirs() }
        val cfgFile = File(cfgDir, "config.xml")
        val marker = File(cfgDir, ".homedroid-lan-after-auth").apply { writeText("*\n") }
        cfgFile.writeText(
            """
            <Config>
              <BindAddress>127.0.0.1</BindAddress>
              <ApiKey>test-api-key-0123456789</ApiKey>
              <AuthenticationMethod>None</AuthenticationMethod>
              <UrlBase></UrlBase>
            </Config>
            """.trimIndent(),
        )

        var hostState = JSONObject()
            .put("id", 1)
            .put("bindAddress", "127.0.0.1")
            .put("port", 7878)
            .put("authenticationMethod", "none")
            .put("authenticationRequired", "enabled")
            .put("username", "")
            .put("password", "")
            .put("passwordConfirmation", "")
        var restarts = 0
        val methods = CopyOnWriteArrayList<String>()

        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/api/v3/config/host") { ex ->
            assertEquals("test-api-key-0123456789", ex.requestHeaders.getFirst("X-Api-Key"))
            methods.add("${ex.requestMethod} ${ex.requestURI.path}")
            when (ex.requestMethod) {
                "GET" -> replyJson(ex, 200, hostState.toString())
                "PUT" -> {
                    val body = JSONObject(ex.requestBody.bufferedReader().readText())
                    hostState = body
                    replyJson(ex, 202, body.toString())
                }
                else -> replyJson(ex, 405, """{"message":"Method Not Allowed"}""")
            }
        }
        server.createContext("/api/v3/system/restart") { ex ->
            assertEquals("POST", ex.requestMethod)
            assertEquals("test-api-key-0123456789", ex.requestHeaders.getFirst("X-Api-Key"))
            methods.add("POST ${ex.requestURI.path}")
            restarts++
            replyJson(ex, 200, "{}")
        }
        server.start()
        try {
            val notices = mutableListOf<String>()
            var fallbacks = 0
            val result = ArrAuth.setupLogin(
                alpineRoot = alpine,
                app = arrApp(port = server.address.port),
                username = "admin",
                password = "MyStrongPassword!",
                confirmPassword = "MyStrongPassword!",
                port = server.address.port,
                onRestartFallback = { fallbacks++ },
                onNotice = { notices.add(it) },
            )
            assertEquals(200, result.status)
            assertTrue(result.body.getBoolean("ok"))
            assertTrue(result.body.getBoolean("exposedToLan"))
            assertEquals(1, restarts)
            assertEquals(0, fallbacks)
            assertFalse(marker.exists())
            assertEquals("*", hostState.getString("bindAddress"))
            assertEquals("forms", hostState.getString("authenticationMethod"))
            assertEquals("admin", hostState.getString("username"))
            assertEquals("MyStrongPassword!", hostState.getString("password"))
            assertEquals("MyStrongPassword!", hostState.getString("passwordConfirmation"))
            assertEquals(listOf("GET /api/v3/config/host", "PUT /api/v3/config/host/1", "POST /api/v3/system/restart"), methods)
            assertTrue(notices.single().contains("reachable on your network"))

            // Attempting to run setup again must be rejected with 409.
            val repeat = ArrAuth.setupLogin(
                alpineRoot = alpine,
                app = arrApp(port = server.address.port),
                username = "attacker",
                password = "OtherPassword123",
                confirmPassword = "OtherPassword123",
                port = server.address.port,
            )
            assertEquals(409, repeat.status)
        } finally {
            server.stop(0)
        }
    }

    @Test fun setupLoginHonorsUrlBaseAndUsesRestartFallbackOnHttpFailure() {
        val alpine = tmp.newFolder("alpine-ub")
        val cfgDir = File(alpine, "var/lib/prowlarr").apply { mkdirs() }
        File(cfgDir, "config.xml").writeText(
            """
            <Config>
              <BindAddress>127.0.0.1</BindAddress>
              <ApiKey>prowlarr-key</ApiKey>
              <AuthenticationMethod>None</AuthenticationMethod>
              <UrlBase>/prowlarr</UrlBase>
            </Config>
            """.trimIndent(),
        )
        val marker = File(cfgDir, ".homedroid-lan-after-auth").apply { writeText("*\n") }

        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/prowlarr/api/v1/config/host") { ex ->
            if (ex.requestMethod == "GET") {
                replyJson(
                    ex,
                    200,
                    JSONObject()
                        .put("id", 1)
                        .put("bindAddress", "127.0.0.1")
                        .put("authenticationMethod", "none")
                        .put("username", "")
                        .put("password", "")
                        .toString(),
                )
            } else {
                replyJson(ex, 202, "{}")
            }
        }
        server.createContext("/prowlarr/api/v1/system/restart") { ex ->
            replyJson(ex, 500, """{"message":"restart error"}""")
        }
        server.start()
        try {
            var fallbacks = 0
            val res = ArrAuth.setupLogin(
                alpineRoot = alpine,
                app = arrApp(id = "prowlarr", port = server.address.port, api = "v1"),
                username = "owner",
                password = "ProwlarrPass123!",
                confirmPassword = "ProwlarrPass123!",
                port = server.address.port,
                onRestartFallback = { fallbacks++ },
            )
            assertEquals(200, res.status)
            assertTrue(res.body.getBoolean("exposedToLan"))
            assertEquals(1, fallbacks)
            assertFalse(marker.exists())
        } finally {
            server.stop(0)
        }
    }

    @Test fun setupLoginRejectsAlreadyConfiguredLiveStateSurfaces400AndHandlesOffline() {
        val alpine = tmp.newFolder("alpine-err")
        val cfgDir = File(alpine, "var/lib/sonarr").apply { mkdirs() }
        File(cfgDir, "config.xml").writeText(
            """
            <Config>
              <BindAddress>127.0.0.1</BindAddress>
              <ApiKey>sonarr-key</ApiKey>
              <AuthenticationMethod>None</AuthenticationMethod>
            </Config>
            """.trimIndent(),
        )

        var putCalled = false
        var liveConfigured = true
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/api/v3/config/host") { ex ->
            when (ex.requestMethod) {
                "GET" -> {
                    val host = JSONObject()
                        .put("id", 1)
                        .put("bindAddress", "127.0.0.1")
                        .put("authenticationMethod", if (liveConfigured) "forms" else "none")
                        .put("username", if (liveConfigured) "existing" else "")
                        .put("password", if (liveConfigured) "********" else "")
                    replyJson(ex, 200, host.toString())
                }
                "PUT" -> {
                    putCalled = true
                    replyJson(ex, 400, """[{"propertyName":"Password","errorMessage":"Password too common"}]""")
                }
                else -> replyJson(ex, 405, "{}")
            }
        }
        server.start()
        try {
            val conflict = ArrAuth.setupLogin(
                alpineRoot = alpine,
                app = arrApp(id = "sonarr", port = server.address.port),
                username = "admin",
                password = "ValidPassword99",
                confirmPassword = "ValidPassword99",
                port = server.address.port,
            )
            assertEquals(409, conflict.status)
            assertFalse(putCalled)

            liveConfigured = false
            val badReq = ArrAuth.setupLogin(
                alpineRoot = alpine,
                app = arrApp(id = "sonarr", port = server.address.port),
                username = "admin",
                password = "ValidPassword99",
                confirmPassword = "ValidPassword99",
                port = server.address.port,
            )
            assertEquals(400, badReq.status)
            assertEquals("Password too common", badReq.body.getString("error"))
            assertTrue(putCalled)
        } finally {
            server.stop(0)
        }

        val unusedPort = ServerSocket(0).use { it.localPort }
        val offline = ArrAuth.setupLogin(
            alpineRoot = alpine,
            app = arrApp(id = "sonarr", port = unusedPort),
            username = "admin",
            password = "ValidPassword99",
            confirmPassword = "ValidPassword99",
            port = unusedPort,
        )
        assertEquals(503, offline.status)

        val nonArr = AppDef(
            id = "jellyfin", name = "Jellyfin", description = "d", port = 8096, size = "100 MB",
            install = "true", uninstall = "true", data = emptyList(), run = emptyList(),
            env = emptyMap(), storagePath = null, storageLabel = null, storageShared = null,
            noticePattern = null, noticeText = null, images = emptyMap(), services = emptyList(),
            arches = emptyList(), authSetup = null,
        )
        assertEquals(400, ArrAuth.setupLogin(alpine, nonArr, "admin", "ValidPassword99", "ValidPassword99").status)
    }

    private fun replyJson(ex: com.sun.net.httpserver.HttpExchange, code: Int, json: String) {
        ex.requestBody.readBytes()
        val bytes = json.toByteArray(Charsets.UTF_8)
        ex.responseHeaders.add("Content-Type", "application/json")
        ex.sendResponseHeaders(code, bytes.size.toLong())
        ex.responseBody.use { it.write(bytes) }
    }
}
