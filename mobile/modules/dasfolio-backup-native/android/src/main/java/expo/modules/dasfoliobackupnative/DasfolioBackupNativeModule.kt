package expo.modules.dasfoliobackupnative

import android.Manifest
import android.content.ContentUris
import android.content.Context
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.provider.MediaStore
import androidx.core.content.ContextCompat
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.RandomAccessFile
import java.net.HttpURLConnection
import java.net.URL
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

class DasfolioBackupNativeModule : Module() {
  private val ioPool = Executors.newFixedThreadPool(2)
  private val stageDirName = "dasfolio_backup_stage"
  private val activeConnections = ConcurrentHashMap<String, HttpURLConnection>()
  private val cancelledIds = ConcurrentHashMap.newKeySet<String>()

  private fun stageDir(ctx: Context): File {
    val dir = File(ctx.cacheDir, stageDirName)
    if (!dir.exists()) dir.mkdirs()
    return dir
  }

  /**
   * Tailscale/VPN-safe Wi-Fi check:
   * Returns true if active network is Wi-Fi, OR if active network is VPN backed by Wi-Fi (and NOT Cellular).
   */
  private fun checkWifiSafe(ctx: Context): Boolean {
    val cm = ctx.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
    val active = cm.activeNetwork ?: return false
    val activeCaps = cm.getNetworkCapabilities(active) ?: return false
    if (activeCaps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) {
      return true
    }
    if (activeCaps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) {
      var hasWifiUnderlying = false
      var hasCellularUnderlying = false
      @Suppress("DEPRECATION")
      for (net in cm.allNetworks) {
        val c = cm.getNetworkCapabilities(net) ?: continue
        if (c.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) &&
          c.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
        ) {
          hasWifiUnderlying = true
        }
        if (c.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) &&
          c.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
        ) {
          hasCellularUnderlying = true
        }
      }
      return hasWifiUnderlying && !hasCellularUnderlying
    }
    return false
  }

  override fun definition() = ModuleDefinition {
    Name("DasfolioBackupNative")

    OnDestroy {
      for ((_, conn) in activeConnections) {
        try { conn.disconnect() } catch (_: Exception) {}
      }
      activeConnections.clear()
      ioPool.shutdownNow()
    }

    AsyncFunction("cleanupStagingDir") {
      val ctx = appContext.reactContext ?: return@AsyncFunction false
      val dir = File(ctx.cacheDir, stageDirName)
      if (dir.exists()) dir.deleteRecursively()
      true
    }

    AsyncFunction("deleteTempFile") { uriStr: String ->
      val ctx = appContext.reactContext ?: return@AsyncFunction false
      val parsed = Uri.parse(uriStr)
      if (parsed.scheme != "file") return@AsyncFunction false
      val target = File(parsed.path ?: return@AsyncFunction false).canonicalFile
      val root = File(ctx.cacheDir, stageDirName).canonicalFile
      if (!target.path.startsWith(root.path + File.separator)) return@AsyncFunction false
      target.delete()
    }

    AsyncFunction("cancelChunkUpload") { requestId: String ->
      cancelledIds.add(requestId)
      val conn = activeConnections.remove(requestId)
      if (conn != null) {
        try { conn.disconnect() } catch (_: Exception) {}
        true
      } else {
        false
      }
    }

    AsyncFunction("isWifiAvailable") {
      val ctx = appContext.reactContext ?: return@AsyncFunction false
      checkWifiSafe(ctx)
    }

    AsyncFunction("hasAccessMediaLocation") { ->
      val ctx = appContext.reactContext ?: return@AsyncFunction true
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return@AsyncFunction true
      return@AsyncFunction ContextCompat.checkSelfPermission(
        ctx,
        Manifest.permission.ACCESS_MEDIA_LOCATION
      ) == PackageManager.PERMISSION_GRANTED
    }

    // Export original unredacted bytes via MediaStore.setRequireOriginal (API 29+) with strict permission check
    AsyncFunction("inspectAssetLocalResources") { assetId: String, promise: Promise ->
      val ctx = appContext.reactContext
      if (ctx == null) {
        promise.resolve(mapOf("status" to "error", "resources" to emptyList<Any>()))
        return@AsyncFunction
      }

      ioPool.execute {
        var outFile: File? = null
        try {
          val resolver = ctx.contentResolver
          var mediaUri: Uri? = null
          var isVideo = false
          var displayName = "IMG_${UUID.randomUUID().toString().take(8)}.jpg"

          if (assetId.startsWith("content://")) {
            val candidate = Uri.parse(assetId)
            resolver.query(
              candidate,
              arrayOf(MediaStore.MediaColumns.DISPLAY_NAME),
              null,
              null,
              null
            )?.use { cursor ->
              if (cursor.moveToFirst()) {
                val nameIdx = cursor.getColumnIndex(MediaStore.MediaColumns.DISPLAY_NAME)
                if (nameIdx >= 0) {
                  val foundName = cursor.getString(nameIdx)
                  if (!foundName.isNullOrBlank()) displayName = foundName
                }
                mediaUri = candidate
              }
            }
          } else {
            val numericId = assetId.toLongOrNull()
            if (numericId != null) {
              val collections = listOf(
                MediaStore.Images.Media.EXTERNAL_CONTENT_URI to false,
                MediaStore.Video.Media.EXTERNAL_CONTENT_URI to true
              )
              for ((col, colIsVideo) in collections) {
                val candidate = ContentUris.withAppendedId(col, numericId)
                resolver.query(
                  candidate,
                  arrayOf(MediaStore.MediaColumns.DISPLAY_NAME),
                  null,
                  null,
                  null
                )?.use { cursor ->
                  if (cursor.moveToFirst()) {
                    isVideo = colIsVideo
                    val nameIdx = cursor.getColumnIndex(MediaStore.MediaColumns.DISPLAY_NAME)
                    val foundName = if (nameIdx >= 0) cursor.getString(nameIdx) else null
                    displayName = if (!foundName.isNullOrBlank()) {
                      foundName
                    } else if (colIsVideo) {
                      "VID_${numericId}.mp4"
                    } else {
                      "IMG_${numericId}.jpg"
                    }
                    mediaUri = candidate
                  }
                }
                if (mediaUri != null) break
              }
            }
          }

          val baseUri = mediaUri
          if (baseUri == null) {
            promise.resolve(mapOf("status" to "missing", "resources" to emptyList<Any>()))
            return@execute
          }

          var readUri = baseUri
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val hasLoc = ContextCompat.checkSelfPermission(
              ctx,
              Manifest.permission.ACCESS_MEDIA_LOCATION
            ) == PackageManager.PERMISSION_GRANTED
            if (!hasLoc) {
              // Do NOT silently back up GPS-redacted bytes (causes SHA mismatch & broken dedup!)
              promise.resolve(
                mapOf(
                  "status" to "permission_denied",
                  "error" to "원본 메타데이터 접근 권한(ACCESS_MEDIA_LOCATION)이 필요합니다.",
                  "resources" to emptyList<Any>()
                )
              )
              return@execute
            }
            try {
              readUri = MediaStore.setRequireOriginal(baseUri)
            } catch (_: UnsupportedOperationException) {
              readUri = baseUri
            } catch (sec: SecurityException) {
              promise.resolve(
                mapOf(
                  "status" to "permission_denied",
                  "error" to (sec.message ?: "원본 접근 권한 오류"),
                  "resources" to emptyList<Any>()
                )
              )
              return@execute
            }
          }

          val ext = displayName.substringAfterLast('.', "")
          val tmp = File(
            stageDir(ctx),
            "${UUID.randomUUID()}${if (ext.isNotEmpty()) ".$ext" else ""}"
          )
          outFile = tmp

          resolver.openInputStream(readUri)?.use { input ->
            FileOutputStream(tmp).use { output ->
              input.copyTo(output, bufferSize = 64 * 1024)
            }
          } ?: run {
            tmp.delete()
            promise.resolve(mapOf("status" to "missing", "resources" to emptyList<Any>()))
            return@execute
          }

          val fsize = tmp.length()
          if (fsize <= 0L) {
            tmp.delete()
            promise.resolve(mapOf("status" to "missing", "resources" to emptyList<Any>()))
            return@execute
          }

          promise.resolve(
            mapOf(
              "status" to "ready",
              "resources" to listOf(
                mapOf(
                  "resourceType" to "primary",
                  "uri" to Uri.fromFile(tmp).toString(),
                  "filename" to displayName,
                  "fileSize" to fsize,
                  "uniformTypeIdentifier" to ""
                )
              )
            )
          )
        } catch (exc: Exception) {
          outFile?.delete()
          promise.resolve(
            mapOf(
              "status" to "error",
              "error" to (exc.message ?: "Android media inspection failed"),
              "resources" to emptyList<Any>()
            )
          )
        }
      }
    }

    // Stream chunk over Wi-Fi (Tailscale/VPN-safe) with strict byte-length verification & cancel support
    AsyncFunction("uploadChunkWifiOnly") {
      requestId: String,
      urlStr: String,
      fileUri: String,
      offset: Long,
      length: Long,
      headers: Map<String, String>,
      wifiOnly: Boolean,
      promise: Promise ->
      val ctx = appContext.reactContext
      if (ctx == null) {
        promise.reject("NO_CONTEXT", "React context unavailable", null)
        return@AsyncFunction
      }

      ioPool.execute {
        var conn: HttpURLConnection? = null
        try {
          if (cancelledIds.remove(requestId)) {
            promise.reject("ABORTED", "업로드가 취소되었습니다.", null)
            return@execute
          }
          val parsed = Uri.parse(fileUri)
          val file = File(parsed.path ?: throw IllegalArgumentException("Invalid file URI"))
          if (!file.isFile || offset < 0 || length <= 0 || length > 16L * 1024L * 1024L || offset + length > file.length()) {
            promise.reject("INVALID_ARGS", "Invalid chunk offset or length", null)
            return@execute
          }

          if (wifiOnly && !checkWifiSafe(ctx)) {
            promise.reject("WIFI_REQUIRED", "Wi-Fi 연결이 필요합니다.", null)
            return@execute
          }

          val targetUrl = URL(urlStr)
          val httpConn = targetUrl.openConnection() as HttpURLConnection
          conn = httpConn
          activeConnections[requestId] = httpConn

          httpConn.requestMethod = "PUT"
          httpConn.instanceFollowRedirects = false
          httpConn.doOutput = true
          httpConn.connectTimeout = 30_000
          httpConn.readTimeout = 90_000
          httpConn.setFixedLengthStreamingMode(length)
          for ((k, v) in headers) {
            httpConn.setRequestProperty(k, v)
          }
          httpConn.setRequestProperty("Content-Type", "application/octet-stream")

          RandomAccessFile(file, "r").use { raf ->
            raf.seek(offset)
            httpConn.outputStream.use { out ->
              val buf = ByteArray(64 * 1024)
              var remaining = length
              var chunksSinceWifiCheck = 0
              while (remaining > 0) {
                if (cancelledIds.contains(requestId)) {
                  throw IOException("ABORTED")
                }
                if (wifiOnly && chunksSinceWifiCheck >= 4) {
                  chunksSinceWifiCheck = 0
                  if (!checkWifiSafe(ctx)) {
                    throw IOException("WIFI_REQUIRED")
                  }
                }
                val toRead = minOf(buf.size.toLong(), remaining).toInt()
                val n = raf.read(buf, 0, toRead)
                if (n <= 0) {
                  throw IOException("Unexpected EOF while streaming chunk ($remaining bytes remaining)")
                }
                out.write(buf, 0, n)
                remaining -= n
                chunksSinceWifiCheck += 1
              }
              out.flush()
            }
          }

          if (cancelledIds.remove(requestId)) {
            promise.reject("ABORTED", "업로드가 취소되었습니다.", null)
            return@execute
          }
          val code = httpConn.responseCode
          val stream = if (code in 200..299) httpConn.inputStream else httpConn.errorStream
          val body = stream?.bufferedReader()?.use { it.readText() } ?: ""
          promise.resolve(mapOf("status" to code, "body" to body))
        } catch (exc: Exception) {
          if (cancelledIds.remove(requestId) || exc.message == "ABORTED") {
            promise.reject("ABORTED", "업로드가 취소되었습니다.", null)
          } else if (exc.message == "WIFI_REQUIRED") {
            promise.reject("WIFI_REQUIRED", "Wi-Fi 연결이 필요합니다.", null)
          } else {
            promise.reject("UPLOAD_ERROR", exc.message ?: "Chunk upload failed", exc)
          }
        } finally {
          activeConnections.remove(requestId)
          cancelledIds.remove(requestId)
          try { conn?.disconnect() } catch (_: Exception) {}
        }
      }
    }
  }
}
