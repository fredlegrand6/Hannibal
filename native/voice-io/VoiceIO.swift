// VOICE IO — Hannibal's mouth and ears on Apple's own echo cancelling.
//
// Talking over Hannibal failed because the browser's echo canceller mangles
// Fred's voice while Hannibal plays. Apple's voice processing (the one FaceTime
// uses) is built for both people talking at once, but it only removes the sound
// it plays itself, so this helper plays Hannibal's voice AND listens.
//
// Voice processing takes the mic over for the whole Mac while it runs (his normal
// ears went deaf when it stayed on), so the engine runs ONLY while he speaks:
// it starts on "warm" (he is thinking) or the first "play", and stops on "release"
// (the app says he is done) or IDLE_S after the last sentence as a safety net.
// Tested on Fred's Mac: another mic recorder hears silence while it runs and
// normal sound again right after it closes.
//
// stdin (one JSON per line):
//   {"cmd":"warm"}                                 → start the engine now (he's about to talk)
//   {"cmd":"play","id":"7","path":"/tmp/x.mp3"}   → {"ev":"done","id":"7"} when heard
//   {"cmd":"stop"}                                 → stops at once; pending ids get "done"
//   {"cmd":"clip","id":"c1","ms":2500}             → {"ev":"clip","id":"c1","path":"/tmp/….wav"}
//   {"cmd":"pin","uid":"…","name":"…"}             → play ONLY on this speaker ("" = follow the Mac)
//   {"cmd":"status","id":"s1"}                     → {"ev":"status","id":"s1", …speakers…}
// stdout: {"ev":"outputs", …speakers…} whenever speakers come or go,
// {"ev":"resumed","at":1.4,"device":"…"} after a device change was ridden out,
// {"ev":"ready"} (helper alive), {"ev":"level","mic":…,"out":…} every 50 ms
// while the engine runs, {"ev":"engine","on":true|false}, {"ev":"error","error":"…"}.
// Build: swiftc -O VoiceIO.swift -o voice-io
import AVFoundation
import AudioToolbox
import CoreAudio
import Foundation

setvbuf(stdout, nil, _IOLBF, 0)
let lock = NSLock()
func emit(_ d: [String: Any]) {
  guard let j = try? JSONSerialization.data(withJSONObject: d), let s = String(data: j, encoding: .utf8) else { return }
  lock.lock(); print(s); lock.unlock()
}
let IDLE_S = 4.0   // safety net; normally the app sends "release" the moment he is done

// ── ears: echo-cancelled mic → 16 kHz mono ring (last 30 s) ──
let ringRate = 16000.0
var ring = [Int16](repeating: 0, count: Int(ringRate * 30))
var ringTotal = 0
var micLevel: Float = 0
var micFresh = false      // a mic buffer arrived since the last level tick
var lastMic: Float = 0, staleTicks = 0
func onMic(_ buf: AVAudioPCMBuffer) {
  guard let ch = buf.floatChannelData?[0] else { return }
  let n = Int(buf.frameLength)
  var sum: Float = 0
  for i in 0..<n { sum += ch[i] * ch[i] }
  let rms = sqrt(sum / Float(max(1, n)))
  let ratio = buf.format.sampleRate / ringRate
  let outN = Int(Double(n) / ratio)
  lock.lock()
  micLevel = max(micLevel, rms); micFresh = true
  for i in 0..<outN {
    let a = Int(Double(i) * ratio), b = min(n, Int(Double(i + 1) * ratio))
    var s: Float = 0; for j in a..<max(a + 1, b) { s += ch[min(j, n - 1)] }
    let v = max(-1, min(1, s / Float(max(1, b - a))))
    ring[ringTotal % ring.count] = Int16(v * 32767)
    ringTotal += 1
  }
  lock.unlock()
}


