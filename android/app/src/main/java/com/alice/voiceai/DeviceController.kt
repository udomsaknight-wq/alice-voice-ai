package com.alice.voiceai

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.location.Address
import android.location.Geocoder
import android.location.Location
import android.location.LocationManager
import android.net.Uri
import android.os.Build
import android.provider.AlarmClock
import android.provider.ContactsContract
import android.provider.MediaStore
import android.provider.Settings
import androidx.core.content.ContextCompat
import org.json.JSONArray
import org.json.JSONObject
import java.util.Locale
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * ควบคุมการทำงานบนมือถือ Android (ออกแบบพิเศษสำหรับ Samsung S24 Ultra / One UI และ Android ทั่วไป):
 * - เข้าถึงและเปิดได้ทุกแอปในเครื่อง (Launcher + System + Samsung One UI + แอปธนาคารไทย)
 * - ค้นหาสถานที่ใกล้ฉัน (ร้านอาหาร, โรงพยาบาล, ปั๊มน้ำมัน ฯลฯ) และเปิด Google Maps นำทางทันที
 * - โทรหาเพื่อนจากสมุดรายชื่อ, อ่านพิกัด GPS (Non-blocking Cache), ตั้งปลุก, ไฟฉาย
 */
class DeviceController(private val context: Context) {

    @Volatile private var cachedLocationJson: String? = null
    @Volatile private var cachedLocationAt: Long = 0L
    @Volatile private var cachedLauncherApps: List<Pair<String, String>> = emptyList()
    @Volatile private var cachedAppsAt: Long = 0L
    private val appsCacheLock = Any()
    private val bgExecutor = Executors.newSingleThreadExecutor()

