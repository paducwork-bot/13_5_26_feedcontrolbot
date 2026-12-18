import CryptoKit
import ExpoModulesCore
import UIKit
import WebKit

public final class RubMediaCacheModule: Module {
  public func definition() -> ModuleDefinition {
    Name("RubMediaCache")
    AsyncFunction("prepare") { (json: String, promise: Promise) in
      RubTransfers.shared.prepare(json) { promise.resolve($0) }
    }.runOnQueue(.main)
    AsyncFunction("clear") {
      RubTransfers.shared.clear()
    }.runOnQueue(.main)
    AsyncFunction("take") { (promise: Promise) in
      RubTransfers.shared.take { promise.resolve($0) }
    }.runOnQueue(.main)
  }
}

public final class RubMediaDelegate: ExpoAppDelegateSubscriber {
  public func applicationDidEnterBackground(_ application: UIApplication) {
    RubTransfers.shared.enqueue()
  }

  public func application(
    _ application: UIApplication,
    handleEventsForBackgroundURLSession identifier: String,
    completionHandler: @escaping () -> Void
  ) {
    guard identifier == RubTransfers.sessionID else { completionHandler(); return }
    RubTransfers.shared.reconnect(completionHandler)
  }
}

private struct Ticket: Codable {
  let scope: String
  let job: MediaTransfer
}

private func digest(_ value: String) -> String {
  SHA256.hash(data: Data(value.utf8)).map { String(format: "%02x", $0) }.joined()
}

// Delegate callbacks, foreground plans and lifecycle events are serialized on main.
// The only large read (a single staged object) is done on a utility queue.
private final class RubTransfers: NSObject, URLSessionDownloadDelegate, @unchecked Sendable {
  static let shared = RubTransfers()
  static let sessionID = "com.onlydict.rub.media.v1"
  private let scopeKey = "rub.media.scope.v1"
  private let files = FileManager.default
  private lazy var folder = files.urls(for: .cachesDirectory, in: .userDomainMask)[0]
    .appendingPathComponent("RubTransfers-v1", isDirectory: true)
  private var revision = 0
  private var credentials: [HTTPCookie] = []
  private var plan: [MediaTransfer] = []
  private var finish: (() -> Void)?
  private var scope: String? { UserDefaults.standard.string(forKey: scopeKey) }

  private lazy var session: URLSession = {
    let config = URLSessionConfiguration.background(withIdentifier: Self.sessionID)
    config.sessionSendsLaunchEvents = true
    config.isDiscretionary = false
    config.allowsConstrainedNetworkAccess = false
    config.httpMaximumConnectionsPerHost = 2
    config.timeoutIntervalForResource = 300
    config.httpCookieStorage = nil
    config.httpShouldSetCookies = false
    config.urlCache = nil
    return URLSession(configuration: config, delegate: self, delegateQueue: .main)
  }()

  func reconnect(_ completion: @escaping () -> Void) {
    finish = completion
    _ = session
  }