// ── speakers (CoreAudio) ──
// Why this exists (2 Dec 2026): his voice kept "recovering" onto the MacBook
// speakers that Fred can't hear. The engine followed the Mac's default output,
// and every time that changed (or a USB speaker renegotiated its format) the
// sentence was dropped and the page played it on whatever the default was.
// Now Fred can PIN a speaker: the engine plays on that device only, whatever
// the Mac's default is, and if it is gone he says so on screen instead of
// talking into a speaker nobody hears.
struct OutDev { let id: AudioObjectID; let uid: String; let name: String; let transport: String }
func caString(_ obj: AudioObjectID, _ sel: AudioObjectPropertySelector) -> String {
  var a = AudioObjectPropertyAddress(mSelector: sel, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
  var s: Unmanaged<CFString>? = nil
  var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
  guard AudioObjectGetPropertyData(obj, &a, 0, nil, &size, &s) == noErr, let r = s else { return "" }
  return r.takeRetainedValue() as String
}
func caU32(_ obj: AudioObjectID, _ sel: AudioObjectPropertySelector) -> UInt32 {
  var a = AudioObjectPropertyAddress(mSelector: sel, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
  var v: UInt32 = 0; var size = UInt32(4)
  AudioObjectGetPropertyData(obj, &a, 0, nil, &size, &v); return v
}
func transportName(_ t: UInt32) -> String {
  switch t {
  case kAudioDeviceTransportTypeBuiltIn: return "built-in"
  case kAudioDeviceTransportTypeUSB: return "USB"
  case kAudioDeviceTransportTypeHDMI, kAudioDeviceTransportTypeDisplayPort: return "screen"
  case kAudioDeviceTransportTypeBluetooth, kAudioDeviceTransportTypeBluetoothLE: return "Bluetooth"
  case kAudioDeviceTransportTypeAirPlay: return "AirPlay"
  case kAudioDeviceTransportTypeAggregate, kAudioDeviceTransportTypeVirtual: return "virtual"
  default: return "other"
  }
}
func outputDevices() -> [OutDev] {
  let sys = AudioObjectID(kAudioObjectSystemObject)
  var a = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDevices, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
  var size: UInt32 = 0
  guard AudioObjectGetPropertyDataSize(sys, &a, 0, nil, &size) == noErr else { return [] }
  var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
  guard AudioObjectGetPropertyData(sys, &a, 0, nil, &size, &ids) == noErr else { return [] }
  return ids.compactMap { d in
    var sa = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyStreams, mScope: kAudioObjectPropertyScopeOutput, mElement: kAudioObjectPropertyElementMain)
    var ss: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(d, &sa, 0, nil, &ss) == noErr, ss > 0 else { return nil }
    let tr = transportName(caU32(d, kAudioDevicePropertyTransportType))
    if tr == "virtual" { return nil }   // voice processing's own aggregate devices, not real speakers
    let uid = caString(d, kAudioDevicePropertyDeviceUID)
    if uid.isEmpty || uid.hasPrefix("CADefaultDeviceAggregate") || uid.hasPrefix("VPAUAggregate") { return nil }
    return OutDev(id: d, uid: uid, name: caString(d, kAudioObjectPropertyName), transport: tr)
  }
}
func macDefaultOutput() -> AudioObjectID {
  var a = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultOutputDevice, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
  var v = AudioObjectID(0); var size = UInt32(4)
  AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &a, 0, nil, &size, &v); return v
}
var preferredUID = ""      // "" = follow the Mac's default output
var preferredName = ""     // remembered so "your X is not connected" can name it
func pinnedDevice() -> OutDev? { preferredUID.isEmpty ? nil : outputDevices().first { $0.uid == preferredUID } }
struct PinnedMissing: Error {}
// false = a speaker is pinned and he can't play on it (not there, or CoreAudio
// refused to switch): then nothing plays, rather than the old output (Codex review).
func pinOutput(_ engine: AVAudioEngine) -> Bool {
  if preferredUID.isEmpty { return true }
  guard let dev = pinnedDevice() else { return false }
  guard let au = engine.outputNode.audioUnit else { emit(["ev": "info", "error": "could not pin \(dev.name): no output unit"]); return false }
  var id = dev.id
  let st = AudioUnitSetProperty(au, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0, &id, UInt32(MemoryLayout<AudioObjectID>.size))
  if st != noErr { emit(["ev": "info", "error": "could not pin \(dev.name) (\(st))"]); return false }
  var cur = AudioObjectID(0); var size = UInt32(MemoryLayout<AudioObjectID>.size)
  AudioUnitGetProperty(au, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0, &cur, &size)
  if cur != dev.id { emit(["ev": "info", "error": "could not pin \(dev.name): output stayed on device \(cur)"]); return false }
  return true
}
func speakerStatus() -> [String: Any] {
  let outs = outputDevices(), def = macDefaultOutput()
  let pinned = preferredUID.isEmpty ? nil : outs.first { $0.uid == preferredUID }
  let defName = outs.first { $0.id == def }?.name ?? caString(def, kAudioObjectPropertyName)
  var d: [String: Any] = [
    "pinned": preferredUID, "pinnedName": preferredName, "pinnedPresent": pinned != nil,
    "macDefault": defName,
    "outputs": outs.map { ["uid": $0.uid, "name": $0.name, "transport": $0.transport, "default": $0.id == def] },
  ]
  if let s = session { d["playingOn"] = s.deviceName; d["engine"] = true } else { d["engine"] = false }
  d["willPlayOn"] = preferredUID.isEmpty ? defName : (pinned?.name ?? "")
  return d
}

