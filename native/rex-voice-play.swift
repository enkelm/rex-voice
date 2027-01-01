import AVFoundation
import CoreAudio
import CoreGraphics
import Darwin
import Dispatch
import Foundation
import IOKit

struct AudioDeviceInfo: Codable {
    let id: UInt32
    let name: String
    let isDefault: Bool
}

struct DesktopPresenceInfo: Codable {
    let screenLocked: Bool
    let onConsole: Bool
    let lidClosed: Bool
    let onlineDisplays: Int
    let externalDisplays: Int
    let anyDisplayAwake: Bool
    let idleSeconds: Int?
    let micInUse: Bool
}

func getDefaultOutputDeviceID() -> AudioDeviceID {
    var deviceID = AudioDeviceID(0)
    var size = UInt32(MemoryLayout<AudioDeviceID>.size)
    var address = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyDefaultOutputDevice,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    let status = AudioObjectGetPropertyData(
        AudioObjectID(kAudioObjectSystemObject),
        &address,
        0,
        nil,
        &size,
        &deviceID
    )
    return status == noErr ? deviceID : 0
}

func getChannelCount(deviceID: AudioDeviceID, scope: AudioObjectPropertyScope) -> Int {
    var address = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyStreamConfiguration,
        mScope: scope,
        mElement: kAudioObjectPropertyElementMain
    )
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(deviceID, &address, 0, nil, &size) == noErr, size > 0 else {
        return 0
    }
    let rawPtr = UnsafeMutableRawPointer.allocate(
        byteCount: Int(size),
        alignment: MemoryLayout<AudioBufferList>.alignment
    )
    defer { rawPtr.deallocate() }
    let bufferListPtr = rawPtr.assumingMemoryBound(to: AudioBufferList.self)
    guard AudioObjectGetPropertyData(deviceID, &address, 0, nil, &size, bufferListPtr) == noErr else {
        return 0
    }
    let buffers = UnsafeMutableAudioBufferListPointer(bufferListPtr)
    var totalChannels = 0
    for buffer in buffers {
        totalChannels += Int(buffer.mNumberChannels)
    }
    return totalChannels
}

func getOutputChannelCount(deviceID: AudioDeviceID) -> Int {
    return getChannelCount(deviceID: deviceID, scope: kAudioDevicePropertyScopeOutput)
}

func getInputChannelCount(deviceID: AudioDeviceID) -> Int {
    return getChannelCount(deviceID: deviceID, scope: kAudioObjectPropertyScopeInput)
}

func getAllAudioDeviceIDs() -> [AudioDeviceID] {
    var address = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyDevices,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(
        AudioObjectID(kAudioObjectSystemObject),
        &address,
        0,
        nil,
        &size
    ) == noErr, size > 0 else {
        return []
    }

    let count = Int(size) / MemoryLayout<AudioDeviceID>.size
    var deviceIDs = [AudioDeviceID](repeating: 0, count: count)
    guard AudioObjectGetPropertyData(
        AudioObjectID(kAudioObjectSystemObject),
        &address,
        0,
        nil,
        &size,
        &deviceIDs
    ) == noErr else {
        return []
    }
    return deviceIDs
}

func isAnyInputDeviceRunning() -> Bool {
    let deviceIDs = getAllAudioDeviceIDs()
    for id in deviceIDs {
        guard getInputChannelCount(deviceID: id) > 0 else { continue }
        var isRunning: UInt32 = 0
        var size = UInt32(MemoryLayout<UInt32>.size)
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyDeviceIsRunningSomewhere,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let status = AudioObjectGetPropertyData(id, &address, 0, nil, &size, &isRunning)
        if status == noErr && isRunning != 0 {
            return true
        }
    }
    return false
}

