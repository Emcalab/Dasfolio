import CoreGraphics
import CoreML
import Foundation
import ImageIO
import Vision

// Persistent NDJSON stdin/stdout worker for Apple Vision Cat/Dog detection & macOS 14+ Head Pose.
// Runs on Apple Neural Engine / GPU with zero third-party dependencies.

struct DetectRequest: Decodable {
    let id: Int
    let path: String
    let species: [String]?
    let min_confidence: Double?
}

struct DetectionOut: Encodable {
    let species: String
    let confidence: Double
    let body_bbox: [Double]        // normalized top-left [x, y, w, h]
    let head_bbox: [Double]?       // normalized top-left [x, y, w, h] or nil
    let has_face_landmarks: Bool
    let landmark_count: Int
}

struct DetectResponse: Encodable {
    let id: Int
    let ok: Bool
    let oriented_width: Int?
    let oriented_height: Int?
    let detections: [DetectionOut]
    let error: String?
}

private struct RawAnimal {
    let species: String
    let confidence: Double
    let bodyBoxTopLeft: CGRect     // normalized top-left origin [0..1]
}

private struct RawHeadCandidate {
    let pointsTopLeft: [CGPoint]   // normalized top-left origin [0..1]
    let centroid: CGPoint
}

private func cgOrientation(from source: CGImageSource) -> CGImagePropertyOrientation {
    guard let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
          let raw = props[kCGImagePropertyOrientation] as? UInt32,
          let orient = CGImagePropertyOrientation(rawValue: raw) else {
        return .up
    }
    return orient
}

private func orientedDimensions(width: Int, height: Int, orientation: CGImagePropertyOrientation) -> (Int, Int) {
    switch orientation {
    case .left, .right, .leftMirrored, .rightMirrored:
        return (height, width)
    default:
        return (width, height)
    }
}

private func visionBoxToTopLeft(_ box: CGRect) -> CGRect {
    let x = max(0.0, min(1.0, Double(box.origin.x)))
    let w = max(0.0, min(1.0 - x, Double(box.size.width)))
    let yBottom = max(0.0, min(1.0, Double(box.origin.y)))
    let h = max(0.0, min(1.0, Double(box.size.height)))
    let yTop = max(0.0, min(1.0, 1.0 - yBottom - h))
    let clampedH = max(0.0, min(1.0 - yTop, h))
    return CGRect(x: x, y: yTop, width: w, height: clampedH)
}

private func clampRect(_ rect: CGRect, inside bounds: CGRect) -> CGRect {
    let minX = max(bounds.minX, rect.minX)
    let minY = max(bounds.minY, rect.minY)
    let maxX = min(bounds.maxX, rect.maxX)
    let maxY = min(bounds.maxY, rect.maxY)
    if maxX <= minX || maxY <= minY {
        return .zero
    }
    return CGRect(x: minX, y: minY, width: maxX - minX, height: maxY - minY)
}