var lastOutputs = ""
var outputsTimer: Timer? = nil
func emitOutputs() {
  var st = speakerStatus()
  st.removeValue(forKey: "engine"); st.removeValue(forKey: "playingOn")
  guard let j = try? JSONSerialization.data(withJSONObject: st, options: [.sortedKeys]), let sig = String(data: j, encoding: .utf8) else { return }
  if sig == lastOutputs { return }
  lastOutputs = sig
  emit(["ev": "outputs"].merging(st) { a, _ in a })
}

// ── one speaking session: engine + player, voice processing on ──
final class Session {
  let engine = AVAudioEngine()
  let player = AVAudioPlayerNode()
  var playFormat: AVAudioFormat
  var chunks: [(start: Int64, rms: [Float], step: Int)] = []
  var scheduledEnd: Int64 = 0
  var configObserver: NSObjectProtocol? = nil
  // What is queued on the player, so a device change can carry on where it stopped.
  struct Item { let id: String; let path: String; let start: Int64; let frames: Int64; let fromSec: Double }
  var items: [Item] = []
  var playedFrames: Int64 = 0      // last known play position (updated every 50 ms)
  var closed = false
  var epoch = 0                    // bumped on an in-place restart: old buffers' callbacks are ignored
  var deviceName = ""

  init() throws {
    let input = engine.inputNode
    try input.setVoiceProcessingEnabled(true)
    // A pinned speaker: play there and nowhere else (set AFTER voice processing
    // is on, tested on Fred's Mac: before, the engine ignores it).
    if !pinOutput(engine) { try? input.setVoiceProcessingEnabled(false); throw PinnedMissing() }
    if #available(macOS 14.0, *) {
      // Don't turn other apps (music, calls) down while he talks.
      input.voiceProcessingOtherAudioDuckingConfiguration =
        AVAudioVoiceProcessingOtherAudioDuckingConfiguration(enableAdvancedDucking: false, duckingLevel: .min)
    }
    engine.attach(player)
    // Straight into the output: with voice processing on, any mixer in between
    // stops the engine from starting (tested on Fred's Mac, macOS 27).
    playFormat = engine.outputNode.inputFormat(forBus: 0)
    if playFormat.sampleRate == 0 { playFormat = AVAudioFormat(standardFormatWithSampleRate: 48000, channels: 2)! }
    engine.connect(player, to: engine.outputNode, format: playFormat)
    input.installTap(onBus: 0, bufferSize: 1024, format: nil) { buf, _ in onMic(buf) }
    engine.prepare()
    try engine.start()
    noteDevice()
    // Speakers came or went, or a USB speaker renegotiated its format (the
    // Realtek USB box on Fred's desk does this a second after voice processing
    // starts): the engine stops. Before, the sentence was dropped and played
    // again from the start somewhere else. Now the helper builds a fresh engine
    // (on the pinned speaker if there is one) and carries on where it stopped.
    configObserver = NotificationCenter.default.addObserver(
      forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main) { [weak self] _ in
      guard let self = self, !self.closed else { return }
      if self.engine.isRunning { return }   // still running: nothing broke
      engineChanged(self)
    }
  }

  func currentDevice() -> AudioObjectID {
    var cur = AudioObjectID(0); var size = UInt32(4)
    if let au = engine.outputNode.audioUnit { AudioUnitGetProperty(au, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0, &cur, &size) }
    return cur == 0 ? macDefaultOutput() : cur
  }
  func noteDevice() { deviceName = caString(currentDevice(), kAudioObjectPropertyName) }
  // The quick way back after a device change: same engine, fresh connection in
  // the device's new format, started again. (A whole new voice-processing
  // engine takes ~2.5 s on Fred's Mac and makes the USB speaker renegotiate again.)
  func restartInPlace() -> Bool {
    epoch += 1
    player.stop()
    resetTimeline()
    if !pinOutput(engine) { return false }
    engine.disconnectNodeOutput(player)
    playFormat = engine.outputNode.inputFormat(forBus: 0)
    if playFormat.sampleRate == 0 { playFormat = AVAudioFormat(standardFormatWithSampleRate: 48000, channels: 2)! }
    engine.connect(player, to: engine.outputNode, format: playFormat)
    do { engine.prepare(); try engine.start() } catch { return false }
    noteDevice()
    return engine.isRunning
  }

  // fromSec: start this far into the clip (carrying on after a device change).
  func load(_ path: String, fromSec: Double = 0) throws -> AVAudioPCMBuffer {
    let file = try AVAudioFile(forReading: URL(fileURLWithPath: path))
    let skip = AVAudioFramePosition(max(0, fromSec) * file.processingFormat.sampleRate)
    if skip > 0 { file.framePosition = min(skip, file.length) }
    let left = max(1, file.length - file.framePosition)
    let src = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(left))!
    try file.read(into: src)
    if file.processingFormat == playFormat { return src }
    // mono 44.1 kHz MP3 → the output's format (e.g. stereo 48 kHz)
    let conv = AVAudioConverter(from: file.processingFormat, to: playFormat)!
    if file.processingFormat.channelCount == 1 && playFormat.channelCount > 1 {
      conv.channelMap = [NSNumber](repeating: 0, count: Int(playFormat.channelCount))   // his voice on every speaker
    }
    let cap = AVAudioFrameCount(Double(src.frameLength) * playFormat.sampleRate / file.processingFormat.sampleRate) + 1024
    let dst = AVAudioPCMBuffer(pcmFormat: playFormat, frameCapacity: cap)!
    var fed = false
    var err: NSError?
    conv.convert(to: dst, error: &err) { _, status in
      if fed { status.pointee = .endOfStream; return nil }
      fed = true; status.pointee = .haveData; return src
    }
    if let e = err { throw e }
    return dst
  }

  // His loudness for the brain animation (no tap on the output: voice processing refuses it).
  func chunkRMS(_ b: AVAudioPCMBuffer, step: Int) -> [Float] {
    guard let ch = b.floatChannelData?[0] else { return [] }
    let n = Int(b.frameLength)
    var out: [Float] = []; var i = 0
    while i < n { let e = min(n, i + step); var s: Float = 0; for j in i..<e { s += ch[j] * ch[j] }; out.append(sqrt(s / Float(e - i))); i = e }
    return out
  }
  func nowFrames() -> Int64? {
    guard player.isPlaying, let nt = player.lastRenderTime, nt.isSampleTimeValid, let pt = player.playerTime(forNodeTime: nt) else { return nil }
    return pt.sampleTime
  }
  func schedule(_ buf: AVAudioPCMBuffer, id: String, path: String, fromSec: Double = 0) {
    if !player.isPlaying && items.isEmpty { resetTimeline() }
    // The player keeps running between sentences, so a sentence that comes after
    // a pause starts "now", not where the last one ended.
    let start = max(scheduledEnd, nowFrames() ?? 0)
    let step = Int(playFormat.sampleRate * 0.05)
    chunks.append((start: start, rms: chunkRMS(buf, step: step), step: step))
    scheduledEnd = start + Int64(buf.frameLength)
    if chunks.count > 20 { chunks.removeFirst(chunks.count - 20) }
    items.append(Item(id: id, path: path, start: start, frames: Int64(buf.frameLength), fromSec: fromSec))
    let ep = epoch
    player.scheduleBuffer(buf, completionCallbackType: .dataPlayedBack) { [weak self] _ in
      guard let self = self else { return }
      DispatchQueue.main.async {
        // A queue flushed because the engine stopped (device change) or was
        // restarted is not "heard": the rebuild plays the rest.
        guard !self.closed, ep == self.epoch, self.engine.isRunning else { return }
        self.items.removeAll { $0.id == id }
        finish(id)
      }
    }
    if !player.isPlaying { player.play() }
  }
  func resetTimeline() { chunks.removeAll(); scheduledEnd = 0; items.removeAll(); playedFrames = 0 }
  func tick() { if engine.isRunning, let t = nowFrames() { playedFrames = min(t, scheduledEnd) } }
  // What still has to be heard, as (id, path, seconds into the clip). Steps back
  // a little so the word that was cut is heard whole.
  func unfinished(backoff: Double = 0.25) -> [(id: String, path: String, fromSec: Double)] {
    let rate = playFormat.sampleRate
    return items.compactMap { it in
      let into = Double(max(0, playedFrames - it.start)) / rate
      if playedFrames >= it.start + it.frames { return nil }   // fully heard
      return (it.id, it.path, it.fromSec + max(0, into - (into > 0 ? backoff : 0)))
    }
  }
  func outLevel() -> Float {
    guard player.isPlaying, let nt = player.lastRenderTime, let pt = player.playerTime(forNodeTime: nt) else { return 0 }
    let t = pt.sampleTime
    for e in chunks.reversed() where t >= e.start {
      let k = Int((t - e.start) / Int64(e.step))
      return k < e.rms.count ? e.rms[k] : 0
    }
    return 0
  }
  func close() {
    closed = true
    if let o = configObserver { NotificationCenter.default.removeObserver(o); configObserver = nil }
    player.stop()
    engine.inputNode.removeTap(onBus: 0)
    engine.stop()
    try? engine.inputNode.setVoiceProcessingEnabled(false)   // hand the mic back to the rest of the Mac
  }
}

