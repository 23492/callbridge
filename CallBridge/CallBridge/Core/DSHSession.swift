import Foundation

// MARK: - DSH Session Rules

/// D-09: the route a session takes when it leaves awaitingDecision. Since 3.0.1 there is one
/// route: the CallBridge-Worker. The local AssemblyAI/Gemini pipeline is gone (Kiran,
/// 2026-12-01); SessionRoute.local only remains to decode sessions saved by older builds.
func chooseRoute(for record: SessionRecord) -> SessionRoute {
    .dsh
}

/// A call session of an older build that went through the removed local pipeline and did not
/// finish. It is never resent by itself: the old pipeline may have written its Task before it
/// stopped. It fails with this message, and Kiran's "Opnieuw proberen" sends it to the Worker.
let legacyLocalHeldMessage = "Dit gesprek liep via de oude lokale verwerking, die er niet meer is. Kijk eerst in Salesforce of de call er al staat; zo niet, kies Opnieuw proberen (gaat via de CallBridge-server)."

/// True for a session that the launch resume must hold instead of resending: a local call
/// (not an NNO, which the backend still logs) that had not finished.
func holdsLegacyLocalCall(_ action: ResumeAction) -> Bool {
    action == .resendProcess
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

/// D-26: hidden debug setting that sends sessions to the Worker test routes.
let dshUseTestRoutesDefaultsKey = "dshUseTestRoutes"
/// D-26: hidden debug setting naming the Worker test scenario to run.
let dshTestScenarioDefaultsKey = "dshTestScenario"

/// D-08: the Keychain keys the credential gate requires: the four Salesforce keys the local
/// backend uses for contact search, NNO and the recent calls. Transcription and summary run
/// in the Worker, so there are no AssemblyAI or Gemini keys any more. The Access service token
/// is not part of the gate: without it the queue pauses and keeps every recording.
func requiredCredentialKeys() -> [String] {
    ["SF_USERNAME", "SF_PASSWORD", "SF_SECURITY_TOKEN", "SF_DOMAIN"]
}