    companion object {
        private const val LOCATION_CACHE_MS = 5 * 60 * 1000L
        private const val APPS_CACHE_MS = 5 * 60 * 1000L

        private val APP_ALIASES: Map<String, List<String>> = mapOf(
            // Samsung S24 Ultra / One UI Native Apps
            "camera" to listOf("com.sec.android.app.camera"),
            "กล้อง" to listOf("com.sec.android.app.camera"),
            "gallery" to listOf("com.sec.android.gallery3d", "com.google.android.apps.photos"),
            "แกลเลอรี่" to listOf("com.sec.android.gallery3d", "com.google.android.apps.photos"),
            "แกลเลอรี" to listOf("com.sec.android.gallery3d", "com.google.android.apps.photos"),
            "รูปภาพ" to listOf("com.sec.android.gallery3d", "com.google.android.apps.photos"),
            "samsung notes" to listOf("com.samsung.android.app.notes"),
            "โน้ต" to listOf("com.samsung.android.app.notes", "com.google.android.keep"),
            "จดบันทึก" to listOf("com.samsung.android.app.notes", "com.google.android.keep"),
            "notes" to listOf("com.samsung.android.app.notes", "com.google.android.keep"),
            "my files" to listOf("com.sec.android.app.myfiles", "com.google.android.apps.nbu.files"),
            "ไฟล์ส่วนตัว" to listOf("com.sec.android.app.myfiles", "com.google.android.apps.nbu.files"),
            "ไฟล์ของฉัน" to listOf("com.sec.android.app.myfiles", "com.google.android.apps.nbu.files"),
            "samsung internet" to listOf("com.sec.android.app.sbrowser"),
            "อินเทอร์เน็ต" to listOf("com.sec.android.app.sbrowser", "com.android.chrome"),
            "messages" to listOf("com.samsung.android.messaging", "com.google.android.apps.messaging"),
            "ข้อความ" to listOf("com.samsung.android.messaging", "com.google.android.apps.messaging"),
            "sms" to listOf("com.samsung.android.messaging", "com.google.android.apps.messaging"),
            "phone" to listOf("com.samsung.android.dialer", "com.google.android.dialer"),
            "โทรศัพท์" to listOf("com.samsung.android.dialer", "com.google.android.dialer"),
            "contacts" to listOf("com.samsung.android.app.contacts", "com.google.android.contacts"),
            "รายชื่อ" to listOf("com.samsung.android.app.contacts", "com.google.android.contacts"),
            "clock" to listOf("com.sec.android.app.clockpackage", "com.google.android.deskclock"),
            "นาฬิกา" to listOf("com.sec.android.app.clockpackage", "com.google.android.deskclock"),
            "นาฬิกาปลุก" to listOf("com.sec.android.app.clockpackage", "com.google.android.deskclock"),
            "calendar" to listOf("com.samsung.android.calendar", "com.google.android.calendar"),
            "ปฏิทิน" to listOf("com.samsung.android.calendar", "com.google.android.calendar"),
            "calculator" to listOf("com.sec.android.app.popupcalculator", "com.google.android.calculator"),
            "เครื่องคิดเลข" to listOf("com.sec.android.app.popupcalculator", "com.google.android.calculator"),
            "samsung health" to listOf("com.sec.android.app.shealth"),
            "สุขภาพ" to listOf("com.sec.android.app.shealth"),
            "samsung wallet" to listOf("com.samsung.android.spay"),
            "samsung pay" to listOf("com.samsung.android.spay"),
            "smartthings" to listOf("com.samsung.android.oneconnect"),
            "สมาร์ทติงส์" to listOf("com.samsung.android.oneconnect"),
            "voice recorder" to listOf("com.sec.android.app.voicenote"),
            "บันทึกเสียง" to listOf("com.sec.android.app.voicenote"),
            "galaxy store" to listOf("com.sec.android.app.samsungapps"),
            "play store" to listOf("com.android.vending"),
            "เพลย์สโตร์" to listOf("com.android.vending"),
            "settings" to listOf("com.android.settings"),
            "ตั้งค่า" to listOf("com.android.settings"),
            "การตั้งค่า" to listOf("com.android.settings"),

            // Weather
            "weather" to listOf(
                "com.sec.android.daemonapp",
                "com.google.android.apps.weather",
                "com.accuweather.android",
                "com.weather.Weather",
                "com.miui.weather2",
                "com.coloros.weather2"
            ),
            "สภาพอากาศ" to listOf(
                "com.sec.android.daemonapp",
                "com.google.android.apps.weather",
                "com.accuweather.android",
                "com.weather.Weather"
            ),
            "อากาศ" to listOf(
                "com.sec.android.daemonapp",
                "com.google.android.apps.weather",
                "com.accuweather.android"
            ),

            // Social, Media & Communication
            "facebook" to listOf("com.facebook.katana", "com.facebook.lite"),
            "เฟซบุ๊ก" to listOf("com.facebook.katana", "com.facebook.lite"),
            "เฟสบุ๊ค" to listOf("com.facebook.katana", "com.facebook.lite"),
            "เฟส" to listOf("com.facebook.katana", "com.facebook.lite"),
            "messenger" to listOf("com.facebook.orca", "com.facebook.mlite"),
            "แมสเซนเจอร์" to listOf("com.facebook.orca", "com.facebook.mlite"),
            "line" to listOf("jp.naver.line.android"),
            "ไลน์" to listOf("jp.naver.line.android"),
            "youtube" to listOf("com.google.android.youtube"),
            "ยูทูป" to listOf("com.google.android.youtube"),
            "ยูทูบ" to listOf("com.google.android.youtube"),
            "youtube music" to listOf("com.google.android.apps.youtube.music"),
            "tiktok" to listOf("com.ss.android.ugc.trill", "com.zhiliaoapp.musically"),
            "ติ๊กต็อก" to listOf("com.ss.android.ugc.trill", "com.zhiliaoapp.musically"),
            "ติ๊กต๊อก" to listOf("com.ss.android.ugc.trill", "com.zhiliaoapp.musically"),
            "instagram" to listOf("com.instagram.android"),
            "ไอจี" to listOf("com.instagram.android"),
            "อินสตาแกรม" to listOf("com.instagram.android"),
            "threads" to listOf("com.instagram.barcelona"),
            "whatsapp" to listOf("com.whatsapp"),
            "telegram" to listOf("org.telegram.messenger"),
            "discord" to listOf("com.discord"),
            "x" to listOf("com.twitter.android"),
            "twitter" to listOf("com.twitter.android"),
            "ทวิตเตอร์" to listOf("com.twitter.android"),
            "spotify" to listOf("com.spotify.music"),
            "สปอติฟาย" to listOf("com.spotify.music"),
            "netflix" to listOf("com.netflix.mediaclient"),
            "เน็ตฟลิกซ์" to listOf("com.netflix.mediaclient"),

            // Maps, Google & Productivity
            "maps" to listOf("com.google.android.apps.maps"),
            "map" to listOf("com.google.android.apps.maps"),
            "google maps" to listOf("com.google.android.apps.maps"),
            "แผนที่" to listOf("com.google.android.apps.maps"),
            "แมพ" to listOf("com.google.android.apps.maps"),
            "กูเกิลแมพ" to listOf("com.google.android.apps.maps"),
            "chrome" to listOf("com.android.chrome"),
            "โครม" to listOf("com.android.chrome"),
            "gmail" to listOf("com.google.android.gm"),
            "จีเมล" to listOf("com.google.android.gm"),
            "อีเมล" to listOf("com.google.android.gm"),
            "drive" to listOf("com.google.android.apps.docs"),
            "กูเกิลไดรฟ์" to listOf("com.google.android.apps.docs"),
            "translate" to listOf("com.google.android.apps.translate"),
            "แปลภาษา" to listOf("com.google.android.apps.translate"),
            "chatgpt" to listOf("com.openai.chatgpt"),
            "gemini" to listOf("com.google.android.apps.bard"),

            // Shopping & Delivery
            "shopee" to listOf("com.shopee.th"),
            "ช้อปปี้" to listOf("com.shopee.th"),
            "lazada" to listOf("com.lazada.android"),
            "ลาซาด้า" to listOf("com.lazada.android"),
            "grab" to listOf("com.grabtaxi.passenger"),
            "แกร็บ" to listOf("com.grabtaxi.passenger"),
            "line man" to listOf("com.linecorp.linemanth"),
            "ไลน์แมน" to listOf("com.linecorp.linemanth"),
            "7-eleven" to listOf("com.seveneleven.th"),
            "เซเว่น" to listOf("com.seveneleven.th"),

            // Thai Banking & Wallets
            "kplus" to listOf("com.kasikorn.retail.mbanking.wap"),
            "เคพลัส" to listOf("com.kasikorn.retail.mbanking.wap"),
            "กสิกร" to listOf("com.kasikorn.retail.mbanking.wap"),
            "scb" to listOf("com.scb.phone"),
            "ไทยพาณิชย์" to listOf("com.scb.phone"),
            "กรุงไทย" to listOf("ktbcs.netbank"),
            "krungthai" to listOf("ktbcs.netbank"),
            "กรุงศรี" to listOf("com.krungsri.kma"),
            "กรุงเทพ" to listOf("com.bbl.mobilebanking"),
            "ttb" to listOf("com.TMBTOUCH.PRODUCTION"),
            "ทีทีบี" to listOf("com.TMBTOUCH.PRODUCTION"),
            "ออมสิน" to listOf("com.gsb.mymo"),
            "mymo" to listOf("com.gsb.mymo"),
            "เป๋าตัง" to listOf("com.ktb.customer.qr"),
            "truemoney" to listOf("th.co.truemoney.wallet"),
            "ทรูมันนี่" to listOf("th.co.truemoney.wallet")
        )
    }

