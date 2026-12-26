import AVFoundation
import CoreAudio
import Dispatch
import Foundation

struct AudioDeviceInfo: Codable {
    let id: UInt32
    let name: String
    let isDefault: Bool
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

func getOutputChannelCount(deviceID: AudioDeviceID) -> Int {
    var address = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyStreamConfiguration,
        mScope: kAudioDevicePropertyScopeOutput,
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

func printUsage() {
    writeStderr("Usage: rex-voice-play --list-devices | [--device <name-or-id>] <audio-file>")
}

struct ParsedArgs {
    var listDevices = false
    var device: String?
    var filePath: String?
}

func parseArgs(_ args: [String]) -> ParsedArgs? {
    var parsed = ParsedArgs()
    var i = 1
    while i < args.count {
        let arg = args[i]
        switch arg {
        case "--list-devices":
            parsed.listDevices = true
        case "--device":
            i += 1
            guard i < args.count else {
                writeStderr("Missing value for --device")
                return nil
            }
            parsed.device = args[i]
        case "-h", "--help":
            printUsage()
            exit(0)
        default:
            if arg.hasPrefix("--device=") {
                parsed.device = String(arg.dropFirst("--device=".count))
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

func playFile(path: String, deviceQuery: String?) -> Int32 {
    let fileURL = URL(fileURLWithPath: path)
    guard FileManager.default.fileExists(atPath: fileURL.path) else {
        writeStderr("Audio file not found: \(path)")
        return 1
    }

    let engine = AVAudioEngine()
    let playerNode = AVAudioPlayerNode()

    if let query = deviceQuery, !query.isEmpty {
        guard let target = findOutputDevice(matching: query) else {
            writeStderr("Audio output device not found: \(query)")
            return 2
        }
        do {
            try engine.outputNode.auAudioUnit.setDeviceID(target.id)
        } catch {
            writeStderr("Failed to select audio device '\(target.name)' (\(target.id)): \(error.localizedDescription)")
            return 3
        }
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

    let finishOnce: () -> Void = {
        stateQueue.sync {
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
        engine.stop()
        finishOnce()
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

    playerNode.scheduleFile(audioFile, at: nil, completionCallbackType: .dataPlayedBack) { _ in
        finishOnce()
    }
    playerNode.play()

    doneSemaphore.wait()

    playerNode.stop()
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

guard let filePath = parsed.filePath else {
    printUsage()
    exit(1)
}

exit(playFile(path: filePath, deviceQuery: parsed.device))
