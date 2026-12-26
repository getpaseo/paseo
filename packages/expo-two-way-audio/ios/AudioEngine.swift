import AVFoundation
import Foundation

class AudioEngine {
    private var avAudioEngine = AVAudioEngine()
    private var speechPlayer = AVAudioPlayerNode()
    private var engineConfigChangeObserver: Any?
    private var sessionInterruptionObserver: Any?
    private var mediaServicesResetObserver: Any?
    
    public private(set) var voiceIOFormat: AVAudioFormat
    public private(set) var isRecording = false
    public private(set) var isSessionActive = false
    
    public var onMicDataCallback: ((Data) -> Void)?
    public var onInputVolumeCallback: ((Float) -> Void)?
    public var onOutputVolumeCallback: ((Float) -> Void)?
    public var onAudioInterruptionCallback: ((String) -> Void)?
    
    private var inputLevelTimer: Timer?
    private var outputLevelTimer: Timer?
    
    private var inputBuffer = [Float](repeating: 0, count: 2048)
    private var outputBuffer = [Float](repeating: 0, count: 2048)
    private var inputBufferIndex = 0
    private var outputBufferIndex = 0
    
    private var hasFirstInputBeenDiscarded = false
    private var discardRecording = false
    private var discardFirstInputMillis = 2000

    /// Buffers scheduled on `speechPlayer` that have not finished rendering yet.
    ///
    /// `AVAudioPlayerNode.isPlaying` cannot answer "is audio still in flight": it stays true from
    /// `play()` until an explicit `stop()`/`pause()`, and draining every scheduled buffer does not
    /// clear it. Using it as the release guard meant the session was never handed back after the
    /// first spoken response. Decremented from the scheduling completion handler, which runs on an
    /// AVAudioEngine-internal thread, so all access goes through `playbackCountLock`.
    private var pendingPlaybackBuffers = 0
    private let playbackCountLock = NSLock()

    /// Synchronizes `isRecording`, `inputBuffer`, and in-flight input tap callbacks so
    /// `toggleRecording(false)` waits for any already-entered tap buffer to finish emitting.
    private let inputTapCondition = NSCondition()
    private var activeInputTaps = 0

    private var hasPendingPlayback: Bool {
        playbackCountLock.lock()
        defer { playbackCountLock.unlock() }
        return pendingPlaybackBuffers > 0
    }
    
    enum AudioEngineError: Error {
        case audioFormatError
    }
    