var session: Session? = nil
var pending = Set<String>()
var lastActive = Date()
var warmUntil = Date.distantPast   // a "warm" keeps the engine up a while for the first sentence

func ensureSession() -> Session? {
  if let s = session { return s }
  if !preferredUID.isEmpty && pinnedDevice() == nil { emit(["ev": "error", "error": missingText()]); return nil }   // don't spend 2 s finding out
  do {
    let s = try Session()
    session = s
    lock.lock(); micLevel = 0; micFresh = false; lastMic = 0; staleTicks = 0; lock.unlock()
    emit(["ev": "engine", "on": true])
    return s
  } catch is PinnedMissing {
    emit(["ev": "error", "error": missingText()])
    return nil
  } catch {
    emit(["ev": "error", "error": "voice processing would not start: \(error.localizedDescription)"])
    return nil
  }
}
func closeSession() {
  guard let s = session else { return }
  s.close(); session = nil
  emit(["ev": "engine", "on": false])
}
var rebuilds: [Date] = []
func failPending(_ why: String) {
  let ids = pending; pending.removeAll()
  for p in ids { emit(["ev": "error", "id": p, "error": why]) }
}
func missingText() -> String { "pinned speaker missing: \(preferredName.isEmpty ? preferredUID : preferredName)\(pinnedDevice() != nil ? " (it is there, but the Mac would not switch to it)" : "")" }
// The engine broke under him (device change) or Fred pinned another speaker:
// build a fresh one and carry on from where the sound stopped.
func rebuild(_ s: Session, why: String, fresh: Bool = false) {
  guard session === s else { return }
  let left = s.unfinished()          // from the last 50 ms tick, while it still ran
  let heard = Set(pending).subtracting(left.map { $0.id })
  emit(["ev": "reconfigured", "why": why, "playedS": Double(s.playedFrames) / s.playFormat.sampleRate,
        "queued": s.items.map { "\($0.id):\(Double($0.start) / s.playFormat.sampleRate)+\(Double($0.frames) / s.playFormat.sampleRate)" }])
  for id in heard { if pending.remove(id) != nil { emit(["ev": "done", "id": id]) } }
  // Don't spin: a speaker that keeps breaking the engine gets 4 goes in 15 s.
  rebuilds = rebuilds.filter { Date().timeIntervalSince($0) < 15 } + [Date()]
  if rebuilds.count > 4 { closeSession(); failPending("audio device changed"); return }
  if !preferredUID.isEmpty && pinnedDevice() == nil { closeSession(); failPending(missingText()); return }
  var target: Session? = nil
  if !fresh && s.restartInPlace() { target = s }
  else { closeSession(); target = ensureSession() }
  guard let ns = target else { failPending(preferredUID.isEmpty ? "audio device changed" : missingText()); return }
  if left.isEmpty { return }
  for it in left where pending.contains(it.id) {
    do { ns.schedule(try ns.load(it.path, fromSec: it.fromSec), id: it.id, path: it.path, fromSec: it.fromSec) }
    catch { pending.remove(it.id); emit(["ev": "error", "id": it.id, "error": "audio device changed"]) }
  }
  emit(["ev": "resumed", "at": (left.first?.fromSec ?? 0), "device": ns.deviceName, "why": why])
}
func engineChanged(_ s: Session) { rebuild(s, why: "audio device changed") }