private func computeHeadBox(
    points: [CGPoint],
    bodyBox: CGRect,
    orientedW: Int,
    orientedH: Int
) -> CGRect? {
    guard points.count >= 2, orientedW > 0, orientedH > 0 else { return nil }
    let wF = Double(orientedW)
    let hF = Double(orientedH)

    var minPxX = Double.greatestFiniteMagnitude
    var maxPxX = -Double.greatestFiniteMagnitude
    var minPxY = Double.greatestFiniteMagnitude
    var maxPxY = -Double.greatestFiniteMagnitude
    for p in points {
        let px = Double(p.x) * wF
        let py = Double(p.y) * hF
        minPxX = min(minPxX, px)
        maxPxX = max(maxPxX, px)
        minPxY = min(minPxY, py)
        maxPxY = max(maxPxY, py)
    }

    let spanX = max(1.0, maxPxX - minPxX)
    let spanY = max(1.0, maxPxY - minPxY)
    let baseSide = max(spanX, spanY)
    // Reject degenerate tiny landmark clusters
    let pad = max(baseSide * 0.55, 8.0)
    let cx = 0.5 * (minPxX + maxPxX)
    let cy = 0.5 * (minPxY + maxPxY)
    let side = baseSide + 2.0 * pad

    let normRect = CGRect(
        x: (cx - side * 0.5) / wF,
        y: (cy - side * 0.5) / hF,
        width: side / wF,
        height: side / hF
    )
    // Allow slight expansion around body box (ears/whiskers) clamped to image [0..1]
    let expandedBody = CGRect(
        x: max(0.0, Double(bodyBox.minX) - Double(bodyBox.width) * 0.05),
        y: max(0.0, Double(bodyBox.minY) - Double(bodyBox.height) * 0.05),
        width: min(1.0, Double(bodyBox.width) * 1.10),
        height: min(1.0, Double(bodyBox.height) * 1.10)
    )
    let imageBounds = CGRect(x: 0.0, y: 0.0, width: 1.0, height: 1.0)
    let allowedBounds = clampRect(expandedBody, inside: imageBounds)
    let finalRect = clampRect(normRect, inside: allowedBounds)

    let finalPxW = Double(finalRect.width) * wF
    let finalPxH = Double(finalRect.height) * hF
    if min(finalPxW, finalPxH) < 20.0 {
        return nil
    }
    return finalRect
}

private func configureCPUOnly(_ request: VNRequest) {
    if #available(macOS 14.0, *) {
        if let cpuDevice = MLComputeDevice.allComputeDevices.first(where: {
            if case .cpu = $0 { return true }
            return false
        }) {
            request.setComputeDevice(cpuDevice, for: .main)
        }
    } else {
        request.usesCPUOnly = true
    }
}

@available(macOS 14.0, *)
private func extractAnimalHeadCandidates(handler: VNImageRequestHandler, cpuOnly: Bool = false) -> [RawHeadCandidate] {
    let poseRequest = VNDetectAnimalBodyPoseRequest()
    if cpuOnly {
        configureCPUOnly(poseRequest)
    }
    do {
        try handler.perform([poseRequest])
    } catch {
        if !cpuOnly {
            return extractAnimalHeadCandidates(handler: handler, cpuOnly: true)
        }
        return []
    }
    guard let observations = poseRequest.results, !observations.isEmpty else {
        return []
    }
    let headJoints: [VNAnimalBodyPoseObservation.JointName] = [
        .leftEye, .rightEye, .nose,
        .leftEarTop, .leftEarMiddle, .leftEarBottom,
        .rightEarTop, .rightEarMiddle, .rightEarBottom,
        .neck,
    ]
    var candidates: [RawHeadCandidate] = []
    for obs in observations {
        var pts: [CGPoint] = []
        for joint in headJoints {
            if let rp = try? obs.recognizedPoint(joint), rp.confidence >= 0.25 {
                let x = max(0.0, min(1.0, Double(rp.location.x)))
                let y = max(0.0, min(1.0, 1.0 - Double(rp.location.y)))
                pts.append(CGPoint(x: x, y: y))
            }
        }
        if pts.count >= 2 {
            let cx = pts.reduce(0.0) { $0 + Double($1.x) } / Double(pts.count)
            let cy = pts.reduce(0.0) { $0 + Double($1.y) } / Double(pts.count)
            candidates.append(RawHeadCandidate(pointsTopLeft: pts, centroid: CGPoint(x: cx, y: cy)))
        }
    }
    return candidates
}