    fun hasLocationPermission(): Boolean {
        return ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED
    }

    fun hasContactsPermission(): Boolean {
        return ContextCompat.checkSelfPermission(context, Manifest.permission.READ_CONTACTS) == PackageManager.PERMISSION_GRANTED
    }

    fun hasCallPermission(): Boolean {
        return ContextCompat.checkSelfPermission(context, Manifest.permission.CALL_PHONE) == PackageManager.PERMISSION_GRANTED
    }

    private fun startActivitySafely(intent: Intent): Boolean {
        return try {
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(intent)
            true
        } catch (_: Exception) {
            false
        }
    }

    /** อุ่นแคชรายชื่อแอปทั้งหมดบน S24 Ultra และพิกัด GPS ใน Background Thread เพื่อให้คำสั่งแรกทำงานทันที (<5ms) */
    fun warmCachesAsync() {
        try {
            bgExecutor.execute {
                try { getCachedLauncherApps(context.packageManager) } catch (_: Exception) {}
                if (hasLocationPermission()) {
                    try { getLocationJson() } catch (_: Exception) {}
                }
            }
        } catch (_: Exception) {}
    }

    fun listInstalledAppsJson(): JSONObject {
        val apps = getCachedLauncherApps(context.packageManager)
        val arr = JSONArray()
        for ((label, pkg) in apps) {
            arr.put(JSONObject().put("name", label).put("packageName", pkg))
        }
        return JSONObject().put("ok", true).put("count", apps.size).put("apps", arr)
    }

