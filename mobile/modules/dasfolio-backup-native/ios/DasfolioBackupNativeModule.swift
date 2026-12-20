import ExpoModulesCore
import Foundation
import Photos

public class DasfolioBackupNativeModule: Module {
  private static let stageDirName = "dasfolio_backup_stage"
  private let taskLock = NSLock()
  private var activeTasks: [String: URLSessionTask] = [:]
  private var cancelledIds: Set<String> = []

  private lazy var wifiOnlySession: URLSession = {
    let config = URLSessionConfiguration.ephemeral
    config.allowsCellularAccess = false
    config.allowsExpensiveNetworkAccess = false
    config.allowsConstrainedNetworkAccess = false
    config.timeoutIntervalForRequest = 60
    config.timeoutIntervalForResource = 180
    return URLSession(configuration: config)
  }()

  private lazy var anyNetworkSession: URLSession = {
    let config = URLSessionConfiguration.ephemeral
    config.allowsCellularAccess = true
    config.timeoutIntervalForRequest = 60
    config.timeoutIntervalForResource = 180
    return URLSession(configuration: config)
  }()

  private func stageDirectory() throws -> URL {
    let base = FileManager.default.temporaryDirectory.appendingPathComponent(
      Self.stageDirName,
      isDirectory: true
    )
    if !FileManager.default.fileExists(atPath: base.path) {
      try FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
    }
    return base
  }

  private func resolveFileURL(_ uriStr: String) -> URL? {
    if let u = URL(string: uriStr), u.isFileURL {
      return u
    }
    if uriStr.hasPrefix("file://") {
      let stripped = String(uriStr.dropFirst("file://".count))
      let decoded = stripped.removingPercentEncoding ?? stripped
      return URL(fileURLWithPath: decoded)
    }
    if uriStr.hasPrefix("/") {
      return URL(fileURLWithPath: uriStr)
    }
    return nil
  }