private func associateHeadsToAnimals(
    animals: [RawAnimal],
    heads: [RawHeadCandidate]
) -> [Int: RawHeadCandidate] {
    guard !animals.isEmpty, !heads.isEmpty else { return [:] }

    // Score each (head, animal) pair by fraction of head landmarks inside the animal's body box.
    // Reject ambiguous heads that fall strongly inside multiple overlapping animals.
    struct PairScore {
        let headIdx: Int
        let animalIdx: Int
        let containment: Double
        let distPenalty: Double
    }

    var validPairs: [PairScore] = []
    for (hi, h) in heads.enumerated() {
        var perAnimal: [(Int, Double, Double)] = []
        for (ai, a) in animals.enumerated() {
            let insideCount = h.pointsTopLeft.filter { a.bodyBoxTopLeft.contains($0) }.count
            let frac = Double(insideCount) / Double(h.pointsTopLeft.count)
            if frac >= 0.60 {
                let ax = Double(a.bodyBoxTopLeft.midX)
                let ay = Double(a.bodyBoxTopLeft.midY)
                let dx = Double(h.centroid.x) - ax
                let dy = Double(h.centroid.y) - ay
                let dist = sqrt(dx * dx + dy * dy)
                perAnimal.append((ai, frac, dist))
            }
        }
        if perAnimal.isEmpty {
            continue
        }
        perAnimal.sort { lhs, rhs in
            if abs(lhs.1 - rhs.1) > 0.05 { return lhs.1 > rhs.1 }
            return lhs.2 < rhs.2
        }
        if perAnimal.count >= 2 {
            let best = perAnimal[0]
            let second = perAnimal[1]
            // Reject ambiguous overlap when two animals both strongly contain the same head
            if abs(best.1 - second.1) < 0.15 && abs(best.2 - second.2) < 0.08 {
                continue
            }
        }
        let best = perAnimal[0]
        validPairs.append(PairScore(headIdx: hi, animalIdx: best.0, containment: best.1, distPenalty: best.2))
    }

    validPairs.sort { lhs, rhs in
        if abs(lhs.containment - rhs.containment) > 0.05 { return lhs.containment > rhs.containment }
        return lhs.distPenalty < rhs.distPenalty
    }

    var usedHeads = Set<Int>()
    var matched: [Int: RawHeadCandidate] = [:]
    for pair in validPairs {
        if usedHeads.contains(pair.headIdx) || matched[pair.animalIdx] != nil {
            continue
        }
        usedHeads.insert(pair.headIdx)
        matched[pair.animalIdx] = heads[pair.headIdx]
    }
    return matched
}

