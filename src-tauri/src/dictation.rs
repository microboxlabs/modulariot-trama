//! Dictation with the macOS Speech framework, on-device only: audio never leaves the machine.
//! The decisions (permissions, locale, which event to emit) are plain functions tested on every
//! platform; `mac` holds the framework calls.

use serde::Serialize;

pub const EVENT: &str = "dictation";
/// On-device recognition has no time limit; this keeps a forgotten microphone from staying open.
pub const MAX_SECONDS: u64 = 300;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Permission {
    Granted,
    Denied,
    Restricted,
    Undetermined,
}

/// `SFSpeechRecognizerAuthorizationStatus`: 0 not determined, 1 denied, 2 restricted, 3 authorized.
pub fn speech_permission(raw: isize) -> Permission {
    match raw {
        3 => Permission::Granted,
        1 => Permission::Denied,
        2 => Permission::Restricted,
        _ => Permission::Undetermined,
    }
}

/// `AVAudioApplicationRecordPermission` four-char codes: 'grnt', 'deny', 'undt'.
pub fn mic_permission(raw: isize) -> Permission {
    match raw {
        0x6772_6e74 => Permission::Granted,
        0x6465_6e79 => Permission::Denied,
        _ => Permission::Undetermined,
    }
}

#[derive(Clone, PartialEq, Eq, Debug)]
pub enum Blocker {
    /// The running binary has no Info.plist usage strings; asking would make macOS end the process.
    MissingUsageText,
    SpeechDenied,
    MicDenied,
    Restricted,
    NoRecognizer(String),
    NoOnDevice(String),
    Unavailable,
    Busy,
    Audio(String),
}

#[derive(Serialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Problem {
    pub code: &'static str,
    pub message: String,
    /// Which System Settings pane fixes it: "microphone" or "speech".
    pub settings: Option<&'static str>,
}

impl Blocker {
    pub fn problem(&self) -> Problem {
        let (code, message, settings) = match self {
            Blocker::MissingUsageText => ("no-usage-text", "Esta compilación de Trama no puede pedir permiso para el micrófono.".to_string(), None),
            Blocker::SpeechDenied => (
                "speech-denied",
                "Trama no tiene permiso para el reconocimiento de voz. Actívalo en Ajustes del Sistema › Privacidad y seguridad › Reconocimiento de voz.".to_string(),
                Some("speech"),
            ),
            Blocker::MicDenied => (
                "mic-denied",
                "Trama no tiene permiso para usar el micrófono. Actívalo en Ajustes del Sistema › Privacidad y seguridad › Micrófono.".to_string(),
                Some("microphone"),
            ),
            Blocker::Restricted => ("restricted", "El reconocimiento de voz está restringido en este Mac.".to_string(), None),
            Blocker::NoRecognizer(l) => ("no-recognizer", format!("macOS no reconoce voz en «{l}»."), None),
            Blocker::NoOnDevice(l) => (
                "no-on-device",
                format!("El dictado en el equipo no está disponible para «{l}». Trama no envía tu voz a servidores, así que no puede dictar en este idioma."),
                None,
            ),
            Blocker::Unavailable => ("unavailable", "El reconocimiento de voz no está disponible ahora. Prueba de nuevo en un momento.".to_string(), None),
            Blocker::Busy => ("busy", "El dictado ya está activo.".to_string(), None),
            Blocker::Audio(e) => ("audio", format!("No se pudo abrir el micrófono: {e}"), None),
        };
        Problem { code, message, settings }
    }
}

/// What to do about one permission before listening.
#[derive(PartialEq, Eq, Debug)]
pub enum Gate {
    Go,
    Ask,
    Stop(Blocker),
}

pub fn speech_gate(p: Permission) -> Gate {
    match p {
        Permission::Granted => Gate::Go,
        Permission::Undetermined => Gate::Ask,
        Permission::Denied => Gate::Stop(Blocker::SpeechDenied),
        Permission::Restricted => Gate::Stop(Blocker::Restricted),
    }
}