// levels every 50 ms while the engine runs; tear it down when he has been quiet IDLE_S
Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { _ in
  guard let s = session else { return }
  s.tick()
  // The mic delivers buffers of ~100 ms, the ticks are 50 ms: a tick with no new
  // buffer repeats the last level instead of reporting silence (that made every
  // other tick 0 and the barge watcher never saw 250 ms of Fred in a row).
  lock.lock()
  if micFresh { lastMic = micLevel; staleTicks = 0 } else { staleTicks += 1; if staleTicks > 4 { lastMic = 0 } }
  let m = lastMic; micLevel = 0; micFresh = false
  lock.unlock()
  emit(["ev": "level", "mic": Double(m), "out": Double(s.outLevel())])
  if pending.isEmpty && !s.player.isPlaying && Date().timeIntervalSince(lastActive) > IDLE_S && Date() > warmUntil { closeSession() }
}

func finish(_ id: String) {   // on main
  if pending.remove(id) != nil { lastActive = Date(); emit(["ev": "done", "id": id]) }
}

func writeClip(ms: Int) -> String? {
  lock.lock()
  let want = min(ring.count, Int(ringRate * Double(ms) / 1000), ringTotal)
  var pcm = [Int16](repeating: 0, count: want)
  for i in 0..<want { pcm[i] = ring[(ringTotal - want + i) % ring.count] }
  lock.unlock()
  var d = Data()
  func u32(_ v: UInt32) { var x = v.littleEndian; d.append(Data(bytes: &x, count: 4)) }
  func u16(_ v: UInt16) { var x = v.littleEndian; d.append(Data(bytes: &x, count: 2)) }
  d.append("RIFF".data(using: .ascii)!); u32(UInt32(36 + want * 2)); d.append("WAVE".data(using: .ascii)!)
  d.append("fmt ".data(using: .ascii)!); u32(16); u16(1); u16(1); u32(16000); u32(32000); u16(2); u16(16)
  d.append("data".data(using: .ascii)!); u32(UInt32(want * 2))
  pcm.withUnsafeBufferPointer { d.append(Data(buffer: $0)) }
  let path = NSTemporaryDirectory() + "hannibal-clip-\(UUID().uuidString).wav"
  return FileManager.default.createFile(atPath: path, contents: d) ? path : nil
}

