import Foundation

// MARK: - Pause and Backoff

/// Why the DSH queue is paused; every recording is kept while paused.
enum DSHPauseReason: String, Equatable {
    case needsAccessKey, needsPairing, unreachable, switchOff

    /// Pauses that wait for Kiran (Access key, pairing) do not use up attempts (D-13).
    var countsAttempt: Bool {
        switch self {
        case .needsAccessKey, .needsPairing: return false
        case .unreachable, .switchOff: return true
        }
    }

    /// The menu line for this pause (D-11, D-21).
    var menuTitle: String {
        switch self {
        case .needsAccessKey: return "Access-sleutel ontbreekt of klopt niet (Instellingen)"
        case .needsPairing: return "Koppel opnieuw"
        case .unreachable: return "CallBridge-server niet bereikbaar"
        case .switchOff: return "CallBridge-server neemt nog geen opnames aan"
        }
    }
}

/// The pause an outcome causes, or nil when the outcome is final for this request.
func pauseReason(for outcome: DSHOutcome) -> DSHPauseReason? {
    switch outcome {
    case .accessMissing: return .needsAccessKey
    case .unauthorized: return .needsPairing
    case .switchOff: return .switchOff
    case .retryable: return .unreachable
    case .success, .rejected, .notFound, .conflict: return nil
    }
}

/// What Access refused, kept in memory only: the Client ID and secret that were sent, and when.
struct AccessRefusal: Equatable {
    let clientId: String?
    let clientSecret: String?
    let at: Date
}

/// After an Access refusal the same token is tried again at most this often, so a fix on the
/// server side (a missing Service Auth policy, CALLBRIDGE_ACCESS_CLIENT_ID not yet deployed)
/// resumes the queue by itself, without a relaunch.
let accessRecheckInterval: TimeInterval = 300

/// The Access-key pause (D-07 for the service token). Paused while a half of the token is
/// missing. After a refusal: a different Client ID or secret (fixed in Settings) is tried at
/// once; the same pair waits until accessRecheckInterval has passed. The menu item
/// "Nu opnieuw proberen" clears the refusal for an immediate try.
func accessKeyPaused(clientId: String?, clientSecret: String?, refusal: AccessRefusal?, now: Date) -> Bool {
    guard accessHeaders(clientId: clientId, clientSecret: clientSecret) != nil else { return true }
    guard let refusal = refusal else { return false }
    if refusal.clientId != clientId || refusal.clientSecret != clientSecret { return false }
    return now.timeIntervalSince(refusal.at) < accessRecheckInterval
}

/// The Access key a notification was shown for, kept in memory only (never logged).
struct AccessKeyPair: Equatable {
    let clientId: String?
    let clientSecret: String?
}

/// D-23 for the Access key: one "vul de Access-sleutel in" notification per key pair. The
/// pause lifts briefly every accessRecheckInterval to try the same pair again; a refusal of
/// that same pair must not notify again. A different pair (fixed in Settings) does.
func shouldNotifyAccessPause(current: AccessKeyPair, lastNotified: AccessKeyPair?) -> Bool {
    current != lastNotified
}

/// Wait before the next try (D-13): 5 s, 30 s, then 5 minutes for every later attempt.
func dshBackoffDelay(attempt: Int) -> TimeInterval {
    switch attempt {
    case ...1: return 5
    case 2: return 30
    default: return 300
    }
}

// MARK: - Preflight

/// The upload limit, 95 x 10^6 bytes, below the Worker's 95 MiB; its own message reads "95,0 MB".
let dshMaxUploadBytes: Int64 = 95_000_000

enum DSHPreflight: Equatable {
    case ok(mime: String)
    case rejected(String)
}

/// Checks a recording before it leaves the Mac: type (D-15), size (Pitfall 8), empty
/// file, and a target the Worker can match (D-25).
func dshPreflight(path: String, sizeBytes: Int64, phoneNumber: String, salesforceID: String?) -> DSHPreflight {
    guard let mime = dshMimeType(forExtension: (path as NSString).pathExtension) else {
        return .rejected("Bestandstype niet ondersteund door de CallBridge-server")
    }
    if sizeBytes <= 0 {
        return .rejected("Opname is leeg of niet leesbaar")
    }
    if sizeBytes > dshMaxUploadBytes {
        return .rejected(dshTooLargeMessage)
    }
    let phone = phoneNumber.trimmingCharacters(in: .whitespacesAndNewlines)
    let sfID = (salesforceID ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    if phone.isEmpty && sfID.isEmpty {
        return .rejected("Kies eerst een contact")
    }
    return .ok(mime: mime)
}