pub fn mic_gate(p: Permission) -> Gate {
    match p {
        Permission::Granted => Gate::Go,
        Permission::Undetermined => Gate::Ask,
        Permission::Denied | Permission::Restricted => Gate::Stop(Blocker::MicDenied),
    }
}

fn norm(id: &str) -> String {
    id.replace('_', "-").to_lowercase()
}

/// The first system language the recognizer supports (exact region first, then the same
/// language), else Spanish.
pub fn pick_locale(preferred: &[String], supported: &[String]) -> String {
    let lang = |id: &str| norm(id).split('-').next().unwrap_or("").to_string();
    for p in preferred {
        if let Some(s) = supported.iter().find(|s| norm(s) == norm(p)) {
            return s.replace('_', "-");
        }
        let mut same: Vec<&String> = supported.iter().filter(|s| lang(s) == lang(p)).collect();
        same.sort();
        if let Some(s) = same.first() {
            return s.replace('_', "-");
        }
    }
    if supported.iter().any(|s| norm(s) == "es-es") || supported.is_empty() {
        return "es-ES".into();
    }
    let mut es: Vec<&String> = supported.iter().filter(|s| lang(s) == "es").collect();
    es.sort();
    es.first().map(|s| s.replace('_', "-")).unwrap_or_else(|| "es-ES".into())
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Phase {
    Idle,
    Asking,
    Listening,
    Stopping,
}

#[derive(Serialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase", tag = "state")]
pub enum Emit {
    Asking { run: u64 },
    Listening { run: u64, locale: String },
    Text { run: u64, text: String, done: bool },
    Stopped { run: u64 },
    Error { run: u64, problem: Problem },
}

/// One dictation at a time. Each start gets a run number; late callbacks from an older run are ignored.
#[derive(Debug)]
pub struct Machine {
    pub phase: Phase,
    pub run: u64,
}

impl Default for Machine {
    fn default() -> Self {
        Machine { phase: Phase::Idle, run: 0 }
    }
}

impl Machine {
    pub fn start(&mut self) -> Result<Emit, Blocker> {
        if self.phase != Phase::Idle {
            return Err(Blocker::Busy);
        }
        self.run += 1;
        self.phase = Phase::Asking;
        Ok(Emit::Asking { run: self.run })
    }

    pub fn listening(&mut self, run: u64, locale: &str) -> Option<Emit> {
        (run == self.run && self.phase == Phase::Asking).then(|| {
            self.phase = Phase::Listening;
            Emit::Listening { run, locale: locale.into() }
        })
    }

    pub fn text(&mut self, run: u64, text: String, done: bool) -> Option<Emit> {
        if run != self.run || !matches!(self.phase, Phase::Listening | Phase::Stopping) {
            return None;
        }
        if done {
            self.phase = Phase::Idle;
        }
        Some(Emit::Text { run, text, done })
    }

    /// The person asked to stop: wait for the final text.
    pub fn stop(&mut self) -> Option<Emit> {
        match self.phase {
            Phase::Listening => {
                self.phase = Phase::Stopping;
                None
            }
            Phase::Asking => {
                self.phase = Phase::Idle;
                Some(Emit::Stopped { run: self.run })
            }
            _ => None,
        }
    }

    /// The recognizer ended without a final text (cancelled, silence, timeout).
    pub fn ended(&mut self, run: u64) -> Option<Emit> {
        (run == self.run && self.phase != Phase::Idle).then(|| {
            self.phase = Phase::Idle;
            Emit::Stopped { run }
        })
    }

    pub fn fail(&mut self, run: u64, b: Blocker) -> Option<Emit> {
        (run == self.run && self.phase != Phase::Idle).then(|| {
            self.phase = Phase::Idle;
            Emit::Error { run, problem: b.problem() }
        })
    }
}

/// System Settings panes for the two permissions.
pub fn settings_url(pane: &str) -> Option<&'static str> {
    match pane {
        "microphone" => Some("x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone"),
        "speech" => Some("x-apple.systempreferences:com.apple.preference.security?Privacy_SpeechRecognition"),
        _ => None,
    }
}