    fun openApp(rawQuery: String): JSONObject {
        val query = rawQuery.trim()
        if (query.isEmpty()) return JSONObject().put("ok", false).put("error", "ไม่ได้ระบุชื่อแอป")
        val lower = query.lowercase(Locale.ROOT)
        val pm = context.packageManager

        // คำสั่งระบบพิเศษ (กล้อง / ตั้งค่า / นาฬิกาปลุก)
        if (lower in listOf("settings", "ตั้งค่า", "การตั้งค่า")) {
            if (startActivitySafely(Intent(Settings.ACTION_SETTINGS))) {
                return JSONObject().put("ok", true).put("app", "การตั้งค่า")
            }
        }
        if (lower in listOf("camera", "กล้อง", "ถ่ายรูป")) {
            val secCam = pm.getLaunchIntentForPackage("com.sec.android.app.camera")
            if (secCam != null && startActivitySafely(secCam)) {
                return JSONObject().put("ok", true).put("app", "กล้อง")
            }
            if (startActivitySafely(Intent(MediaStore.INTENT_ACTION_STILL_IMAGE_CAMERA))) {
                return JSONObject().put("ok", true).put("app", "กล้อง")
            }
        }
        if (lower in listOf("clock", "alarm", "นาฬิกา", "นาฬิกาปลุก")) {
            val secClock = pm.getLaunchIntentForPackage("com.sec.android.app.clockpackage")
            if (secClock != null && startActivitySafely(secClock)) {
                return JSONObject().put("ok", true).put("app", "นาฬิกา")
            }
            if (startActivitySafely(Intent(AlarmClock.ACTION_SHOW_ALARMS))) {
                return JSONObject().put("ok", true).put("app", "นาฬิกาปลุก")
            }
        }

        // 1. ตรวจจากชื่อแพ็กเกจตรงๆ หรือตาราง Alias (Samsung One UI + แอปยอดนิยม + ธนาคารไทย)
        val candidatePackages = mutableListOf<String>()
        if (lower.contains(".")) candidatePackages.add(query)
        APP_ALIASES[lower]?.let { candidatePackages.addAll(it) }
        for ((alias, pkgs) in APP_ALIASES) {
            if (lower.contains(alias) || (lower.length >= 2 && alias.contains(lower))) {
                candidatePackages.addAll(pkgs)
            }
        }
        for (pkg in candidatePackages.distinct()) {
            val launch = pm.getLaunchIntentForPackage(pkg)
            if (launch != null && startActivitySafely(launch)) {
                val label = try {
                    val info = pm.getApplicationInfo(pkg, 0)
                    pm.getApplicationLabel(info).toString()
                } catch (_: Exception) {
                    query
                }
                return JSONObject().put("ok", true).put("app", label).put("packageName", pkg)
            }
        }

        // 2. ค้นหาแบบ Fuzzy จากทุกแอปที่ติดตั้งบนเครื่อง (Launcher + System Launchable Apps)
        val apps = getCachedLauncherApps(pm)
        val normalizedQ = lower.replace(Regex("[\\s._-]+"), "")
        val qTokens = lower.split(Regex("[\\s._-]+")).filter { it.length >= 2 }
        var bestPkg: String? = null
        var bestLabel: String? = null
        var bestScore = 0

        for ((label, pkg) in apps) {
            val normLabel = label.lowercase(Locale.ROOT).replace(Regex("[\\s._-]+"), "")
            val lowerPkg = pkg.lowercase(Locale.ROOT)
            val pkgTail = lowerPkg.substringAfterLast('.')
            var score = when {
                normLabel == normalizedQ -> 100
                normLabel.startsWith(normalizedQ) -> 85
                normLabel.contains(normalizedQ) -> 68
                normalizedQ.length >= 3 && normalizedQ.contains(normLabel) && normLabel.length >= 3 -> 52
                pkgTail == normalizedQ -> 75
                lowerPkg.contains(normalizedQ) && normalizedQ.length >= 3 -> 45
                else -> 0
            }
            if (score == 0 && qTokens.isNotEmpty()) {
                val hits = qTokens.count { tok -> normLabel.contains(tok) || lowerPkg.contains(tok) }
                if (hits > 0) score = 25 + hits * 15
            }
            if (score > bestScore) {
                bestScore = score
                bestPkg = pkg
                bestLabel = label
            }
        }

        if (bestPkg != null && bestScore >= 40) {
            val launch = pm.getLaunchIntentForPackage(bestPkg)
            if (launch != null && startActivitySafely(launch)) {
                return JSONObject().put("ok", true).put("app", bestLabel ?: query).put("packageName", bestPkg)
            }
        }

        // 3. Fallback สำหรับแอปสภาพอากาศหากเครื่องไม่มีแอปสภาพอากาศแยก
        if (lower.contains("weather") || lower.contains("อากาศ")) {
            val webWeather = Intent(Intent.ACTION_VIEW, Uri.parse("https://www.google.com/search?q=" + Uri.encode("สภาพอากาศวันนี้")))
            if (startActivitySafely(webWeather)) {
                return JSONObject().put("ok", true).put("app", "พยากรณ์อากาศ")
            }
        }

        return JSONObject().put("ok", false).put("error", "ไม่พบแอป $query ในเครื่องนี้ค่ะ")
    }

