// face-follow — watches one camera and prints where people's faces are.
// Apple Vision does the detection; no extra libraries. One JSON line per
// processed frame on stdout:
//   {"t":1732012345.12,"faces":[{"x":0.41,"y":0.22,"w":0.12,"h":0.18}],"bodies":[...]}
// x/y/w/h are 0..1 of the picture, origin TOP-LEFT. Per face also (10 Dec,
// "recognise me by sight"): "m" = how far the mouth is open (inner lips height
// / face height), and on the biggest face "d" = distance to Fred's learned face
// prints (lower = more alike). "fp":{"n":prints,"thr":match distance}.
// stdin commands: "learn" (take 8 face prints while ONE face is in frame,
// answers {"learned":8,"thr":..} or {"learnFailed":".."}) and "forget".
// Prints live in ~/Library/Application Support/Hannibal/face-prints.data. Usage:
//   face-follow [camera-name-part] [fps]       (defaults: OBSBOT 6)
import Foundation
import AVFoundation
import Vision

setvbuf(stdout, nil, _IOLBF, 0)
let args = CommandLine.arguments
let want = args.count > 1 ? args[1].lowercased() : "obsbot"
let fps = args.count > 2 ? (Double(args[2]) ?? 6) : 6

func err(_ s: String) { FileHandle.standardError.write((s + "\n").data(using: .utf8)!) }

let types: [AVCaptureDevice.DeviceType] = [.external, .builtInWideAngleCamera]
let found = AVCaptureDevice.DiscoverySession(deviceTypes: types, mediaType: .video, position: .unspecified).devices
guard let device = found.first(where: { $0.localizedName.lowercased().contains(want) }) ?? found.first else {
  err("no camera found"); exit(2)
}
err("camera: \(device.localizedName)")

// ── Fred's face prints ──
let supportDir = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/Hannibal", isDirectory: true)
let printsFile = supportDir.appendingPathComponent("face-prints.data")
let printsMeta = supportDir.appendingPathComponent("face-prints.json")
var prints: [VNFeaturePrintObservation] = []
var printThr: Float = 0
func loadPrints() {
  guard let data = try? Data(contentsOf: printsFile),
        let arr = try? NSKeyedUnarchiver.unarchivedArrayOfObjects(ofClass: VNFeaturePrintObservation.self, from: data) else { return }
  prints = arr
  if let m = try? Data(contentsOf: printsMeta), let j = try? JSONSerialization.jsonObject(with: m) as? [String: Any], let t = j["thr"] as? Double { printThr = Float(t) }
  err("face prints: \(prints.count) learned (match ≤ \(printThr))")
}
func savePrints(_ arr: [VNFeaturePrintObservation], thr: Float) -> Bool {
  do {
    try FileManager.default.createDirectory(at: supportDir, withIntermediateDirectories: true)
    let data = try NSKeyedArchiver.archivedData(withRootObject: arr, requiringSecureCoding: true)
    try data.write(to: printsFile)
    try JSONSerialization.data(withJSONObject: ["thr": Double(thr), "n": arr.count, "at": Date().timeIntervalSince1970]).write(to: printsMeta)
    return true
  } catch { err("could not save face prints: \(error)"); return false }
}
func distance(_ a: VNFeaturePrintObservation, _ b: VNFeaturePrintObservation) -> Float? {
  var d: Float = 0
  do { try a.computeDistance(&d, to: b); return d } catch { return nil }
}

final class Watcher: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate {
  var last = 0.0
  var frameNo = 0
  let gap: Double
  // "learn": collecting prints
  var learning: [VNFeaturePrintObservation]? = nil
  var learnStart = 0.0
  var learnLast = 0.0
  init(gap: Double) { self.gap = gap }

  func startLearning() { learning = []; learnStart = Date().timeIntervalSince1970; learnLast = 0 }
  func forget() {
    prints = []; printThr = 0
    try? FileManager.default.removeItem(at: printsFile); try? FileManager.default.removeItem(at: printsMeta)
    print("{\"forgot\":true}")
  }

  // A feature print of the face area (a bit wider than the face box).
  func facePrint(_ px: CVPixelBuffer, _ b: CGRect) -> VNFeaturePrintObservation? {
    let pad = 0.2
    var r = b.insetBy(dx: -b.width * pad, dy: -b.height * pad)
    r = r.intersection(CGRect(x: 0, y: 0, width: 1, height: 1))
    if r.isNull || r.width < 0.02 || r.height < 0.02 { return nil }
    let req = VNGenerateImageFeaturePrintRequest()
    req.regionOfInterest = r
    req.imageCropAndScaleOption = .scaleFill
    try? VNImageRequestHandler(cvPixelBuffer: px, options: [:]).perform([req])
    return req.results?.first as? VNFeaturePrintObservation
  }

