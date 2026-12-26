import AVFoundation
import Foundation

class AudioEngine {
    private var avAudioEngine = AVAudioEngine()
    private var speechPlayer = AVAudioPlayerNode()
    private var engineConfigChangeObserver: Any?
    private var sessionInterruptionObserver: Any?
    private var mediaServicesResetObserver: Any?
    
    private enum RecordingState {
        case idle
        case recording
        case draining
    }

    private struct RetiredDrain {
        let timeoutItem: DispatchWorkItem?
        let completions: [() -> Void]
        let deferred: Bool
    }

    public private(set) var voiceIOFormat: AVAudioFormat
    public private(set) var isSessionActive = false

    private let recordingStateLock = NSLock()
    private var recordingState: RecordingState = .idle
    private var activeInputTaps = 0
    private var activeDrainToken: UInt64 = 0
    private var drainTimeoutWorkItem: DispatchWorkItem?
    private var drainCompletions: [() -> Void] = []
    private var deferredDrainCompletions: [() -> Void] = []
    private let stopDrainTimeoutMs = 250

    public var isRecording: Bool {
        recordingStateLock.lock()
        defer { recordingStateLock.unlock() }
        return recordingState != .idle
    }
    
    public var onMicDataCallback: ((Data) -> Void)?
    public var onInputVolumeCallback: ((Float) -> Void)?
    public var onOutputVolumeCallback: ((Float) -> Void)?
    public var onAudioInterruptionCallback: ((String) -> Void)?
    
    private var inputLevelTimer: Timer?
    private var outputLevelTimer: Timer?
    
    private let inputBufferLock = NSLock()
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
        recordingStateLock.lock()
        let retired = retireDrainLocked(nextState: .idle, includeDeferred: true)
        recordingStateLock.unlock()
        finishRetiredDrain(retired, finalizeInput: false)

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
        
        input.installTap(onBus: 0, bufferSize: 2048, format: voiceIOFormat) { [weak self] buffer, _ in
            self?.handleInputTapBuffer(buffer)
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
        inputBufferLock.lock()
        for i in 0..<frameCount {
            let floatSample = max(-1.0, min(1.0, channelData[i]))
            int16Samples[i] = Int16(floatSample * Float(Int16.max))
            
            inputBuffer[inputBufferIndex] = floatSample
            inputBufferIndex = (inputBufferIndex + 1) % inputBuffer.count
        }
        inputBufferLock.unlock()
        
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
    
    private func retireDrainLocked(
        nextState: RecordingState,
        deferIfTapActive: Bool = false,
        includeDeferred: Bool = false
    ) -> RetiredDrain {
        recordingState = nextState
        activeDrainToken &+= 1
        let timeoutItem = drainTimeoutWorkItem
        drainTimeoutWorkItem = nil
        var completions = drainCompletions
        drainCompletions.removeAll()
        if includeDeferred {
            completions.append(contentsOf: deferredDrainCompletions)
            deferredDrainCompletions.removeAll()
        }
        if deferIfTapActive && activeInputTaps > 0 {
            deferredDrainCompletions.append(contentsOf: completions)
            return RetiredDrain(timeoutItem: timeoutItem, completions: [], deferred: true)
        }
        return RetiredDrain(timeoutItem: timeoutItem, completions: completions, deferred: false)
    }

    private func finishRetiredDrain(_ retired: RetiredDrain, finalizeInput: Bool) {
        retired.timeoutItem?.cancel()
        if finalizeInput && !retired.deferred {
            finalizeStoppedInputState()
        }
        for completion in retired.completions {
            completion()
        }
    }

    private func handleInputTapBuffer(_ buffer: AVAudioPCMBuffer) {
        recordingStateLock.lock()
        let state = recordingState
        let shouldDiscard = discardRecording
        if state == .idle {
            recordingStateLock.unlock()
            return
        }
        if state == .draining {
            let retired = retireDrainLocked(nextState: .idle)
            recordingStateLock.unlock()

            retired.timeoutItem?.cancel()
            if !shouldDiscard {
                processMicrophoneBuffer(buffer)
            }
            finishRetiredDrain(retired, finalizeInput: true)
            return
        }
        if shouldDiscard {
            recordingStateLock.unlock()
            return
        }
        activeInputTaps += 1
        recordingStateLock.unlock()

        processMicrophoneBuffer(buffer)
        updateInputVolume()

        recordingStateLock.lock()
        activeInputTaps -= 1
        let deferred: [() -> Void]
        if activeInputTaps == 0 && !deferredDrainCompletions.isEmpty {
            deferred = deferredDrainCompletions
            deferredDrainCompletions.removeAll()
        } else {
            deferred = []
        }
        recordingStateLock.unlock()

        if !deferred.isEmpty {
            finishRetiredDrain(
                RetiredDrain(timeoutItem: nil, completions: deferred, deferred: false),
                finalizeInput: true
            )
        }
    }

    private func completeStopDrain(expectedToken: UInt64) {
        recordingStateLock.lock()
        guard recordingState == .draining && activeDrainToken == expectedToken else {
            recordingStateLock.unlock()
            return
        }
        let retired = retireDrainLocked(nextState: .idle, deferIfTapActive: true)
        recordingStateLock.unlock()

        finishRetiredDrain(retired, finalizeInput: true)
    }

    private func finalizeStoppedInputState() {
        recordingStateLock.lock()
        let stillIdle = (recordingState == .idle)
        recordingStateLock.unlock()
        guard stillIdle else { return }

        avAudioEngine.inputNode.isVoiceProcessingInputMuted = true
        // Reset input buffer, so that volume levels report 0
        inputBufferLock.lock()
        inputBuffer = [Float](repeating: 0, count: 2048)
        inputBufferIndex = 0
        inputBufferLock.unlock()
        updateInputVolume()
    }

    func stopRecording(completion: @escaping () -> Void) -> Bool {
        recordingStateLock.lock()
        switch recordingState {
        case .idle:
            if activeInputTaps == 0 {
                recordingStateLock.unlock()
                return false
            }
            deferredDrainCompletions.append(completion)
            recordingStateLock.unlock()
            return true
        case .draining:
            drainCompletions.append(completion)
            recordingStateLock.unlock()
            return true
        case .recording:
            if !avAudioEngine.isRunning && activeInputTaps == 0 {
                let retired = retireDrainLocked(nextState: .idle)
                recordingStateLock.unlock()
                finishRetiredDrain(retired, finalizeInput: true)
                completion()
                return true
            }
            recordingState = .draining
            activeDrainToken &+= 1
            let token = activeDrainToken
            drainCompletions.append(completion)
            let workItem = DispatchWorkItem { [weak self] in
                self?.completeStopDrain(expectedToken: token)
            }
            drainTimeoutWorkItem = workItem
            recordingStateLock.unlock()

            DispatchQueue.global(qos: .userInitiated).asyncAfter(
                deadline: .now() + .milliseconds(stopDrainTimeoutMs),
                execute: workItem
            )
            return true
        }
    }

    @discardableResult
    func toggleRecording(_ val: Bool) -> Bool {
        recordingStateLock.lock()
        let retired = retireDrainLocked(nextState: val ? .recording : .idle)
        recordingStateLock.unlock()

        if val {
            activateAudioSessionIfNeeded()
            avAudioEngine.inputNode.isVoiceProcessingInputMuted = false
            finishRetiredDrain(retired, finalizeInput: false)
        } else {
            finishRetiredDrain(retired, finalizeInput: true)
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
        toggleRecording(true)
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
        inputBufferLock.lock()
        let snapshot = inputBuffer
        inputBufferLock.unlock()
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