    /**
     * ค้นหาสถานที่ใกล้ฉัน (ร้านอาหาร, โรงพยาบาล, ปั๊มน้ำมัน, เซเว่น ฯลฯ) แล้วเปิด Google Maps แสดง/นำทางทันที
     */
    fun searchNearbyMaps(rawQuery: String, autoNavigate: Boolean = false): JSONObject {
        val clean = rawQuery
            .replace(Regex("(?:ใกล้ฉัน|ใกล้ๆฉัน|ใกล้ๆ|แถวนี้|ที่ใกล้ที่สุด|ใกล้ที่สุด)"), "")
            .trim()
        val target = clean.ifEmpty { rawQuery.trim() }
        if (target.isEmpty()) return JSONObject().put("ok", false).put("error", "ไม่ได้ระบุสถานที่ที่ต้องการค้นหา")

        // กรณีสั่งนำทางไปจุดใกล้ที่สุดโดยตรง (เช่น "พาไปโรงพยาบาลใกล้ฉัน")
        if (autoNavigate) {
            val navUri = Uri.parse("google.navigation:q=${Uri.encode("$target ใกล้ฉัน")}&mode=d")
            val navIntent = Intent(Intent.ACTION_VIEW, navUri).apply {
                setPackage("com.google.android.apps.maps")
            }
            if (startActivitySafely(navIntent)) {
                return JSONObject().put("ok", true).put("query", target).put("mode", "navigate")
            }
        }

        // ใช้พิกัด GPS ปัจจุบันจาก Cache (0ms) เพื่อให้ Google Maps ปักหมุดรอบตัวผู้ใช้แม่นยำทันที
        val loc = getCachedLocationInstant()
        val geoUri = if (loc.optBoolean("ok", false)) {
            val lat = loc.optDouble("lat", 0.0)
            val lon = loc.optDouble("lon", 0.0)
            Uri.parse("geo:$lat,$lon?q=${Uri.encode(target)}")
        } else {
            Uri.parse("geo:0,0?q=${Uri.encode("$target ใกล้ฉัน")}")
        }

        val mapsIntent = Intent(Intent.ACTION_VIEW, geoUri).apply {
            setPackage("com.google.android.apps.maps")
        }
        if (startActivitySafely(mapsIntent)) {
            return JSONObject().put("ok", true).put("query", target).put("mode", "nearby_map")
        }

        // Fallback กรณีเครื่องไม่มีแอป Google Maps -> เปิดผ่านเบราว์เซอร์
        val webUri = Uri.parse("https://www.google.com/maps/search/?api=1&query=${Uri.encode("$target ใกล้ฉัน")}")
        if (startActivitySafely(Intent(Intent.ACTION_VIEW, webUri))) {
            return JSONObject().put("ok", true).put("query", target).put("mode", "web")
        }

        return JSONObject().put("ok", false).put("error", "ไม่สามารถเปิดแผนที่ค้นหา $target ได้ค่ะ")
    }