private func handleRequest(_ req: DetectRequest) -> DetectResponse {
    let url = URL(fileURLWithPath: req.path)
    guard let source = CGImageSourceCreateWithURL(url as CFURL, nil) else {
        return DetectResponse(id: req.id, ok: false, oriented_width: nil, oriented_height: nil, detections: [], error: "failed_to_open_image")
    }
    let orientation = cgOrientation(from: source)
    guard let cgImage = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
        return DetectResponse(id: req.id, ok: false, oriented_width: nil, oriented_height: nil, detections: [], error: "failed_to_decode_image")
    }

    let (orientedW, orientedH) = orientedDimensions(
        width: cgImage.width,
        height: cgImage.height,
        orientation: orientation
    )
    let allowedSpecies = Set((req.species ?? ["cat", "dog"]).map { $0.lowercased() })
    let minConf = req.min_confidence ?? 0.72
    if allowedSpecies.isEmpty {
        return DetectResponse(id: req.id, ok: true, oriented_width: orientedW, oriented_height: orientedH, detections: [], error: nil)
    }

    let handler = VNImageRequestHandler(cgImage: cgImage, orientation: orientation, options: [:])
    var animalRequest = VNRecognizeAnimalsRequest()
    var usedCPUFallback = false
    do {
        try handler.perform([animalRequest])
    } catch {
        // Fallback to CPU-only Vision execution when GPU/ANE CVPixelBuffer or Metal is unavailable
        // (e.g., headless CI runners, restricted sandboxes, or exotic color spaces).
        let cpuReq = VNRecognizeAnimalsRequest()
        configureCPUOnly(cpuReq)
        do {
            try handler.perform([cpuReq])
            animalRequest = cpuReq
            usedCPUFallback = true
        } catch let cpuErr {
            return DetectResponse(id: req.id, ok: false, oriented_width: orientedW, oriented_height: orientedH, detections: [], error: "vision_animal_failed: \(cpuErr.localizedDescription)")
        }
    }

    var animals: [RawAnimal] = []
    if let results = animalRequest.results {
        for obs in results {
            guard let topLabel = obs.labels.first else { continue }
            let normSpecies = topLabel.identifier.lowercased()
            guard (normSpecies == "cat" || normSpecies == "dog"),
                  allowedSpecies.contains(normSpecies) else {
                continue
            }
            let conf = Double(topLabel.confidence)
            guard conf >= minConf else { continue }
            let box = visionBoxToTopLeft(obs.boundingBox)
            guard box.width > 0.001 && box.height > 0.001 else { continue }
            animals.append(RawAnimal(species: normSpecies, confidence: conf, bodyBoxTopLeft: box))
        }
    }

    if animals.isEmpty {
        return DetectResponse(id: req.id, ok: true, oriented_width: orientedW, oriented_height: orientedH, detections: [], error: nil)
    }

    // Run animal body pose ONLY when at least one allowed pet was detected (saves ANE on 95%+ photos).
    var matchedHeads: [Int: RawHeadCandidate] = [:]
    if #available(macOS 14.0, *) {
        let headCandidates = extractAnimalHeadCandidates(handler: handler, cpuOnly: usedCPUFallback)
        matchedHeads = associateHeadsToAnimals(animals: animals, heads: headCandidates)
    }

    var outs: [DetectionOut] = []
    for (idx, animal) in animals.enumerated() {
        let b = animal.bodyBoxTopLeft
        let bodyArr = [
            round(Double(b.origin.x) * 100000.0) / 100000.0,
            round(Double(b.origin.y) * 100000.0) / 100000.0,
            round(Double(b.size.width) * 100000.0) / 100000.0,
            round(Double(b.size.height) * 100000.0) / 100000.0,
        ]
        var headArr: [Double]? = nil
        var landmarkCount = 0
        if let head = matchedHeads[idx],
           let hRect = computeHeadBox(points: head.pointsTopLeft, bodyBox: b, orientedW: orientedW, orientedH: orientedH) {
            headArr = [
                round(Double(hRect.origin.x) * 100000.0) / 100000.0,
                round(Double(hRect.origin.y) * 100000.0) / 100000.0,
                round(Double(hRect.size.width) * 100000.0) / 100000.0,
                round(Double(hRect.size.height) * 100000.0) / 100000.0,
            ]
            landmarkCount = head.pointsTopLeft.count
        }
        outs.append(
            DetectionOut(
                species: animal.species,
                confidence: round(animal.confidence * 10000.0) / 10000.0,
                body_bbox: bodyArr,
                head_bbox: headArr,
                has_face_landmarks: headArr != nil,
                landmark_count: landmarkCount
            )
        )
    }

    return DetectResponse(
        id: req.id,
        ok: true,
        oriented_width: orientedW,
        oriented_height: orientedH,
        detections: outs,
        error: nil
    )
}

// Entrypoint: read NDJSON requests from stdin, write NDJSON responses to stdout.
let decoder = JSONDecoder()
let encoder = JSONEncoder()

if CommandLine.arguments.contains("--health") {
    let macos14 = {
        if #available(macOS 14.0, *) { return true }
        return false
    }()
    let payload: [String: Any] = ["ok": true, "pose_supported": macos14]
    if let data = try? JSONSerialization.data(withJSONObject: payload),
       let text = String(data: data, encoding: .utf8) {
        print(text)
        fflush(stdout)
    }
    exit(0)
}

while let line = readLine(strippingNewline: true) {
    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { continue }
    autoreleasepool {
        guard let data = trimmed.data(using: .utf8),
              let req = try? decoder.decode(DetectRequest.self, from: data) else {
            let errResp = DetectResponse(id: -1, ok: false, oriented_width: nil, oriented_height: nil, detections: [], error: "invalid_json_request")
            if let outData = try? encoder.encode(errResp),
               let outStr = String(data: outData, encoding: .utf8) {
                print(outStr)
                fflush(stdout)
            }
            return
        }
        let resp = handleRequest(req)
        if let outData = try? encoder.encode(resp),
           let outStr = String(data: outData, encoding: .utf8) {
            print(outStr)
            fflush(stdout)
        }
    }
}