#[tauri::command]
pub fn dictation_settings(pane: String) -> Result<(), String> {
    let url = settings_url(&pane).ok_or("Panel desconocido.")?;
    if !cfg!(target_os = "macos") {
        return Err("El dictado solo está disponible en macOS.".into());
    }
    std::process::Command::new("/usr/bin/open").arg(url).status().map(|_| ()).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn dictation_start<R: tauri::Runtime>(app: tauri::AppHandle<R>) -> Result<u64, String> {
    #[cfg(target_os = "macos")]
    return mac::start(app);
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Err("El dictado solo está disponible en macOS.".into())
    }
}

#[tauri::command]
pub fn dictation_stop<R: tauri::Runtime>(app: tauri::AppHandle<R>) {
    #[cfg(target_os = "macos")]
    mac::stop(app);
    #[cfg(not(target_os = "macos"))]
    let _ = app;
}

#[cfg(target_os = "macos")]
pub mod mac {
    use super::*;
    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::runtime::Bool;
    use objc2::AllocAnyThread;
    use objc2_avf_audio::{AVAudioApplication, AVAudioEngine, AVAudioPCMBuffer, AVAudioTime};
    use objc2_foundation::{NSBundle, NSError, NSLocale, NSString};
    use objc2_speech::{SFSpeechAudioBufferRecognitionRequest, SFSpeechRecognitionResult, SFSpeechRecognitionTask, SFSpeechRecognizer};
    use std::cell::RefCell;
    use std::ptr::NonNull;
    use std::sync::Mutex;
    use tauri::{AppHandle, Emitter, Runtime};

    static MACHINE: Mutex<Machine> = Mutex::new(Machine { phase: Phase::Idle, run: 0 });

    struct Live {
        run: u64,
        engine: Retained<AVAudioEngine>,
        request: Retained<SFSpeechAudioBufferRecognitionRequest>,
        task: Retained<SFSpeechRecognitionTask>,
        _recognizer: Retained<SFSpeechRecognizer>,
    }

    thread_local! {
        // Speech and audio objects stay on the main thread, where they were made.
        static LIVE: RefCell<Option<Live>> = const { RefCell::new(None) };
    }

    fn emit<R: Runtime>(app: &AppHandle<R>, e: Option<Emit>) {
        if let Some(e) = e {
            let _ = app.emit_to("main", EVENT, e);
        }
    }

    fn has_usage_text() -> bool {
        let b = NSBundle::mainBundle();
        ["NSSpeechRecognitionUsageDescription", "NSMicrophoneUsageDescription"]
            .iter()
            .all(|k| b.objectForInfoDictionaryKey(&NSString::from_str(k)).is_some())
    }

    fn fail<R: Runtime>(app: &AppHandle<R>, run: u64, b: Blocker) {
        teardown(run);
        emit(app, MACHINE.lock().unwrap().fail(run, b));
    }

    pub fn start<R: Runtime>(app: AppHandle<R>) -> Result<u64, String> {
        if !has_usage_text() {
            return Err(Blocker::MissingUsageText.problem().message);
        }
        let first = MACHINE.lock().unwrap().start().map_err(|b| b.problem().message)?;
        let run = match &first {
            Emit::Asking { run } => *run,
            _ => unreachable!(),
        };
        emit(&app, Some(first));
        check_speech(app, run);
        Ok(run)
    }

    fn check_speech<R: Runtime>(app: AppHandle<R>, run: u64) {
        let raw = unsafe { SFSpeechRecognizer::authorizationStatus() }.0;
        match speech_gate(speech_permission(raw)) {
            Gate::Go => check_mic(app, run),
            Gate::Stop(b) => fail(&app, run, b),
            Gate::Ask => {
                let block = RcBlock::new(move |status: objc2_speech::SFSpeechRecognizerAuthorizationStatus| {
                    let app2 = app.clone();
                    let _ = app.run_on_main_thread(move || match speech_gate(speech_permission(status.0)) {
                        Gate::Go => check_mic(app2, run),
                        Gate::Stop(b) => fail(&app2, run, b),
                        Gate::Ask => fail(&app2, run, Blocker::SpeechDenied),
                    });
                });
                unsafe { SFSpeechRecognizer::requestAuthorization(&block) };
            }
        }
    }