    fun navigateMaps(destination: String, mode: String): JSONObject {
        val dest = destination.trim()
        if (dest.isEmpty()) return JSONObject().put("ok", false).put("error", "ไม่ได้ระบุปลายทาง")
        val safeMode = when (mode.lowercase(Locale.ROOT)) {
            "w", "walk", "walking", "เดิน" -> "w"
            "b", "bike", "bicycle", "จักรยาน" -> "b"
            "l", "moto", "motorcycle", "มอเตอร์ไซค์" -> "l"
            else -> "d"
        }

        val navUri = Uri.parse("google.navigation:q=${Uri.encode(dest)}&mode=$safeMode")
        val mapsIntent = Intent(Intent.ACTION_VIEW, navUri).apply {
            setPackage("com.google.android.apps.maps")
        }
        if (startActivitySafely(mapsIntent)) {
            return JSONObject().put("ok", true).put("destination", dest).put("mode", safeMode)
        }

        val travelMode = when (safeMode) {
            "w" -> "walking"
            "b" -> "bicycling"
            "l" -> "two-wheeler"
            else -> "driving"
        }
        val webUri = Uri.parse("https://www.google.com/maps/dir/?api=1&destination=${Uri.encode(dest)}&travelmode=$travelMode")
        if (startActivitySafely(Intent(Intent.ACTION_VIEW, webUri))) {
            return JSONObject().put("ok", true).put("destination", dest).put("mode", safeMode).put("via", "web")
        }

        return JSONObject().put("ok", false).put("error", "ไม่สามารถเปิดแผนที่ได้ค่ะ")
    }

    fun callContact(rawQuery: String): JSONObject {
        val query = rawQuery.trim()
        if (query.isEmpty()) return JSONObject().put("ok", false).put("error", "ไม่ได้ระบุชื่อหรือเบอร์โทร")

        val digits = query.replace(Regex("[^0-9+*#]"), "")
        if (digits.length >= 3 && query.replace(Regex("[\\s\\-+*#()0-9]"), "").isEmpty()) {
            return dialOrCallNumber(digits, digits)
        }

        if (!hasContactsPermission()) {
            return JSONObject().put("ok", false).put("needsPermission", "contacts").put("query", query)
        }

        val lowerQ = query.lowercase(Locale.ROOT).replace(Regex("^(คุณ|พี่|น้อง|เพื่อน)\\s*"), "").trim()
        var bestName: String? = null
        var bestNumber: String? = null
        var bestScore = 0

        try {
            val projection = arrayOf(
                ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME,
                ContactsContract.CommonDataKinds.Phone.NUMBER
            )
            context.contentResolver.query(
                ContactsContract.CommonDataKinds.Phone.CONTENT_URI,
                projection, null, null, null
            )?.use { cursor ->
                val nameIdx = cursor.getColumnIndex(ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME)
                val numIdx = cursor.getColumnIndex(ContactsContract.CommonDataKinds.Phone.NUMBER)
                while (cursor.moveToNext()) {
                    val name = if (nameIdx >= 0) cursor.getString(nameIdx)?.trim().orEmpty() else ""
                    val num = if (numIdx >= 0) cursor.getString(numIdx)?.trim().orEmpty() else ""
                    if (name.isEmpty() || num.isEmpty()) continue
                    val normName = name.lowercase(Locale.ROOT)
                    val score = when {
                        normName == lowerQ || normName == query.lowercase(Locale.ROOT) -> 100
                        normName.startsWith(lowerQ) -> 80
                        normName.contains(lowerQ) -> 60
                        lowerQ.length >= 2 && lowerQ.contains(normName) -> 45
                        else -> 0
                    }
                    if (score > bestScore) {
                        bestScore = score
                        bestName = name
                        bestNumber = num
                    }
                }
            }
        } catch (_: Exception) {
            return JSONObject().put("ok", false).put("error", "ไม่สามารถอ่านสมุดรายชื่อได้ค่ะ")
        }

        if (bestNumber != null) {
            val cleanNum = bestNumber.replace(Regex("[^0-9+*#]"), "")
            return dialOrCallNumber(cleanNum, bestName ?: query)
        }
        return JSONObject().put("ok", false).put("error", "ไม่พบรายชื่อ $query ในสมุดโทรศัพท์ค่ะ")
    }

    private fun dialOrCallNumber(number: String, displayName: String): JSONObject {
        val action = if (hasCallPermission()) Intent.ACTION_CALL else Intent.ACTION_DIAL
        val intent = Intent(action, Uri.parse("tel:${Uri.encode(number)}"))
        return if (startActivitySafely(intent)) {
            JSONObject()
                .put("ok", true)
                .put("name", displayName)
                .put("number", number)
                .put("directCall", action == Intent.ACTION_CALL)
        } else {
            JSONObject().put("ok", false).put("error", "ไม่สามารถเปิดหน้าจอโทรออกได้ค่ะ")
        }
    }