  func captureOutput(_ output: AVCaptureOutput, didOutput sb: CMSampleBuffer, from connection: AVCaptureConnection) {
    let now = Date().timeIntervalSince1970
    if now - last < gap { return }
    last = now
    frameNo += 1
    guard let px = CMSampleBufferGetImageBuffer(sb) else { return }
    // Landmarks give the face boxes too, plus the lips.
    let req = VNDetectFaceLandmarksRequest()
    // Bodies too: when Fred stands up his face leaves the top of the picture
    // first, but his body is still there to aim at.
    let bodyReq = VNDetectHumanRectanglesRequest()
    bodyReq.upperBodyOnly = false
    try? VNImageRequestHandler(cvPixelBuffer: px, options: [:]).perform([req, bodyReq])
    func box(_ b: CGRect) -> String {  // Vision: origin bottom-left → top-left
      String(format: "\"x\":%.4f,\"y\":%.4f,\"w\":%.4f,\"h\":%.4f", b.minX, 1 - b.maxY, b.width, b.height)
    }
    let obs = req.results ?? []
    var biggest = -1
    for (i, o) in obs.enumerated() where biggest < 0 || o.boundingBox.width * o.boundingBox.height > obs[biggest].boundingBox.width * obs[biggest].boundingBox.height { biggest = i }
    // Learning: one face only, a print every 0.3 s, 8 prints within 15 s.
    if var l = learning {
      if obs.count == 1, now - learnLast >= 0.3, let p = facePrint(px, obs[0].boundingBox) { l.append(p); learnLast = now }
      if l.count >= 8 {
        var worst: Float = 0
        for i in 0..<l.count { for j in (i + 1)..<l.count { if let d = distance(l[i], l[j]) { worst = max(worst, d) } } }
        let thr = worst * 1.3
        learning = nil
        if savePrints(l, thr: thr) { prints = l; printThr = thr; print(String(format: "{\"learned\":%ld,\"thr\":%.4f}", l.count, thr)) }
        else { print("{\"learnFailed\":\"could not save\"}") }
      } else if now - learnStart > 15 {
        learning = nil
        print("{\"learnFailed\":\"no single clear face in 15 s\"}")
      } else { learning = l }
    }
    // Fred's face? On the biggest face, about twice a second.
    var dist: Float? = nil
    if !prints.isEmpty, biggest >= 0, frameNo % 3 == 0, let p = facePrint(px, obs[biggest].boundingBox) {
      dist = prints.compactMap { distance(p, $0) }.min()
    }
    var faces: [String] = []
    for (i, o) in obs.enumerated() {
      var f = box(o.boundingBox)
      if let lips = o.landmarks?.innerLips ?? o.landmarks?.outerLips {
        let ys = lips.normalizedPoints.map { Double($0.y) }
        if let lo = ys.min(), let hi = ys.max() { f += String(format: ",\"m\":%.4f", hi - lo) }
      }
      if i == biggest, let d = dist { f += String(format: ",\"d\":%.4f", d) }
      faces.append("{" + f + "}")
    }
    let bodies = (bodyReq.results ?? []).map { "{" + box($0.boundingBox) + "}" }
    print(String(format: "{\"t\":%.2f,\"faces\":[%@],\"bodies\":[%@],\"fp\":{\"n\":%ld,\"thr\":%.4f}}", now, faces.joined(separator: ","), bodies.joined(separator: ","), prints.count, printThr))
  }
}

loadPrints()

let session = AVCaptureSession()
do { session.addInput(try AVCaptureDeviceInput(device: device)) } catch { err("cannot open camera: \(error)"); exit(3) }
let out = AVCaptureVideoDataOutput()
out.alwaysDiscardsLateVideoFrames = true
let watcher = Watcher(gap: 1.0 / max(1, fps))
let frameQueue = DispatchQueue(label: "frames")
out.setSampleBufferDelegate(watcher, queue: frameQueue)
session.addOutput(out)
session.startRunning()
// Commands on stdin ("learn", "forget"); stop when the parent goes away (stdin closes).
DispatchQueue.global().async {
  while let line = readLine() {
    let cmd = line.trimmingCharacters(in: .whitespaces).lowercased()
    frameQueue.async {
      if cmd == "learn" { watcher.startLearning() } else if cmd == "forget" { watcher.forget() }
    }
  }
  session.stopRunning(); exit(0)
}
RunLoop.main.run()
