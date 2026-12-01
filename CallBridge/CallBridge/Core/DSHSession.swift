import Foundation

// MARK: - DSH Session Rules

/// D-09, D-10, D-12: the route a session takes when it leaves awaitingDecision.
/// A session the Worker already accepted stays on the DSH route whatever the toggle says,
/// so a toggle flip never sends it through the local pipeline for a second call Task.
/// Otherwise the "Transcriberen via DSH" toggle decides at send time; there is no
/// automatic switching on Worker health.
func chooseRoute(for record: SessionRecord, dshEnabled: Bool) -> SessionRoute {
    if record.dshAccepted { return .dsh }
    return dshEnabled ? .dsh : .local
}

/// True when the string is present and not empty.
private func hasValue(_ s: String?) -> Bool {
    guard let s = s else { return false }
    return !s.isEmpty
}

/// D-16: maps a Worker status answer onto a local stage. nil means "no change, keep polling".
/// A "done" without a task id maps to awaitingAccount: nothing was logged yet, so there is
/// nothing to delete. A "duplicate" without a task id stays polled (D-16b).
func stageForCockpit(status: String, step: String?, taskId: String?) -> SessionStage? {
    switch status {
    case "uploading": return .uploading
    case "transcribing", "summarizing": return .transcribing
    case "writing": return .logging
    case "done": return hasValue(taskId) ? .done : .awaitingAccount
    case "failed": return .failed
    case "duplicate": return hasValue(taskId) ? .done : nil
    default: return nil
    }
}

/// D-19, TRX-06: the recording may go to the Trash only once the Worker reports the call
/// logged, that is status done or duplicate with a non-empty task id.
func shouldTrashRecording(status: String, taskId: String?) -> Bool {
    (status == "done" || status == "duplicate") && hasValue(taskId)
}

/// D-26: a test route reports done with a fake 00T_TEST task id and writes nothing to
/// Salesforce, so a recording used for a test run is never moved to the Trash.
func keepsRecordingWhenDone(dshTest: Bool) -> Bool { dshTest }

/// D-16: the Dutch menu label for a Worker status and step. Unknown input reads "Bezig".
func cockpitStepLabel(status: String, step: String?) -> String {
    if step == "waiting_for_account" { return "Wacht op account" }
    if step == "dry_run" { return "Klaar als proef (niets in Salesforce)" }
    switch status {
    case "uploading": return "Uploaden"
    case "transcribing": return "Transcriberen"
    case "summarizing": return "Samenvatten"
    case "writing": return "Salesforce bijwerken"
    default: return "Bezig"
    }
}

// MARK: - 404 While Polling

/// What the poller does when the server answers 404 for a session it had accepted (D-17b).
enum NotFoundAction: Equatable {
    /// Upload again with the same client_ref: nothing can have reached Salesforce yet.
    case reupload
    /// Stop and ask Kiran: the server may have written a call Task the app never heard
    /// about. An automatic re-upload could log the call a second time.
    case holdForCheck
}

/// D-17b, narrowed in 3.0.1 so a call is never logged twice. The Worker keeps its own
/// sessions in D1, so a 404 for an accepted session in practice means a session the DSH
/// cockpit had accepted before it stopped on 29-11. The app only knows the cockpit's last
/// answer it polled: the cockpit may have written the Task after that (in the seconds before
/// it stopped, or after Kiran linked an account in Transcriberen). So only a session the
/// server had not even sent on yet (.uploading) is re-uploaded by itself. Every later stage
/// is held: the session fails with a message to check Salesforce first, and Kiran's manual
/// "Opnieuw proberen" then re-uploads it (DSHQueue.reupload).
func actionAfterNotFound(stage: SessionStage) -> NotFoundAction {
    stage == .uploading ? .reupload : .holdForCheck
}

/// Shown for .holdForCheck; the recording stays.
let notFoundHeldMessage = "De server kent dit gesprek niet (meer); het kan al in Salesforce staan. Kijk eerst in Salesforce of de call er al is; zo niet, kies Opnieuw proberen."

// MARK: - DSH Poll Interval

/// D-18: poll interval while an accepted DSH session is uploading, transcribing or logging.
let dshFastPollInterval: TimeInterval = 15
/// D-18: poll interval when the only accepted DSH sessions left wait for an account.
let dshSlowPollInterval: TimeInterval = 300

/// D-18: how often the DSH queue polls the Worker, or nil when no accepted DSH session
/// needs polling. Unaccepted sessions are handled by the upload queue, not the poller.
func dshPollInterval(_ records: [SessionRecord]) -> TimeInterval? {
    let accepted = records.filter { $0.route == .dsh && $0.dshAccepted }
    if accepted.contains(where: { [SessionStage.uploading, .transcribing, .logging].contains($0.stage) }) {
        return dshFastPollInterval
    }
    if accepted.contains(where: { $0.stage == .awaitingAccount }) { return dshSlowPollInterval }
    return nil
}

// MARK: - DSH Pending Work

/// D-10, D-21, D-23: true when at least one route dsh session still waits on the Worker,
/// that is stage uploading, transcribing, logging or awaitingAccount, accepted or not.
/// The DSH pause state (menu status line, pause notification) exists only while this is
/// true, so an unpaired Mac with the toggle off never shows "Koppel opnieuw".
func hasPendingDSHWork(_ records: [SessionRecord]) -> Bool {
    let waiting: Set<SessionStage> = [.uploading, .transcribing, .logging, .awaitingAccount]
    return records.contains { $0.route == .dsh && waiting.contains($0.stage) }
}

// MARK: - DSH Settings

/// UserDefaults key of the "Verwerken via de CallBridge-server" toggle (default on). A new key
/// on purpose: the old "dshEnabled" belonged to the cockpit route (3.0.0-beta.1), and a Mac that switched
/// it off to keep calls out of the stopped Worker must start on the Worker route again.
let dshEnabledDefaultsKey = "workerRouteEnabled"
/// D-26: hidden debug setting that sends sessions to the Worker test routes.
let dshUseTestRoutesDefaultsKey = "dshUseTestRoutes"
/// D-26: hidden debug setting naming the Worker test scenario to run.
let dshTestScenarioDefaultsKey = "dshTestScenario"

/// The "Verwerken via de CallBridge-server" toggle; true when the key was never set.
func readDSHEnabled(_ defaults: UserDefaults) -> Bool {
    guard defaults.object(forKey: dshEnabledDefaultsKey) != nil else { return true }
    return defaults.bool(forKey: dshEnabledDefaultsKey)
}

/// D-08: the Keychain keys the credential gate requires. With the Worker route on,
/// transcription and summary run in the Worker, so the AssemblyAI and Gemini keys are not
/// needed. The Access service token is not part of the gate: without it the queue pauses
/// and keeps every recording.
func requiredCredentialKeys(dshEnabled: Bool) -> [String] {
    let salesforce = ["SF_USERNAME", "SF_PASSWORD", "SF_SECURITY_TOKEN", "SF_DOMAIN"]
    return dshEnabled ? salesforce : ["ASSEMBLYAI_API_KEY", "GEMINI_API_KEY"] + salesforce
}