    init() throws {
        avAudioEngine.attach(speechPlayer)
        
        guard let format = AVAudioFormat(standardFormatWithSampleRate: 16000, channels: 1) else {
            throw AudioEngineError.audioFormatError
        }
        voiceIOFormat = format
        print("Voice IO format: \(String(describing: voiceIOFormat))")
        
        engineConfigChangeObserver = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange,
            object: avAudioEngine,
            queue: .main) { [weak self] _ in
                self?.checkEngineIsRunning()
            }
        sessionInterruptionObserver = NotificationCenter.default.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance(),
            queue: .main) { [weak self] notification in
                self?.handleAudioSessionInterruption(notification)
            }
        mediaServicesResetObserver = NotificationCenter.default.addObserver(
            forName: AVAudioSession.mediaServicesWereResetNotification,
            object: AVAudioSession.sharedInstance(),
            queue: .main) { [weak self] _ in
                self?.handleMediaServicesWereReset()
            }
        
        self.setupAudioSession()
        self.setup()
        self.start()
    }
    
    deinit {
        if let observer = engineConfigChangeObserver {
            NotificationCenter.default.removeObserver(observer)
        }
        if let observer = sessionInterruptionObserver {
            NotificationCenter.default.removeObserver(observer)
        }
        if let observer = mediaServicesResetObserver {
            NotificationCenter.default.removeObserver(observer)
        }
    }
    
    func setupAudioSession() {
        let session = AVAudioSession.sharedInstance()

        do {
            try session.setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, .allowBluetooth, .allowBluetoothA2DP])
        } catch {
            print("Could not set the audio category: \(error.localizedDescription)")
        }

        do {
            try session.setPreferredSampleRate(voiceIOFormat.sampleRate)
        } catch {
            print("Could not set the preferred sample rate: \(error.localizedDescription)")
        }

        do {
            try session.setActive(true)
            isSessionActive = true
        } catch {
            print("Could not set the audio session as active")
        }
    }

    func activateAudioSessionIfNeeded() {
        guard !isSessionActive else { return }
        setupAudioSession()
        checkEngineIsRunning()
    }

    /// Hand the audio session back to the system.
    ///
    /// `.playAndRecord` + `.voiceChat` does not mix, so while it is active the user's
    /// background music stays dead — including across backgrounding, because iOS
    /// re-asserts whatever category the app last set when it returns to the foreground.
    /// Releasing when we are neither capturing nor playing is what lets their music come
    /// back; `.notifyOthersOnDeactivation` is what tells the other app to resume, and
    /// dropping to `.ambient` means any implicit reactivation mixes instead of interrupting.
    func releaseAudioSession() {
        // The native engine is a singleton shared by every JS-side engine wrapper, so it is the
        // only layer that knows whether *anything* is still using the session. Never release
        // while capture or playback is live — the JS callers each only see their own queue.
        guard isSessionActive, !isRecording, !hasPendingPlayback else { return }

        avAudioEngine.pause()

        let session = AVAudioSession.sharedInstance()
        do {
            try session.setActive(false, options: [.notifyOthersOnDeactivation])
        } catch {
            print("Could not deactivate the audio session: \(error.localizedDescription)")
        }
        do {
            try session.setCategory(.ambient, options: [.mixWithOthers])
        } catch {
            print("Could not reset the audio category: \(error.localizedDescription)")
        }

        isSessionActive = false
    }

    func setup() {
        let input = avAudioEngine.inputNode
        do {
            try input.setVoiceProcessingEnabled(true)
        } catch {
            print("Could not enable voice processing \(error)")
            return
        }
        
        avAudioEngine.inputNode.isVoiceProcessingInputMuted = !isRecording
        
        let output = avAudioEngine.outputNode
        let mainMixer = avAudioEngine.mainMixerNode
        
        avAudioEngine.connect(speechPlayer, to: mainMixer, format: voiceIOFormat)
        avAudioEngine.connect(mainMixer, to: output, format: voiceIOFormat)
        
        input.installTap(onBus: 0, bufferSize: 2048, format: voiceIOFormat) { [weak self] buffer, when in
            guard let self = self else { return }
            self.inputTapCondition.lock()
            // We don't do any input processing (no volume calculation or passing mic data to the callback) if discardRecording == true
            // See comment in the playPCMData function
            guard self.isRecording && !self.discardRecording else {
                self.inputTapCondition.unlock()
                return
            }
            self.activeInputTaps += 1
            self.inputTapCondition.unlock()
            defer {
                self.inputTapCondition.lock()
                self.activeInputTaps -= 1
                if self.activeInputTaps == 0 {
                    self.inputTapCondition.broadcast()
                }
                self.inputTapCondition.unlock()
            }

            // Finish emitting any tap buffer that entered before stop so tail audio drains.
            self.processMicrophoneBuffer(buffer)
            self.inputTapCondition.lock()
            let shouldEmitVolume = self.isRecording
            self.inputTapCondition.unlock()
            if shouldEmitVolume {
                self.updateInputVolume()
            }
        }
        
        mainMixer.installTap(onBus: 0, bufferSize: 2048, format: voiceIOFormat) { [weak self] buffer, when in
            self?.processOutputBuffer(buffer)
            self?.updateOutputVolume()
        }
        
        avAudioEngine.prepare()
    }
    
    func processMicrophoneBuffer(_ buffer: AVAudioPCMBuffer) {
        guard let channelData = buffer.floatChannelData?[0] else {
            print("Error: Could not access channel data")
            return
        }
        
        let frameCount = Int(buffer.frameLength)
        var int16Samples = [Int16](repeating: 0, count: frameCount)
        
        // Convert float samples to Int16 and update input buffer for volume calculation
        inputTapCondition.lock()
        for i in 0..<frameCount {
            let floatSample = max(-1.0, min(1.0, channelData[i]))
            int16Samples[i] = Int16(floatSample * Float(Int16.max))
            
            inputBuffer[inputBufferIndex] = floatSample
            inputBufferIndex = (inputBufferIndex + 1) % inputBuffer.count
        }
        inputTapCondition.unlock()
        
        // Create Data object from Int16 samples
        let data = Data(bytes: int16Samples, count: frameCount * MemoryLayout<Int16>.size)
        
        // Send the data to the callback
        onMicDataCallback?(data)
    }
    
    func processOutputBuffer(_ buffer: AVAudioPCMBuffer) {
        guard let channelData = buffer.floatChannelData?[0] else {
            print("Error: Could not access channel data")
            return
        }
        
        let frameCount = Int(buffer.frameLength)
        
        // Update output buffer for volume calculation
        for i in 0..<frameCount {
            let floatSample = max(-1.0, min(1.0, channelData[i]))
            outputBuffer[outputBufferIndex] = floatSample
            outputBufferIndex = (outputBufferIndex + 1) % outputBuffer.count
        }
    }
    
    func start() {
        do {
            try avAudioEngine.start()
        } catch {
            print("Could not start audio engine: \(error)")
        }
    }
    
    func playPCMData(_ pcmData: Data) {
        activateAudioSessionIfNeeded()

        // Looks like we don't get a proper AEC for the very first chunks of audio that we play.
        // To work around this, we will discard microphone input for the first few milliseconds.
        // This will give the AEC time to adapt to the playback audio.
        // We achieve this by setting discardRecording to true for a short time (this doesn't actually mute the input). It's just not processed in the tap.
        // Audio that is not processed by the input tap is not sent to the callback and therefore not sent to the server.
        if !hasFirstInputBeenDiscarded {
            self.hasFirstInputBeenDiscarded = true
            self.discardRecording = true
            DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(discardFirstInputMillis)) {
                self.discardRecording = false
            }
        }
        
        guard let buffer = createBuffer(from: pcmData) else {
            print("Failed to create audio buffer")
            return
        }
        playbackCountLock.lock()
        pendingPlaybackBuffers += 1
        playbackCountLock.unlock()
        speechPlayer.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
            guard let self = self else { return }
            self.playbackCountLock.lock()
            if self.pendingPlaybackBuffers > 0 {
                self.pendingPlaybackBuffers -= 1
            }
            self.playbackCountLock.unlock()
        }

        if !speechPlayer.isPlaying {
            speechPlayer.play()
        }
    }

    
    private func createBuffer(from data: Data) -> AVAudioPCMBuffer? {
        let frameCount = UInt32(data.count) / 2 // 16-bit input = 2 bytes per frame
        
        let format = AVAudioFormat(commonFormat: .pcmFormatFloat32,
                                   sampleRate: 16000,
                                   channels: 1,
                                   interleaved: false)!
        
        guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frameCount) else {
            return nil
        }
        
        buffer.frameLength = frameCount
        
        data.withUnsafeBytes { (rawBufferPointer: UnsafeRawBufferPointer) in
            if let sourcePtr = rawBufferPointer.baseAddress?.assumingMemoryBound(to: Int16.self),
               let destPtr = buffer.floatChannelData?[0] {
                for i in 0..<Int(frameCount) {
                    destPtr[i] = Float(sourcePtr[i]) / Float(Int16.max)
                }
            }
        }
        
        return buffer
    }
    
    func bypassVoiceProcessing(_ bypass: Bool) {
        let input = avAudioEngine.inputNode
        input.isVoiceProcessingBypassed = bypass
    }
    
    func toggleRecording(_ val: Bool) -> Bool {
        if !val {
            inputTapCondition.lock()
            isRecording = false
            inputTapCondition.unlock()
            avAudioEngine.inputNode.isVoiceProcessingInputMuted = true

            // Wait for any tap callback that already entered to finish emitting before returning.
            inputTapCondition.lock()
            let deadline = Date(timeIntervalSinceNow: 0.5)
            while activeInputTaps > 0 {
                if !inputTapCondition.wait(until: deadline) {
                    break
                }
            }
            // Reset input buffer, so that volume levels report 0
            inputBuffer = [Float](repeating: 0, count: 2048)
            inputBufferIndex = 0
            inputTapCondition.unlock()
            updateInputVolume()
        } else {
            activateAudioSessionIfNeeded()
            avAudioEngine.inputNode.isVoiceProcessingInputMuted = false
            inputTapCondition.lock()
            isRecording = true
            inputTapCondition.unlock()
        }
        print("Recording \(val ? "started" : "stopped")")
        
        return val
    }
    
    func stopRecordingAndPlayer(){
        toggleRecording(false)
        speechPlayer.stop()
        resetPendingPlayback()
        updateOutputVolume()
        releaseAudioSession()
    }

    /// `stop()` discards whatever is still scheduled, so the pending count has to be cleared with
    /// it. Leaving it non-zero would block every later release.
    private func resetPendingPlayback() {
        playbackCountLock.lock()
        pendingPlaybackBuffers = 0
        playbackCountLock.unlock()
    }

    func resumeRecordingAndPlayer(){
        activateAudioSessionIfNeeded()
        self.checkEngineIsRunning()
        isRecording = toggleRecording(true)
        speechPlayer.play()
    }
    
    func tearDown() {
        stopRecordingAndPlayer()
        avAudioEngine.stop()
    }
    
    var isPlaying: Bool {
        return speechPlayer.isPlaying
    }

    func stopPlayback() {
        speechPlayer.stop()
        resetPendingPlayback()
        // Clear any scheduled buffers
        outputBuffer = [Float](repeating: 0, count: 2048)
        updateOutputVolume()
        print("Playback stopped")
    }

    func pausePlayback() {
        speechPlayer.pause()
        print("Playback paused")
    }

    func resumePlayback() {
        if !speechPlayer.isPlaying {
            speechPlayer.play()
            print("Playback resumed")
        }
    }
    
    private func checkEngineIsRunning() {
        // Starting the engine implicitly reactivates the audio session. Never do that while the
        // session is released, or a stray configuration-change notification (which releasing
        // itself can trigger, since it changes the category) would silently grab the user's
        // audio back and undo the release.
        guard isSessionActive else { return }
        if !avAudioEngine.isRunning {
            start()
        }
    }
    
    private func handleAudioSessionInterruption(_ notification: Notification) {
        guard let userInfo = notification.userInfo,
              let typeValue = userInfo[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: typeValue) else { return }

        switch type {
        case .began:
            self.stopRecordingAndPlayer()
            onAudioInterruptionCallback?("began")
        case .ended:
            if let optionsValue = userInfo[AVAudioSessionInterruptionOptionKey] as? UInt {
                let options = AVAudioSession.InterruptionOptions(rawValue: optionsValue)
                if options.contains(.shouldResume) {
                    // Interruption ended. Resume playback.
                    self.resumeRecordingAndPlayer()
                    onAudioInterruptionCallback?("ended")
                } else {
                    // Interruption ends. Don't resume playback.
                    onAudioInterruptionCallback?("blocked")
                }
            }
        @unknown default:
            fatalError("Unknown type: \(type)")
        }
    }
    
    private func handleMediaServicesWereReset() {
        self.avAudioEngine.stop()
        self.setup()
        // Only bring the engine back up if we still own the session; otherwise wait until the
        // next capture/playback reactivates it.
        guard isSessionActive else { return }
        self.start()
    }
    
    private func updateInputVolume() {
        inputTapCondition.lock()
        let snapshot = inputBuffer
        inputTapCondition.unlock()
        let volume = calculateRMSLevel(from: snapshot)
        onInputVolumeCallback?(volume)
    }
    
    private func updateOutputVolume() {
        let volume = calculateRMSLevel(from: outputBuffer)
        onOutputVolumeCallback?(volume)
    }
    
    private func calculateRMSLevel(from buffer: [Float]) -> Float {
        let epsilon: Float = 1e-5 // To avoid log(0)
        let rmsValue = sqrt(buffer.reduce(0) { $0 + $1 * $1 } / Float(buffer.count))
        
        // Convert to decibels
        let dbValue = 20 * log10(max(rmsValue, epsilon))
        
        // Normalize decibel value to 0-1 range
        // Assuming minimum audible is -60dB and maximum is 0dB
        let minDb: Float = -80.0
        let normalizedValue = max(0.0, min(1.0, (dbValue - minDb) / abs(minDb)))
        
        // Optional: Apply exponential factor to push smaller values down
        let expFactor: Float = 2.0 // Adjust this value to change the curve
        let adjustedValue = pow(normalizedValue, expFactor)
        
        return adjustedValue
    }
}
