// Assertions for CallBridge/CallBridge/Core/DSHRules.swift: pause, backoff, preflight.
// Run via scripts/test-core.sh.
import Foundation

var failures = 0
func check(_ cond: Bool, _ name: String) {
    if cond { print("ok   \(name)") } else { print("FAIL \(name)"); failures += 1 }
}

// Pause reasons
check(pauseReason(for: .accessMissing) == .needsAccessKey, "accessMissing -> needsAccessKey")
check(pauseReason(for: .unauthorized) == .needsPairing, "unauthorized -> needsPairing")
check(pauseReason(for: .switchOff) == .switchOff, "switchOff -> switchOff")
check(pauseReason(for: .retryable("x")) == .unreachable, "retryable -> unreachable")
check(pauseReason(for: .success(Data())) == nil, "success -> no pause")
check(pauseReason(for: .rejected(code: "bad_type", message: "m")) == nil, "rejected -> no pause")
check(pauseReason(for: .notFound) == nil && pauseReason(for: .conflict) == nil, "notFound and conflict -> no pause")

// Attempts (D-13)
check(!DSHPauseReason.needsAccessKey.countsAttempt, "needsAccessKey does not count an attempt")
check(!DSHPauseReason.needsPairing.countsAttempt, "needsPairing does not count an attempt")
check(DSHPauseReason.unreachable.countsAttempt, "unreachable counts an attempt")
check(DSHPauseReason.switchOff.countsAttempt, "switchOff counts an attempt")

// Menu titles
check(DSHPauseReason.needsAccessKey.menuTitle == "Access-sleutel ontbreekt of klopt niet (Instellingen)", "menu needsAccessKey")
check(DSHPauseReason.needsPairing.menuTitle == "Koppel opnieuw", "menu needsPairing")
check(DSHPauseReason.unreachable.menuTitle == "CallBridge-server niet bereikbaar", "menu unreachable")
check(DSHPauseReason.switchOff.menuTitle == "CallBridge-server neemt nog geen opnames aan", "menu switchOff")

// Backoff
check(dshBackoffDelay(attempt: 1) == 5, "attempt 1 -> 5 s")
check(dshBackoffDelay(attempt: 2) == 30, "attempt 2 -> 30 s")
check(dshBackoffDelay(attempt: 3) == 300, "attempt 3 -> 300 s")
check(dshBackoffDelay(attempt: 9) == 300, "attempt 9 -> 300 s")
check(dshBackoffDelay(attempt: 0) == 5, "attempt 0 -> 5 s")

// Preflight (D-15, D-25, Pitfall 8)
check(dshPreflight(path: "/x/a.mp3", sizeBytes: 1_000, phoneNumber: "+31612345678", salesforceID: nil) == .ok(mime: "audio/mpeg"), "mp3 with phone -> ok audio/mpeg")
check(dshPreflight(path: "/x/a.aiff", sizeBytes: 1_000, phoneNumber: "1", salesforceID: nil) == .rejected("Bestandstype niet ondersteund door de CallBridge-server"), "aiff -> unsupported type")
check(dshPreflight(path: "/x/a.caf", sizeBytes: 1_000, phoneNumber: "1", salesforceID: nil) == .rejected("Bestandstype niet ondersteund door de CallBridge-server"), "caf -> unsupported type")
if case .rejected(let m) = dshPreflight(path: "/x/a.m4a", sizeBytes: 95_000_001, phoneNumber: "1", salesforceID: nil) {
    check(m.contains("95 MB"), "95_000_001 bytes -> too large, message names 95 MB")
} else {
    check(false, "95_000_001 bytes -> too large, message names 95 MB")
}
check(dshPreflight(path: "/x/a.m4a", sizeBytes: dshMaxUploadBytes, phoneNumber: "1", salesforceID: nil) == .ok(mime: "audio/mp4"), "exactly 95_000_000 bytes -> ok")
check(dshPreflight(path: "/x/a.m4a", sizeBytes: 0, phoneNumber: "1", salesforceID: nil) == .rejected("Opname is leeg of niet leesbaar"), "0 bytes -> empty")
check(dshPreflight(path: "/x/a.m4a", sizeBytes: 1_000, phoneNumber: "", salesforceID: nil) == .rejected("Kies eerst een contact"), "no phone and no salesforce id -> pick a contact")
check(dshPreflight(path: "/x/a.m4a", sizeBytes: 1_000, phoneNumber: "", salesforceID: "003000000000001") == .ok(mime: "audio/mp4"), "no phone with salesforce id -> ok")

print(failures == 0 ? "ALL PASSED" : "\(failures) FAILED")
exit(failures == 0 ? 0 : 1)