    fn check_mic<R: Runtime>(app: AppHandle<R>, run: u64) {
        let raw = unsafe { AVAudioApplication::sharedInstance().recordPermission() }.0;
        match mic_gate(mic_permission(raw)) {
            Gate::Go => listen(app, run),
            Gate::Stop(b) => fail(&app, run, b),
            Gate::Ask => {
                let block = RcBlock::new(move |granted: Bool| {
                    let app2 = app.clone();
                    let ok = granted.as_bool();
                    let _ = app.run_on_main_thread(move || if ok { listen(app2, run) } else { fail(&app2, run, Blocker::MicDenied) });
                });
                unsafe { AVAudioApplication::requestRecordPermissionWithCompletionHandler(&block) };
            }
        }
    }

    fn locale() -> String {
        let preferred: Vec<String> = NSLocale::preferredLanguages().iter().map(|s| s.to_string()).collect();
        let supported: Vec<String> = unsafe { SFSpeechRecognizer::supportedLocales() }.iter().map(|l| l.localeIdentifier().to_string()).collect();
        pick_locale(&preferred, &supported)
    }

    /// Reads permissions and recognizer support without asking for anything.
    pub fn probe() -> String {
        let id = locale();
        let ns_locale = NSLocale::initWithLocaleIdentifier(NSLocale::alloc(), &NSString::from_str(&id));
        let recognizer = unsafe { SFSpeechRecognizer::initWithLocale(SFSpeechRecognizer::alloc(), &ns_locale) };
        format!(
            "locale={id} speech={:?} mic={:?} recognizer={} on_device={} available={} usage_text={}",
            speech_permission(unsafe { SFSpeechRecognizer::authorizationStatus() }.0),
            mic_permission(unsafe { AVAudioApplication::sharedInstance().recordPermission() }.0),
            recognizer.is_some(),
            recognizer.as_ref().is_some_and(|r| unsafe { r.supportsOnDeviceRecognition() }),
            recognizer.as_ref().is_some_and(|r| unsafe { r.isAvailable() }),
            has_usage_text(),
        )
    }