// ── commands ──
DispatchQueue.global().async {
  while let line = readLine() {
    guard let data = line.data(using: .utf8),
          let j = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let cmd = j["cmd"] as? String else { continue }
    let id = (j["id"] as? String) ?? ""
    DispatchQueue.main.async {
      switch cmd {
      case "warm":
        lastActive = Date(); warmUntil = Date().addingTimeInterval(8)
        _ = ensureSession()
      case "play":
        guard let path = j["path"] as? String else { return }
        lastActive = Date(); warmUntil = .distantPast
        guard let s = ensureSession() else {
          let missing = !preferredUID.isEmpty   // pinned: gone, or the Mac would not switch to it
          emit(["ev": "done", "id": id, "error": missing ? missingText() : "no engine", "missing": missing]); return
        }
        do {
          let buf = try s.load(path)
          pending.insert(id)
          s.schedule(buf, id: id, path: path)
        } catch {
          emit(["ev": "error", "id": id, "error": "play: \(error.localizedDescription)"])
        }
      case "stop":
        let ids = pending; pending.removeAll()
        session?.player.stop(); session?.resetTimeline()
        lastActive = Date()
        for p in ids { emit(["ev": "done", "id": p, "stopped": true]) }
      case "release":
        // He is done talking: give the mic back to the rest of the Mac at once
        // (while voice processing runs, every other mic user hears silence).
        let ids = pending; pending.removeAll()
        for p in ids { emit(["ev": "done", "id": p, "stopped": true]) }
        warmUntil = .distantPast
        closeSession()
      case "clip":
        let ms = (j["ms"] as? Int) ?? Int((j["ms"] as? Double) ?? 2500)
        if let p = writeClip(ms: ms) { emit(["ev": "clip", "id": id, "path": p]) }
        else { emit(["ev": "error", "id": id, "error": "clip failed"]) }
      case "pin":
        let uid = (j["uid"] as? String) ?? ""
        let changed = uid != preferredUID
        preferredUID = uid; preferredName = uid.isEmpty ? "" : ((j["name"] as? String) ?? "")
        if changed, let s = session { rebuild(s, why: "speaker pinned", fresh: true) }
        lastOutputs = ""; emitOutputs()
      case "status":
        emit(["ev": "status", "id": id].merging(speakerStatus()) { a, _ in a })
      case "quit":
        closeSession(); exit(0)
      default: break
      }
    }
  }
  DispatchQueue.main.async { closeSession(); exit(0) }
}