func getDeviceName(deviceID: AudioDeviceID) -> String? {
    var address = AudioObjectPropertyAddress(
        mSelector: kAudioObjectPropertyName,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var cfName: Unmanaged<CFString>?
    var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    let status = AudioObjectGetPropertyData(deviceID, &address, 0, nil, &size, &cfName)
    guard status == noErr, let unwrapped = cfName else {
        return nil
    }
    return unwrapped.takeRetainedValue() as String
}

func listOutputDevices() -> [AudioDeviceInfo] {
    let deviceIDs = getAllAudioDeviceIDs()
    let defaultID = getDefaultOutputDeviceID()
    var results: [AudioDeviceInfo] = []
    for id in deviceIDs {
        guard getOutputChannelCount(deviceID: id) > 0 else { continue }
        guard let name = getDeviceName(deviceID: id) else { continue }
        results.append(AudioDeviceInfo(id: id, name: name, isDefault: id == defaultID))
    }
    return results
}

func findOutputDevice(matching query: String) -> AudioDeviceInfo? {
    let devices = listOutputDevices()
    if let numericID = UInt32(query), let exactID = devices.first(where: { $0.id == numericID }) {
        return exactID
    }
    if let exact = devices.first(where: { $0.name == query }) {
        return exact
    }
    let lowered = query.lowercased()
    if let ci = devices.first(where: { $0.name.lowercased() == lowered }) {
        return ci
    }
    return devices.first(where: { $0.name.lowercased().contains(lowered) })
}

func writeStderr(_ message: String) {
    if let data = "\(message)\n".data(using: .utf8) {
        FileHandle.standardError.write(data)
    }
}

func queryDesktopPresence() -> DesktopPresenceInfo {
    var screenLocked = false
    var onConsole = false
    if let sessionDict = CGSessionCopyCurrentDictionary() as? [String: Any] {
        if let locked = sessionDict["CGSSessionScreenIsLocked"] as? Bool {
            screenLocked = locked
        } else if let lockedNum = sessionDict["CGSSessionScreenIsLocked"] as? NSNumber {
            screenLocked = lockedNum.boolValue
        }
        let consoleFlag = (sessionDict["kCGSSessionOnConsoleKey"] as? Bool)
            ?? (sessionDict["kCGSSessionOnConsoleKey"] as? NSNumber)?.boolValue
            ?? false
        let loginDone = (sessionDict["kCGSessionLoginDoneKey"] as? Bool)
            ?? (sessionDict["kCGSessionLoginDoneKey"] as? NSNumber)?.boolValue
            ?? true
        onConsole = consoleFlag && loginDone
    }

    var lidClosed = false
    let rootDomain = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOPMrootDomain"))
    if rootDomain != 0 {
        defer { IOObjectRelease(rootDomain) }
        if let prop = IORegistryEntryCreateCFProperty(
            rootDomain,
            "AppleClamshellState" as CFString,
            kCFAllocatorDefault,
            0
        )?.takeRetainedValue() {
            if let b = prop as? Bool {
                lidClosed = b
            } else if let n = prop as? NSNumber {
                lidClosed = n.boolValue
            }
        }
    }

    var idleSeconds: Int? = nil
    let hidService = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOHIDSystem"))
    if hidService != 0 {
        defer { IOObjectRelease(hidService) }
        if let prop = IORegistryEntryCreateCFProperty(
            hidService,
            "HIDIdleTime" as CFString,
            kCFAllocatorDefault,
            0
        )?.takeRetainedValue() {
            if let n = prop as? NSNumber {
                let ns = n.int64Value
                if ns >= 0 {
                    idleSeconds = Int(ns / 1_000_000_000)
                }
            }
        }
    }

    let placeholderVendor: UInt32 = 0x756E6B6E
    let placeholderModel: UInt32 = 0x76697274
    var displayCount: UInt32 = 0
    var displays = [CGDirectDisplayID](repeating: 0, count: 32)
    let displayErr = CGGetOnlineDisplayList(32, &displays, &displayCount)

    var onlineDisplays = 0
    var externalDisplays = 0
    var anyDisplayAwake = false

    if displayErr == .success {
        for i in 0..<Int(displayCount) {
            let did = displays[i]
            let vendor = CGDisplayVendorNumber(did)
            let model = CGDisplayModelNumber(did)
            let isPlaceholder = (vendor == placeholderVendor && model == placeholderModel)
            if !isPlaceholder {
                onlineDisplays += 1
                if CGDisplayIsAsleep(did) == 0 {
                    anyDisplayAwake = true
                }
                if CGDisplayIsBuiltin(did) == 0 {
                    externalDisplays += 1
                }
            }
        }
    }

    return DesktopPresenceInfo(
        screenLocked: screenLocked,
        onConsole: onConsole,
        lidClosed: lidClosed,
        onlineDisplays: onlineDisplays,
        externalDisplays: externalDisplays,
        anyDisplayAwake: anyDisplayAwake,
        idleSeconds: idleSeconds,
        micInUse: isAnyInputDeviceRunning()
    )
}

private typealias AudioDeviceDuckFn = @convention(c) (
    AudioDeviceID,
    Float32,
    UnsafePointer<AudioTimeStamp>?,
    Float32
) -> OSStatus

private let audioDeviceDuckFn: AudioDeviceDuckFn? = {
    guard let handle = dlopen("/System/Library/Frameworks/CoreAudio.framework/CoreAudio", RTLD_LAZY),
          let sym = dlsym(handle, "AudioDeviceDuck") else {
        return nil
    }
    return unsafeBitCast(sym, to: AudioDeviceDuckFn.self)
}()

@discardableResult
func duckOutputDevice(_ deviceID: AudioDeviceID, level: Float32, rampSeconds: Float32) -> Bool {
    guard deviceID != 0, let fn = audioDeviceDuckFn else {
        return false
    }
    let clamped = max(Float32(0.0), min(Float32(1.0), level))
    let ramp = max(Float32(0.0), rampSeconds)
    return fn(deviceID, clamped, nil, ramp) == noErr
}

func printUsage() {
    writeStderr("Usage: rex-voice-play --list-devices | --presence | [--device <name-or-id>] [--duck <0.0-1.0>] <audio-file>")
}

struct ParsedArgs {
    var listDevices = false
    var presence = false
    var device: String?
    var duckLevel: Float32?
    var filePath: String?
}

func parseDuckLevel(_ raw: String) -> Float32? {
    guard let value = Float32(raw), value.isFinite, value >= 0.0, value <= 1.0 else {
        return nil
    }
    return value
}

func parseArgs(_ args: [String]) -> ParsedArgs? {
    var parsed = ParsedArgs()
    var i = 1
    while i < args.count {
        let arg = args[i]
        switch arg {
        case "--list-devices":
            parsed.listDevices = true
        case "--presence":
            parsed.presence = true
        case "--device":
            i += 1
            guard i < args.count else {
                writeStderr("Missing value for --device")
                return nil
            }
            parsed.device = args[i]
        case "--duck":
            i += 1
            guard i < args.count else {
                writeStderr("Missing value for --duck")
                return nil
            }
            guard let level = parseDuckLevel(args[i]) else {
                writeStderr("Invalid value for --duck (expected 0.0 to 1.0): \(args[i])")
                return nil
            }
            parsed.duckLevel = level
        case "-h", "--help":
            printUsage()
            exit(0)
        default:
            if arg.hasPrefix("--device=") {
                parsed.device = String(arg.dropFirst("--device=".count))
            } else if arg.hasPrefix("--duck=") {
                let raw = String(arg.dropFirst("--duck=".count))
                guard let level = parseDuckLevel(raw) else {
                    writeStderr("Invalid value for --duck (expected 0.0 to 1.0): \(raw)")
                    return nil
                }
                parsed.duckLevel = level
            } else if arg.hasPrefix("-") {
                writeStderr("Unknown option: \(arg)")
                return nil
            } else {
                parsed.filePath = arg
            }
        }
        i += 1
    }
    return parsed
}

func playFile(path: String, deviceQuery: String?, duckLevel: Float32?) -> Int32 {
    let fileURL = URL(fileURLWithPath: path)
    guard FileManager.default.fileExists(atPath: fileURL.path) else {
        writeStderr("Audio file not found: \(path)")
        return 1
    }

    let engine = AVAudioEngine()
    let playerNode = AVAudioPlayerNode()
    var targetDeviceID: AudioDeviceID = 0

    if let query = deviceQuery, !query.isEmpty {
        guard let target = findOutputDevice(matching: query) else {
            writeStderr("Audio output device not found: \(query)")
            return 2
        }
        targetDeviceID = target.id
        do {
            try engine.outputNode.auAudioUnit.setDeviceID(target.id)
        } catch {
            writeStderr("Failed to select audio device '\(target.name)' (\(target.id)): \(error.localizedDescription)")
            return 3
        }
    } else {
        targetDeviceID = getDefaultOutputDeviceID()
    }

    let audioFile: AVAudioFile
    do {
        audioFile = try AVAudioFile(forReading: fileURL)
    } catch {
        writeStderr("Failed to open audio file '\(path)': \(error.localizedDescription)")
        return 4
    }

    if audioFile.length == 0 {
        return 0
    }

    engine.attach(playerNode)
    engine.connect(playerNode, to: engine.mainMixerNode, format: audioFile.processingFormat)
    engine.connect(engine.mainMixerNode, to: engine.outputNode, format: nil)

    let doneSemaphore = DispatchSemaphore(value: 0)
    let stateQueue = DispatchQueue(label: "rex-voice-play.state")
    var finished = false
    var interrupted = false

    let finishOnce: (_ wasInterrupted: Bool) -> Void = { wasInterrupted in
        stateQueue.sync {
            if wasInterrupted {
                interrupted = true
            }
            if !finished {
                finished = true
                doneSemaphore.signal()
            }
        }
    }

    signal(SIGINT, SIG_IGN)
    signal(SIGTERM, SIG_IGN)

    let signalQueue = DispatchQueue(label: "rex-voice-play.signals")
    let sigintSource = DispatchSource.makeSignalSource(signal: SIGINT, queue: signalQueue)
    let sigtermSource = DispatchSource.makeSignalSource(signal: SIGTERM, queue: signalQueue)

    let handleSignal: () -> Void = {
        playerNode.stop()
        finishOnce(true)
    }
    sigintSource.setEventHandler(handler: handleSignal)
    sigtermSource.setEventHandler(handler: handleSignal)
    sigintSource.resume()
    sigtermSource.resume()

    defer {
        sigintSource.cancel()
        sigtermSource.cancel()
    }

    do {
        engine.prepare()
        try engine.start()
    } catch {
        writeStderr("Failed to start AVAudioEngine: \(error.localizedDescription)")
        return 5
    }

    let duckFadeOutSeconds: Float32 = 0.12
    let duckFadeInSeconds: Float32 = 0.25
    let duckInterruptRestoreSeconds: Float32 = 0.05
    var didDuck = false
    var abortedBeforePlay = false

    if let level = duckLevel, level < 1.0, targetDeviceID != 0 {
        didDuck = duckOutputDevice(targetDeviceID, level: level, rampSeconds: duckFadeOutSeconds)
        if didDuck {
            if doneSemaphore.wait(timeout: .now() + 0.08) == .success {
                abortedBeforePlay = true
            }
        }
    }

    if !abortedBeforePlay {
        playerNode.scheduleFile(audioFile, at: nil, completionCallbackType: .dataPlayedBack) { _ in
            finishOnce(false)
        }
        playerNode.play()
        doneSemaphore.wait()
    }

    playerNode.stop()

    if didDuck {
        let wasInterrupted = stateQueue.sync { interrupted }
        let restoreRamp = wasInterrupted ? duckInterruptRestoreSeconds : duckFadeInSeconds
        duckOutputDevice(targetDeviceID, level: 1.0, rampSeconds: restoreRamp)
        Thread.sleep(forTimeInterval: TimeInterval(restoreRamp))
    }

    engine.stop()
    return 0
}

guard let parsed = parseArgs(CommandLine.arguments) else {
    printUsage()
    exit(1)
}

if parsed.listDevices {
    let devices = listOutputDevices()
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    do {
        let data = try encoder.encode(devices)
        if let json = String(data: data, encoding: .utf8) {
            print(json)
        }
        exit(0)
    } catch {
        writeStderr("Failed to encode devices: \(error.localizedDescription)")
        exit(1)
    }
}

if parsed.presence {
    let info = queryDesktopPresence()
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    do {
        let data = try encoder.encode(info)
        if let json = String(data: data, encoding: .utf8) {
            print(json)
        }
        exit(0)
    } catch {
        writeStderr("Failed to encode presence: \(error.localizedDescription)")
        exit(1)
    }
}

guard let filePath = parsed.filePath else {
    printUsage()
    exit(1)
}

exit(playFile(path: filePath, deviceQuery: parsed.device, duckLevel: parsed.duckLevel))