    /** รวมทุกแอปที่เปิดได้บนเครื่องแบบ Thread-safe และไม่สแกนซ้ำ (Launcher + Non-overlay Launchable Apps) */
    private fun getCachedLauncherApps(pm: PackageManager): List<Pair<String, String>> {
        val now = System.currentTimeMillis()
        val cached = cachedLauncherApps
        if (cached.isNotEmpty() && (now - cachedAppsAt) < APPS_CACHE_MS) return cached

        synchronized(appsCacheLock) {
            val recheck = cachedLauncherApps
            if (recheck.isNotEmpty() && (System.currentTimeMillis() - cachedAppsAt) < APPS_CACHE_MS) return recheck

            val seen = LinkedHashMap<String, String>()
            val mainIntent = Intent(Intent.ACTION_MAIN, null).addCategory(Intent.CATEGORY_LAUNCHER)
            val resolved = try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    pm.queryIntentActivities(mainIntent, PackageManager.ResolveInfoFlags.of(0))
                } else {
                    @Suppress("DEPRECATION")
                    pm.queryIntentActivities(mainIntent, 0)
                }
            } catch (_: Exception) {
                emptyList()
            }
            for (ri in resolved) {
                val pkg = ri.activityInfo?.packageName.orEmpty()
                val label = ri.loadLabel(pm).toString().trim()
                if (pkg.isNotEmpty() && label.isNotEmpty() && pkg != context.packageName) {
                    seen[pkg] = label
                }
            }