  public func definition() -> ModuleDefinition {
    Name("DasfolioBackupNative")

    OnDestroy {
      self.taskLock.lock()
      let tasks = Array(self.activeTasks.values)
      self.activeTasks.removeAll()
      self.taskLock.unlock()
      for t in tasks { t.cancel() }
      self.wifiOnlySession.invalidateAndCancel()
      self.anyNetworkSession.invalidateAndCancel()
    }

    AsyncFunction("cleanupStagingDir") { () -> Bool in
      let dir = FileManager.default.temporaryDirectory.appendingPathComponent(
        Self.stageDirName,
        isDirectory: true
      )
      if FileManager.default.fileExists(atPath: dir.path) {
        try? FileManager.default.removeItem(at: dir)
      }
      return true
    }

    AsyncFunction("deleteTempFile") { (uri: String) -> Bool in
      guard let url = self.resolveFileURL(uri) else { return false }
      let stageRoot = FileManager.default.temporaryDirectory
        .appendingPathComponent(Self.stageDirName, isDirectory: true)
        .standardizedFileURL.path
      let targetPath = url.standardizedFileURL.path
      guard targetPath.hasPrefix(stageRoot + "/") else { return false }
      try? FileManager.default.removeItem(at: url)
      return true
    }

    AsyncFunction("cancelChunkUpload") { (requestId: String) -> Bool in
      self.taskLock.lock()
      self.cancelledIds.insert(requestId)
      let task = self.activeTasks.removeValue(forKey: requestId)
      self.taskLock.unlock()
      task?.cancel()
      return task != nil
    }

    AsyncFunction("isWifiAvailable") { () -> Bool in
      // On iOS, URLSessionConfiguration.allowsCellularAccess=false enforces Wi-Fi at the kernel level
      // even when Tailscale VPN is active; return true here so URLSession performs the authoritative check.
      return true
    }

    // Export locally-available PHAssetResource files with isNetworkAccessAllowed = false (NEVER downloads iCloud!)
    AsyncFunction("inspectAssetLocalResources") { (assetId: String, promise: Promise) in
      let authStatus = PHPhotoLibrary.authorizationStatus(for: .readWrite)
      guard authStatus == .authorized || authStatus == .limited else {
        promise.resolve([
          "status": "permission_denied",
          "resources": []
        ])
        return
      }

      let fetch = PHAsset.fetchAssets(withLocalIdentifiers: [assetId], options: nil)
      guard let asset = fetch.firstObject else {
        promise.resolve([
          "status": "missing",
          "resources": []
        ])
        return
      }

      let allResources = PHAssetResource.assetResources(for: asset)
      var selected: [(String, PHAssetResource)] = []

      // Preserve untouched original photo/video bytes first; fall back to fullSize rendered if original absent
      let primaryCandidates: [PHAssetResourceType] =
        asset.mediaType == .video
        ? [.video, .fullSizeVideo]
        : [.photo, .fullSizePhoto]
      if let primary = primaryCandidates.compactMap({ t in allResources.first(where: { $0.type == t }) }).first {
        selected.append(("primary", primary))
      }

      // Include alternate RAW/JPG companion if present (e.g., ProRAW/RAW+JPEG pair in Photos)
      if let altPhoto = allResources.first(where: { $0.type == .alternatePhoto }) {
        selected.append(("primary", altPhoto))
      }

      // Pick Live Photo paired video if present (original first)
      if asset.mediaSubtypes.contains(.photoLive) {
        let liveCandidates: [PHAssetResourceType] = [.pairedVideo, .fullSizePairedVideo]
        if let liveRes = liveCandidates.compactMap({ t in allResources.first(where: { $0.type == t }) }).first {
          selected.append(("live_video", liveRes))
        }
      }

      if selected.isEmpty {
        promise.resolve([
          "status": "missing",
          "resources": []
        ])
        return
      }

      let stageDir: URL
      do {
        stageDir = try self.stageDirectory()
      } catch {
        promise.resolve([
          "status": "error",
          "error": error.localizedDescription,
          "resources": []
        ])
        return
      }

      let manager = PHAssetResourceManager.default()
      let group = DispatchGroup()
      let lock = NSLock()
      var exported: [[String: Any]] = []
      var sawICloudOnly = false
      var sawError: String? = nil

      for (resType, resource) in selected {
        group.enter()
        let options = PHAssetResourceRequestOptions()
        options.isNetworkAccessAllowed = false

        let rawName = resource.originalFilename.isEmpty ? "IMG_\(UUID().uuidString.prefix(8))" : resource.originalFilename
        let ext = (rawName as NSString).pathExtension
        let tempFileName = "\(UUID().uuidString)\(ext.isEmpty ? "" : ".\(ext)")"
        let destUrl = stageDir.appendingPathComponent(tempFileName)
        try? FileManager.default.removeItem(at: destUrl)

        manager.writeData(for: resource, toFile: destUrl, options: options) { err in
          defer { group.leave() }
          lock.lock()
          defer { lock.unlock() }

          if let nsErr = err as NSError? {
            try? FileManager.default.removeItem(at: destUrl)
            // Strictly classify ONLY network-access-required / CloudPhotoLibrary errors as icloud_only
            let isNetworkRequired =
              (nsErr.domain == PHPhotosErrorDomain && nsErr.code == PHPhotosError.networkAccessRequired.rawValue)
              || nsErr.domain == "CloudPhotoLibraryErrorDomain"
              || nsErr.code == 3164
            if isNetworkRequired {
              sawICloudOnly = true
            } else {
              sawError = nsErr.localizedDescription
            }
            return
          }

          let attrs = try? FileManager.default.attributesOfItem(atPath: destUrl.path)
          let fsize = (attrs?[.size] as? NSNumber)?.int64Value ?? 0
          if fsize <= 0 {
            try? FileManager.default.removeItem(at: destUrl)
            sawError = "Exported resource is empty"
            return
          }

          exported.append([
            "resourceType": resType,
            "uri": destUrl.absoluteString,
            "filename": rawName,
            "fileSize": fsize,
            "uniformTypeIdentifier": resource.uniformTypeIdentifier
          ])
        }
      }

      group.notify(queue: DispatchQueue.global(qos: .utility)) {
        if !exported.isEmpty {
          promise.resolve([
            "status": sawICloudOnly ? "partial_icloud" : "ready",
            "resources": exported
          ])
        } else if sawICloudOnly {
          promise.resolve([
            "status": "icloud_only",
            "resources": []
          ])
        } else {
          promise.resolve([
            "status": "error",
            "error": sawError ?? "Failed to inspect local photo resources",
            "resources": []
          ])
        }
      }
    }

    // Stream a single byte range [offset, offset + length) via reusable OS-enforced Wi-Fi-only URLSession with cancel support
    AsyncFunction("uploadChunkWifiOnly") {
      (
        requestId: String,
        urlStr: String,
        fileUri: String,
        offset: Int64,
        length: Int64,
        headers: [String: String],
        wifiOnly: Bool,
        promise: Promise
      ) in
      guard let url = URL(string: urlStr),
            let fileUrl = self.resolveFileURL(fileUri),
            offset >= 0,
            length > 0,
            length <= 16 * 1024 * 1024
      else {
        promise.reject("INVALID_ARGS", "Invalid chunk upload parameters")
        return
      }

      DispatchQueue.global(qos: .utility).async {
        do {
          let handle = try FileHandle(forReadingFrom: fileUrl)
          defer { try? handle.close() }
          try handle.seek(toOffset: UInt64(offset))
          guard let chunkData = try handle.read(upToCount: Int(length)), chunkData.count == Int(length) else {
            promise.reject("EOF", "Requested chunk offset returned short or empty bytes")
            return
          }

          let session = wifiOnly ? self.wifiOnlySession : self.anyNetworkSession
          var request = URLRequest(url: url)
          request.httpMethod = "PUT"
          for (k, v) in headers {
            request.setValue(v, forHTTPHeaderField: k)
          }
          request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")

          let task = session.uploadTask(with: request, from: chunkData) { data, response, err in
            self.taskLock.lock()
            self.activeTasks.removeValue(forKey: requestId)
            self.taskLock.unlock()

            if let nsErr = err as NSError? {
              if nsErr.code == NSURLErrorCancelled {
                promise.reject("ABORTED", "업로드가 취소되었습니다.")
              } else if wifiOnly && (
                nsErr.code == NSURLErrorNotConnectedToInternet
                || nsErr.code == NSURLErrorNetworkConnectionLost
                || nsErr.code == NSURLErrorDataNotAllowed
              ) {
                promise.reject("WIFI_REQUIRED", "Wi-Fi 연결이 필요합니다.")
              } else {
                promise.reject("UPLOAD_ERROR", nsErr.localizedDescription)
              }
              return
            }
            guard let httpResp = response as? HTTPURLResponse else {
              promise.reject("INVALID_RESPONSE", "No HTTP response")
              return
            }
            let bodyText = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
            promise.resolve([
              "status": httpResp.statusCode,
              "body": bodyText
            ])
          }

          self.taskLock.lock()
          if self.cancelledIds.remove(requestId) != nil {
            self.taskLock.unlock()
            promise.reject("ABORTED", "업로드가 취소되었습니다.")
            return
          }
          self.activeTasks[requestId] = task
          self.taskLock.unlock()
          task.resume()
        } catch {
          promise.reject("IO_ERROR", error.localizedDescription)
        }
      }
    }
  }
}