    fn listen<R: Runtime>(app: AppHandle<R>, run: u64) {
        {
            let m = MACHINE.lock().unwrap();
            if m.run != run || m.phase != Phase::Asking {
                return;
            }
        }
        let id = locale();
        let ns_locale = NSLocale::initWithLocaleIdentifier(NSLocale::alloc(), &NSString::from_str(&id));
        let Some(recognizer) = (unsafe { SFSpeechRecognizer::initWithLocale(SFSpeechRecognizer::alloc(), &ns_locale) }) else {
            return fail(&app, run, Blocker::NoRecognizer(id));
        };
        if !unsafe { recognizer.supportsOnDeviceRecognition() } {
            return fail(&app, run, Blocker::NoOnDevice(id));
        }
        if !unsafe { recognizer.isAvailable() } {
            return fail(&app, run, Blocker::Unavailable);
        }
        let request = unsafe { SFSpeechAudioBufferRecognitionRequest::new() };
        unsafe {
            request.setRequiresOnDeviceRecognition(true);
            request.setShouldReportPartialResults(true);
            request.setAddsPunctuation(true);
        }

        let engine = unsafe { AVAudioEngine::new() };
        let input = unsafe { engine.inputNode() };
        let format = unsafe { input.outputFormatForBus(0) };
        if unsafe { format.sampleRate() } <= 0.0 || unsafe { format.channelCount() } == 0 {
            return fail(&app, run, Blocker::Audio("este Mac no tiene un micrófono disponible.".into()));
        }
        let tap_request = request.clone();
        let tap = RcBlock::new(move |buffer: NonNull<AVAudioPCMBuffer>, _when: NonNull<AVAudioTime>| unsafe {
            tap_request.appendAudioPCMBuffer(buffer.as_ref());
        });
        unsafe { input.installTapOnBus_bufferSize_format_block(0, 1024, Some(&format), RcBlock::as_ptr(&tap)) };

        let app2 = app.clone();
        // The framework calls this on its own queue; LIVE is only reachable from the main thread.
        let handler = RcBlock::new(move |result: *mut SFSpeechRecognitionResult, error: *mut NSError| {
            let teardown_on_main = || {
                let _ = app2.run_on_main_thread(move || teardown(run));
            };
            if let Some(r) = unsafe { result.as_ref() } {
                let text = unsafe { r.bestTranscription().formattedString() }.to_string();
                let done = unsafe { r.isFinal() };
                emit(&app2, MACHINE.lock().unwrap().text(run, text, done));
                if done {
                    teardown_on_main();
                }
                return;
            }
            if let Some(e) = unsafe { error.as_ref() } {
                // 216, 301, 1110: cancelled, ended, or no speech heard; not failures.
                let quiet = matches!(e.code(), 216 | 301 | 1110);
                teardown_on_main();
                let ev = if quiet { MACHINE.lock().unwrap().ended(run) } else { MACHINE.lock().unwrap().fail(run, Blocker::Audio(e.localizedDescription().to_string())) };
                emit(&app2, ev);
            }
        });
        let task = unsafe { recognizer.recognitionTaskWithRequest_resultHandler(&request, &handler) };

        unsafe { engine.prepare() };
        if let Err(e) = unsafe { engine.startAndReturnError() } {
            unsafe {
                input.removeTapOnBus(0);
                task.cancel();
            }
            return fail(&app, run, Blocker::Audio(e.localizedDescription().to_string()));
        }
        LIVE.with(|l| *l.borrow_mut() = Some(Live { run, engine, request, task, _recognizer: recognizer }));
        emit(&app, MACHINE.lock().unwrap().listening(run, &id));

        let app3 = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_secs(MAX_SECONDS));
            let app4 = app3.clone();
            let _ = app3.run_on_main_thread(move || stop_run(&app4, run));
        });
    }

    fn stop_audio(live: &Live) {
        unsafe {
            live.engine.stop();
            live.engine.inputNode().removeTapOnBus(0);
            live.request.endAudio();
        }
    }

    fn take(run: u64) -> Option<Live> {
        LIVE.with(|l| {
            let mut l = l.borrow_mut();
            if l.as_ref().is_some_and(|x| x.run == run) {
                l.take()
            } else {
                None
            }
        })
    }

    /// Framework calls happen outside the borrow: cancel and finish can call the result handler.
    fn teardown(run: u64) {
        if let Some(live) = take(run) {
            stop_audio(&live);
            unsafe { live.task.cancel() };
        }
    }

    fn stop_run<R: Runtime>(app: &AppHandle<R>, run: u64) {
        if MACHINE.lock().unwrap().run != run {
            return;
        }
        let ev = MACHINE.lock().unwrap().stop();
        emit(app, ev);
        let live = take(run);
        if let Some(live) = &live {
            stop_audio(live);
            unsafe { live.task.finish() };
        }
        if let Some(live) = live {
            LIVE.with(|l| *l.borrow_mut() = Some(live));
        }
        // The final result normally arrives within a second; cancel if it does not.
        let app2 = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_secs(3));
            let app3 = app2.clone();
            let _ = app2.run_on_main_thread(move || {
                teardown(run);
                emit(&app3, MACHINE.lock().unwrap().ended(run));
            });
        });
    }

    pub fn stop<R: Runtime>(app: AppHandle<R>) {
        let run = MACHINE.lock().unwrap().run;
        let app2 = app.clone();
        let _ = app.run_on_main_thread(move || stop_run(&app2, run));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_permission_codes() {
        assert_eq!(speech_permission(3), Permission::Granted);
        assert_eq!(speech_permission(1), Permission::Denied);
        assert_eq!(speech_permission(2), Permission::Restricted);
        assert_eq!(speech_permission(0), Permission::Undetermined);
        assert_eq!(mic_permission(0x6772_6e74), Permission::Granted);
        assert_eq!(mic_permission(0x6465_6e79), Permission::Denied);
        assert_eq!(mic_permission(0x756e_6474), Permission::Undetermined);
        assert_eq!(speech_gate(Permission::Denied), Gate::Stop(Blocker::SpeechDenied));
        assert_eq!(mic_gate(Permission::Restricted), Gate::Stop(Blocker::MicDenied));
        assert_eq!(mic_gate(Permission::Undetermined), Gate::Ask);
    }

    #[test]
    fn denied_permissions_point_to_their_settings_pane() {
        assert_eq!(Blocker::MicDenied.problem().settings, Some("microphone"));
        assert_eq!(Blocker::SpeechDenied.problem().settings, Some("speech"));
        assert_eq!(Blocker::NoOnDevice("eu-ES".into()).problem().settings, None);
        assert!(Blocker::NoOnDevice("eu-ES".into()).problem().message.contains("no envía tu voz"));
        assert!(settings_url("speech").unwrap().contains("Privacy_SpeechRecognition"));
        assert!(settings_url("x").is_none());
    }

    #[test]
    fn picks_the_system_language_then_spanish() {
        let sup: Vec<String> = ["en_US", "es_ES", "es_MX", "fr_FR"].iter().map(|s| s.to_string()).collect();
        assert_eq!(pick_locale(&["es-MX".into()], &sup), "es-MX");
        assert_eq!(pick_locale(&["es-CL".into()], &sup), "es-ES");
        assert_eq!(pick_locale(&["fr-CA".into(), "es-CL".into()], &sup), "fr-FR");
        assert_eq!(pick_locale(&["eu-ES".into()], &sup), "es-ES");
        assert_eq!(pick_locale(&[], &[]), "es-ES");
        assert_eq!(pick_locale(&["de-DE".into()], &["es_US".into(), "en_US".into()]), "es-US");
    }

    #[test]
    fn runs_one_dictation_at_a_time_and_ignores_stale_callbacks() {
        let mut m = Machine::default();
        assert_eq!(m.start(), Ok(Emit::Asking { run: 1 }));
        assert_eq!(m.start(), Err(Blocker::Busy));
        assert!(m.text(1, "x".into(), false).is_none(), "no text before listening");
        assert_eq!(m.listening(1, "es-ES"), Some(Emit::Listening { run: 1, locale: "es-ES".into() }));
        assert_eq!(m.text(1, "hola".into(), false), Some(Emit::Text { run: 1, text: "hola".into(), done: false }));
        assert!(m.stop().is_none());
        assert_eq!(m.phase, Phase::Stopping);
        assert!(m.text(1, "hola mundo".into(), true).is_some());
        assert_eq!(m.phase, Phase::Idle);
        assert!(m.ended(1).is_none(), "already finished");

        assert_eq!(m.start(), Ok(Emit::Asking { run: 2 }));
        assert!(m.text(1, "viejo".into(), true).is_none(), "late text from run 1");
        assert!(m.fail(2, Blocker::MicDenied).is_some());
        assert_eq!(m.phase, Phase::Idle);

        assert!(m.start().is_ok());
        assert_eq!(m.stop(), Some(Emit::Stopped { run: 3 }), "stop while asking ends at once");
        assert!(m.listening(3, "es-ES").is_none(), "permission granted after the stop");
    }

    #[test]
    fn events_serialise_with_a_state_tag() {
        let e = serde_json::to_value(Emit::Text { run: 2, text: "hola".into(), done: true }).unwrap();
        assert_eq!(e, serde_json::json!({ "state": "text", "run": 2, "text": "hola", "done": true }));
        let e = serde_json::to_value(Emit::Error { run: 1, problem: Blocker::MicDenied.problem() }).unwrap();
        assert_eq!(e["problem"]["settings"], "microphone");
    }
}