  func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
    let completion = finish
    finish = nil
    completion?()
  }

  func clear() {
    revision += 1
    credentials = []
    plan = []
    UserDefaults.standard.removeObject(forKey: scopeKey)
    session.getAllTasks { tasks in tasks.forEach { $0.cancel() } }
    if files.fileExists(atPath: folder.path) { try? files.removeItem(at: folder) }
  }

  func prepare(_ raw: String, completion: @escaping (Bool) -> Void) {
    revision += 1
    let current = revision
    plan = []
    credentials = []
    let jobs = MediaTransfer.parse(raw)
    // HttpOnly stays native. Never accept origins, headers or credentials from JS.
    WKWebsiteDataStore.default().httpCookieStore.getAllCookies { [weak self] cookies in
      guard let self, revision == current else { completion(false); return }
      let auth = cookies.filter {
        ($0.name == "rub_od_bearer" || $0.name == "rub_session") && $0.domain == "rub.onlydict.com" &&
        $0.path == "/" && $0.isSecure && $0.isHTTPOnly &&
        ($0.expiresDate ?? .distantFuture) > Date()
      }.sorted { $0.name < $1.name }
      guard !auth.isEmpty else {
        if scope != nil { clear() }
        completion(false)
        return
      }
      let identity = digest(auth.map { $0.name + "=" + $0.value }.joined(separator: ";"))
      if scope != identity {
        if scope != nil { clear() }
        UserDefaults.standard.set(identity, forKey: scopeKey)
      }
      credentials = auth
      plan = jobs
      _ = session
      if UIApplication.shared.applicationState == .background { enqueue() }
      completion(true)
    }
  }

  private func contents() -> [URL] {
    (try? files.contentsOfDirectory(at: folder, includingPropertiesForKeys: [.fileSizeKey])) ?? []
  }

  func enqueue() {
    guard !plan.isEmpty, let scope, !credentials.isEmpty,
          credentials.allSatisfy({ ($0.expiresDate ?? .distantFuture) > Date() }) else { return }
    let current = revision
    let app = UIApplication.shared
    var token = UIBackgroundTaskIdentifier.invalid
    let endHandoff = {
      if token != .invalid {
        app.endBackgroundTask(token)
        token = .invalid
      }
    }
    token = app.beginBackgroundTask(withName: "RubMediaHandoff", expirationHandler: endHandoff)
    session.getAllTasks { [weak self] tasks in
      DispatchQueue.main.async {
        defer { endHandoff() }
        guard let self, current == self.revision, scope == self.scope else { return }
        let queued = Set(tasks.compactMap { $0.taskDescription })
        var remaining = MediaTransfer.maxQueue - tasks.count
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        for job in self.plan where remaining > 0 {
          guard let data = try? encoder.encode(Ticket(scope: scope, job: job)),
                let url = URL(string: MediaTransfer.origin + job.path) else { continue }
          let id = data.base64EncodedString()
          if queued.contains(id) || self.files.fileExists(atPath: self.folder.appendingPathComponent(digest(id)).path) {
            continue
          }
          var request = URLRequest(url: url)
          request.allHTTPHeaderFields = HTTPCookie.requestHeaderFields(with: self.credentials)
          request.setValue("1", forHTTPHeaderField: "X-Rub-Background")
          if !job.isSegment { request.setValue("bytes=\(job.start)-\(job.end)", forHTTPHeaderField: "Range") }
          let task = self.session.downloadTask(with: request)
          task.taskDescription = id
          task.resume()
          remaining -= 1
        }
      }
    }
  }

  func urlSession(_ session: URLSession, downloadTask task: URLSessionDownloadTask,
                  didWriteData bytesWritten: Int64, totalBytesWritten: Int64,
                  totalBytesExpectedToWrite: Int64) {
    if max(totalBytesWritten, totalBytesExpectedToWrite) > MediaTransfer.maxObject { task.cancel() }
  }

  func urlSession(_ session: URLSession, downloadTask task: URLSessionDownloadTask,
                  didFinishDownloadingTo location: URL) {
    guard let id = task.taskDescription, let data = Data(base64Encoded: id),
          let ticket = try? JSONDecoder().decode(Ticket.self, from: data), ticket.scope == scope,
          let response = task.response as? HTTPURLResponse else { return }
    if response.statusCode == 401 { clear(); return }
    guard let count = try? location.resourceValues(forKeys: [.fileSizeKey]).fileSize,
          ticket.job.accepts(response, count: count) else { return }
    let used = contents().reduce(0) { $0 + ((try? $1.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0) }
    guard used + count + data.count <= MediaTransfer.maxStagedBytes else { return }
    let target = folder.appendingPathComponent(digest(id))
    do {
      try files.createDirectory(at: folder, withIntermediateDirectories: true,
                                attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
      try files.moveItem(at: location, to: target)
      try data.write(to: target.appendingPathExtension("meta"), options: .atomic)
    } catch {
      try? files.removeItem(at: target)
    }
  }

  func take(_ complete: @escaping ([String: Any]?) -> Void) {
    guard let scope, !credentials.isEmpty,
          credentials.allSatisfy({ ($0.expiresDate ?? .distantFuture) > Date() }),
          let meta = contents().first(where: { $0.pathExtension == "meta" }) else {
      complete(nil)
      return
    }
    let file = meta.deletingPathExtension()
    DispatchQueue.global(qos: .utility).async {
      let ticket = (try? Data(contentsOf: meta)).flatMap { try? JSONDecoder().decode(Ticket.self, from: $0) }
      let payload = (try? Data(contentsOf: file))?.base64EncodedString()
      DispatchQueue.main.async {
        try? self.files.removeItem(at: meta)
        try? self.files.removeItem(at: file)
        guard let ticket, ticket.scope == scope, self.scope == scope, let payload else {
          complete(nil)
          return
        }
        let job = ticket.job
        complete(["path": job.path, "start": job.start, "end": job.end, "total": job.total, "body": payload])
      }
    }
  }
}