            val installed = try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    pm.getInstalledApplications(PackageManager.ApplicationInfoFlags.of(0))
                } else {
                    @Suppress("DEPRECATION")
                    pm.getInstalledApplications(0)
                }
            } catch (_: Exception) {
                emptyList()
            }
            for (ai in installed) {
                val pkg = ai.packageName.orEmpty()
                if (pkg.isEmpty() || pkg == context.packageName || seen.containsKey(pkg)) continue
                if (pkg.contains(".overlay") || pkg.startsWith("com.android.internal") || pkg.startsWith("android.auto_generated")) continue
                if (pm.getLaunchIntentForPackage(pkg) != null) {
                    val label = try { pm.getApplicationLabel(ai).toString().trim() } catch (_: Exception) { "" }
                    if (label.isNotEmpty()) seen[pkg] = label
                }
            }

            val list = seen.entries.map { Pair(it.value, it.key) }
            cachedLauncherApps = list
            cachedAppsAt = System.currentTimeMillis()
            return list
        }
    }

    /** คืนค่าพิกัดจาก Cache ทันที (0ms ไม่บล็อก WebView) และสั่งอัปเดตเบื้องหลังถ้าข้อมูลเก่า */
    fun getCachedLocationInstant(): JSONObject {
        if (!hasLocationPermission()) return JSONObject().put("ok", false)
        val now = System.currentTimeMillis()
        val cached = cachedLocationJson
        if (cached != null) {
            if ((now - cachedLocationAt) >= LOCATION_CACHE_MS) refreshLocationAsync()
            return try { JSONObject(cached) } catch (_: Exception) { JSONObject().put("ok", false) }
        }
        refreshLocationAsync()
        return JSONObject().put("ok", false)
    }

    fun refreshLocationAsync() {
        if (!hasLocationPermission()) return
        try {
            bgExecutor.execute {
                try { getLocationJson() } catch (_: Exception) {}
            }
        } catch (_: Exception) {}
    }

    fun shutdown() {
        try { bgExecutor.shutdownNow() } catch (_: Exception) {}
    }

    @SuppressLint("MissingPermission")
    fun getLocationJson(): JSONObject {
        if (!hasLocationPermission()) {
            return JSONObject().put("ok", false).put("needsPermission", "location")
        }
        val now = System.currentTimeMillis()
        cachedLocationJson?.let { cached ->
            if ((now - cachedLocationAt) < LOCATION_CACHE_MS) {
                return try { JSONObject(cached) } catch (_: Exception) { JSONObject().put("ok", false) }
            }
        }

        val lm = context.getSystemService(Context.LOCATION_SERVICE) as? LocationManager
            ?: return JSONObject().put("ok", false).put("error", "ไม่พบระบบระบุตำแหน่ง")

        val providers = mutableListOf<String>()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) providers.add(LocationManager.FUSED_PROVIDER)
        providers.add(LocationManager.GPS_PROVIDER)
        providers.add(LocationManager.NETWORK_PROVIDER)
        providers.add(LocationManager.PASSIVE_PROVIDER)

        var bestLoc: Location? = null
        for (p in providers) {
            try {
                val loc = lm.getLastKnownLocation(p) ?: continue
                if (bestLoc == null || loc.time > bestLoc.time) {
                    bestLoc = loc
                }
            } catch (_: Exception) {}
        }

        if (bestLoc == null) {
            return JSONObject().put("ok", false).put("error", "ยังไม่ได้รับพิกัด GPS กรุณาเปิดตำแหน่ง (Location) บนมือถือ")
        }

        val city = resolveCityName(bestLoc.latitude, bestLoc.longitude)
        val out = JSONObject()
            .put("ok", true)
            .put("lat", bestLoc.latitude)
            .put("lon", bestLoc.longitude)
            .put("city", city)
        cachedLocationJson = out.toString()
        cachedLocationAt = now
        return out
    }

    private fun resolveCityName(lat: Double, lon: Double): String {
        if (!Geocoder.isPresent()) return ""
        return try {
            val geocoder = Geocoder(context, Locale.forLanguageTag("th-TH"))
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                var resultName = ""
                val latch = CountDownLatch(1)
                geocoder.getFromLocation(lat, lon, 1, object : Geocoder.GeocodeListener {
                    override fun onGeocode(addresses: MutableList<Address>) {
                        val a = addresses.firstOrNull()
                        resultName = a?.subAdminArea ?: a?.locality ?: a?.adminArea ?: ""
                        latch.countDown()
                    }
                    override fun onError(errorMessage: String?) {
                        latch.countDown()
                    }
                })
                latch.await(800, TimeUnit.MILLISECONDS)
                resultName
            } else {
                @Suppress("DEPRECATION")
                val list = geocoder.getFromLocation(lat, lon, 1)
                val a = list?.firstOrNull()
                a?.subAdminArea ?: a?.locality ?: a?.adminArea ?: ""
            }
        } catch (_: Exception) {
            ""
        }
    }

    fun setAlarm(hour: Int, minute: Int, label: String): JSONObject {
        val h = hour.coerceIn(0, 23)
        val m = minute.coerceIn(0, 59)
        val intent = Intent(AlarmClock.ACTION_SET_ALARM).apply {
            putExtra(AlarmClock.EXTRA_HOUR, h)
            putExtra(AlarmClock.EXTRA_MINUTES, m)
            if (label.isNotBlank()) putExtra(AlarmClock.EXTRA_MESSAGE, label)
            putExtra(AlarmClock.EXTRA_SKIP_UI, false)
        }
        return if (startActivitySafely(intent)) {
            JSONObject().put("ok", true).put("hour", h).put("minute", m)
        } else {
            JSONObject().put("ok", false).put("error", "ไม่สามารถตั้งนาฬิกาปลุกได้ค่ะ")
        }
    }

    fun toggleFlashlight(on: Boolean): JSONObject {
        return try {
            val cm = context.getSystemService(Context.CAMERA_SERVICE) as CameraManager
            var targetId: String? = null
            for (id in cm.cameraIdList) {
                val chars = cm.getCameraCharacteristics(id)
                val hasFlash = chars.get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true
                val facing = chars.get(CameraCharacteristics.LENS_FACING)
                if (hasFlash && facing == CameraCharacteristics.LENS_FACING_BACK) {
                    targetId = id
                    break
                }
            }
            if (targetId == null) {
                JSONObject().put("ok", false).put("error", "ไม่พบไฟฉายในเครื่องนี้")
            } else {
                cm.setTorchMode(targetId, on)
                JSONObject().put("ok", true).put("on", on)
            }
        } catch (_: Exception) {
            JSONObject().put("ok", false).put("error", "ไม่สามารถควบคุมไฟฉายได้ค่ะ")
        }
    }

    fun openUrl(url: String): JSONObject {
        val target = url.trim()
        if (!target.startsWith("https://") && !target.startsWith("http://")) {
            return JSONObject().put("ok", false).put("error", "ลิงก์ไม่ถูกต้อง")
        }
        return if (startActivitySafely(Intent(Intent.ACTION_VIEW, Uri.parse(target)))) {
            JSONObject().put("ok", true)
        } else {
            JSONObject().put("ok", false).put("error", "เปิดลิงก์ไม่สำเร็จ")
        }
    }
}
