import Foundation

@main
struct MediaTransferTests {
  static func main() throws {
    let base = "/api/v1/media/tiktok/id_1/"
    let segment = MediaTransfer(path: base + "hls/abcdef123456/v540p_seg_0000.ts",
                                start: 0, end: 0, total: 0)
    let range = MediaTransfer(path: base + "video?v=abcdef123456", start: 4, end: 7, total: 10)
    func json(_ jobs: [MediaTransfer]) throws -> String {
      String(decoding: try JSONEncoder().encode(jobs), as: UTF8.self)
    }
    let valid = try json([segment, range, range])
    precondition(MediaTransfer.parse(valid) == [segment, range])
    let large = try json(Array(repeating: segment, count: 19))
    precondition(MediaTransfer.parse(large).isEmpty)
    for path in ["/api/auth/status", "https://other.example" + segment.path, segment.path + "?x",
                 base + "../video?v=abcdef123456", base + "video", base + "video?v=abcdef123456\n"] {
      precondition(!MediaTransfer(path: path, start: 0, end: 4, total: 10).isValid)
    }
    precondition(!MediaTransfer(path: range.path, start: -1, end: 7, total: 10).isValid)
    precondition(!MediaTransfer(path: range.path, start: 0, end: 1048576, total: 1100000).isValid)
    func response(_ path: String, _ status: Int, _ type: String) -> HTTPURLResponse {
      HTTPURLResponse(url: URL(string: MediaTransfer.origin + path)!, statusCode: status,
        httpVersion: nil, headerFields: ["Content-Type": type, "Content-Range": "bytes 4-7/10",
          "ETag": "\"abcdef123456abcdef123456\""])!
    }
    precondition(range.accepts(response(range.path, 206, "video/mp4"), count: 4))
    precondition(!range.accepts(response(range.path, 200, "video/mp4"), count: 4))
    precondition(!range.accepts(response(range.path, 206, "video/mp4"), count: 3))
    precondition(!range.accepts(response(segment.path, 206, "video/mp4"), count: 4))
    precondition(segment.accepts(response(segment.path, 200, "video/mp2t"), count: 4096))
    precondition(!segment.accepts(response(segment.path, 200, "text/html"), count: 4096))
    precondition(!segment.accepts(response(segment.path, 401, "video/mp2t"), count: 4096))
    print("MediaTransfer checks passed")
  }
}
