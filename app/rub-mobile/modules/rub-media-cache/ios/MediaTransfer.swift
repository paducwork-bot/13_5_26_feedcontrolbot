import Foundation

/// Only versioned Rub segments and explicit, bounded original-file ranges.
struct MediaTransfer: Codable, Hashable {
  static let origin = "https://rub.onlydict.com"
  static let maxObject = 4 * 1024 * 1024
  static let maxQueue = 18
  static let maxStagedBytes = 32 * 1024 * 1024

  let path: String
  let start: Int
  let end: Int
  let total: Int

  var isSegment: Bool { path.hasSuffix(".ts") }

  var isValid: Bool {
    let prefix = #"\A/api/v1/media/(?:tiktok|douyin|youtube|bilibili)/[A-Za-z0-9_-]{1,128}/"#
    let suffix = isSegment
      ? #"hls/[a-f0-9]{12}/v(?:540|1080|1440)p_seg_[0-9]{4}\.ts\z"#
      : #"video\?v=[a-f0-9]{12}\z"#
    guard path.utf8.count <= 240,
          path.range(of: prefix + suffix, options: .regularExpression) != nil else { return false }
    if isSegment { return start == 0 && end == 0 && total == 0 }
    return start >= 0 && start <= end && end < total && end - start < 1024 * 1024
  }

  static func parse(_ raw: String) -> [MediaTransfer] {
    guard raw.utf8.count <= 8192,
          let jobs = try? JSONDecoder().decode([MediaTransfer].self, from: Data(raw.utf8)),
          jobs.count <= maxQueue, jobs.allSatisfy({ $0.isValid }) else { return [] }
    var seen = Set<MediaTransfer>()
    return jobs.filter { seen.insert($0).inserted }
  }

  func accepts(_ response: HTTPURLResponse, count: Int) -> Bool {
    guard isValid, response.url?.absoluteString == Self.origin + path,
          count > 0, count <= Self.maxObject else { return false }
    if isSegment {
      return response.statusCode == 200 && response.mimeType == "video/mp2t" &&
        (response.expectedContentLength < 0 || response.expectedContentLength == count)
    }
    let version = path.suffix(12)
    return response.statusCode == 206 && response.mimeType == "video/mp4" &&
      count == end - start + 1 &&
      response.value(forHTTPHeaderField: "Content-Range") == "bytes \(start)-\(end)/\(total)" &&
      response.value(forHTTPHeaderField: "ETag")?.hasPrefix("\"\(version)") == true
  }
}
