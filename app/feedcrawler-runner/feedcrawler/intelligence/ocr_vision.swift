import Foundation
import Vision

struct FrameOCRResult: Codable {
    let path: String
    let lines: [String]
    let text: String
    let error: String?
}

struct OCRBatchOutput: Codable {
    let results: [FrameOCRResult]
}

func recognizeImage(at path: String) -> FrameOCRResult {
    let url = URL(fileURLWithPath: path)
    guard FileManager.default.fileExists(atPath: path) else {
        return FrameOCRResult(path: path, lines: [], text: "", error: "file_not_found")
    }

    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = true
    request.recognitionLanguages = ["vi-VN", "en-US", "zh-Hans", "zh-Hant", "ja-JP"]
    if #available(macOS 13.0, *) {
        request.automaticallyDetectsLanguage = true
    }

    let handler = VNImageRequestHandler(url: url, options: [:])
    do {
        try handler.perform([request])
    } catch {
        return FrameOCRResult(
            path: path,
            lines: [],
            text: "",
            error: String(describing: error)
        )
    }

    let observations = request.results ?? []
    var extracted: [(y: CGFloat, text: String)] = []
    for obs in observations {
        guard let candidate = obs.topCandidates(1).first else { continue }
        if candidate.confidence < 0.35 { continue }
        let trimmed = candidate.string.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            extracted.append((y: obs.boundingBox.midY, text: trimmed))
        }
    }

    // Sort top-to-bottom (Vision coordinates have y=0 at bottom)
    let ordered = extracted.sorted { $0.y > $1.y }.map { $0.text }
    return FrameOCRResult(
        path: path,
        lines: ordered,
        text: ordered.joined(separator: "\n"),
        error: nil
    )
}

let args = Array(CommandLine.arguments.dropFirst())
let results = args.map { recognizeImage(at: $0) }
let output = OCRBatchOutput(results: results)

let encoder = JSONEncoder()
if let data = try? encoder.encode(output),
   let jsonString = String(data: data, encoding: .utf8) {
    print(jsonString)
} else {
    print("{\"results\":[]}")
}