// Speakers came or went / the Mac's default changed: tell the app (screen + "which speaker?").
for sel in [kAudioHardwarePropertyDevices, kAudioHardwarePropertyDefaultOutputDevice] {
  var a = AudioObjectPropertyAddress(mSelector: sel, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
  AudioObjectAddPropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &a, DispatchQueue.main) { _, _ in
    // Voice processing makes and drops its own devices every time it starts:
    // wait for things to settle, and only speak up when something real changed.
    outputsTimer?.invalidate()
    outputsTimer = Timer.scheduledTimer(withTimeInterval: 0.4, repeats: false) { _ in emitOutputs() }
  }
}

// The pinned speaker can be given at start: voice-io --pin <uid> <name>
if let i = CommandLine.arguments.firstIndex(of: "--pin"), i + 1 < CommandLine.arguments.count {
  preferredUID = CommandLine.arguments[i + 1]
  preferredName = i + 2 < CommandLine.arguments.count ? CommandLine.arguments[i + 2] : ""
}

// Check once at start that voice processing works here, then let the mic go.
// (A pinned speaker that is not plugged in is not a failure: he waits for it.)
let pinnedAtStart = preferredUID
preferredUID = ""
let startOK = ensureSession() != nil
preferredUID = pinnedAtStart
if startOK { closeSession(); emit(["ev": "ready"]); emitOutputs() } else { exit(1) }
RunLoop.main.run()
