import AVFoundation
import Speech
import SwiftUI

@MainActor
final class VoiceInput: ObservableObject {
    @Published private(set) var transcript = ""
    @Published private(set) var recording = false
    @Published private(set) var requesting = false
    @Published var issue: String?

    private let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "ru-RU"))
    private let engine = AVAudioEngine()
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?
    private var generation = 0
    private var tapped = false

    func toggle() {
        if recording {
            stopAudio()
            request?.endAudio()
            return
        }
        guard !requesting else { return }
        stopImmediately()
        requesting = true
        issue = nil
        transcript = ""
        let instance = generation
        Task { await start(instance) }
    }

    func stopImmediately() {
        generation += 1
        requesting = false
        stopAudio()
        task?.cancel()
        task = nil
        request = nil
    }

    private func start(_ instance: Int) async {
        let speech = await withCheckedContinuation { continuation in
            SFSpeechRecognizer.requestAuthorization { continuation.resume(returning: $0) }
        }
        guard instance == generation else { return }
        guard speech == .authorized else {
            requesting = false
            issue = "Разрешите распознавание речи в настройках iPhone или введите запрос текстом."
            return
        }
        let microphone = await withCheckedContinuation { continuation in
            AVAudioApplication.requestRecordPermission { continuation.resume(returning: $0) }
        }
        guard instance == generation else { return }
        requesting = false
        guard microphone else {
            issue = "Нет доступа к микрофону. Включите его в настройках iPhone или введите запрос текстом."
            return
        }
        guard let recognizer, recognizer.isAvailable else {
            issue = "Распознавание русской речи сейчас недоступно. Можно продолжить текстом."
            return
        }
        do {
            let audio = AVAudioSession.sharedInstance()
            try audio.setCategory(.record, mode: .measurement)
            try audio.setActive(true)
            let input = engine.inputNode
            let format = input.outputFormat(forBus: 0)
            guard format.sampleRate > 0, format.channelCount > 0 else {
                stopAudio()
                issue = "Микрофон не найден. Можно продолжить текстом."
                return
            }
            let request = SFSpeechAudioBufferRecognitionRequest()
            self.request = request
            request.shouldReportPartialResults = true
            request.requiresOnDeviceRecognition = recognizer.supportsOnDeviceRecognition
            input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in request.append(buffer) }
            tapped = true
            engine.prepare()
            try engine.start()
            recording = true
            task = recognizer.recognitionTask(with: request) { [weak self] result, error in
                let text = result?.bestTranscription.formattedString
                let finished = result?.isFinal == true
                let failed = error != nil
                Task { @MainActor in
                    guard let self, self.generation == instance else { return }
                    if let text { self.transcript = text }
                    if finished || failed {
                        if failed, self.transcript.isEmpty {
                            self.issue = "Не удалось распознать речь. Попробуйте ещё раз или продолжите текстом."
                        }
                        self.stopImmediately()
                    }
                }
            }
        } catch {
            stopImmediately()
            issue = "Не удалось запустить микрофон. Можно продолжить текстом."
        }
    }

    private func stopAudio() {
        if engine.isRunning { engine.stop() }
        if tapped {
            engine.inputNode.removeTap(onBus: 0)
            tapped = false
        }
        recording = false
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}
