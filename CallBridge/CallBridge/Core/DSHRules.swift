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

/// The Access-key pause (D-07 for the service token): paused while a half of the token is
/// missing, or while the stored secret is the one Access refused. A new secret in the
/// Keychain clears it, so a fix in Settings resumes the queue without a relaunch.
func accessKeyPaused(clientId: String?, clientSecret: String?, refusedSecret: String?) -> Bool {
    guard accessHeaders(clientId: clientId, clientSecret: clientSecret) != nil else { return true }
    guard let refused = refusedSecret else { return false }
    return refused == clientSecret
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
