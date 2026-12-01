// Assertions for the route to the CallBridge-Worker (fase 3): the base URL, the Access service
// token, and the pause on an Access refusal. Run via scripts/test-core.sh.
// On v3.0.0-beta.1 this file does not compile (workerHost, accessHeaders, accessKeyPaused,
// workerCallPageURL and DSHPauseReason.needsAccessKey do not exist) and the base URL
// assertions fail (dshAPIBase pointed at dsh2.knoppsmart.com/cockpit/...).
import Foundation

var failures = 0
func check(_ cond: Bool, _ name: String) {
    if cond { print("ok   \(name)") } else { print("FAIL \(name)"); failures += 1 }
}

// Base URL: the Worker host, the callbridge/v1 path, nothing of the cockpit.
check(workerHost == "https://callbridge.knoppsmart.com", "worker host")
check(dshAPIBase == "https://callbridge.knoppsmart.com/api/callbridge/v1/", "API base is the Worker's callbridge/v1 path")
check(dshAccessApp == "https://callbridge.knoppsmart.com", "the Access application is the Worker host")
check(!dshAPIBase.contains("dsh2") && !dshAPIBase.contains("cockpit"), "no dsh2 or cockpit in the API base")
check(URL(string: dshAPIBase + dshRoutePath(.upload, test: false))?.absoluteString == "https://callbridge.knoppsmart.com/api/callbridge/v1/calls", "upload URL")
check(URL(string: dshAPIBase + dshRoutePath(.call("abc"), test: true))?.absoluteString == "https://callbridge.knoppsmart.com/api/callbridge/v1/test/calls/abc", "test call URL")
check(workerCallPageURL(clientRef: "6F1B3C2A-1111") == "https://callbridge.knoppsmart.com/#/call/6F1B3C2A-1111", "status page link for Wacht op account")

// Access service token headers.
check(accessHeaders(clientId: "id.access", clientSecret: "s3cr3t") == ["CF-Access-Client-Id": "id.access", "CF-Access-Client-Secret": "s3cr3t"], "both halves -> the two CF-Access headers")
check(accessHeaders(clientId: " id.access\n", clientSecret: " s3cr3t ") == ["CF-Access-Client-Id": "id.access", "CF-Access-Client-Secret": "s3cr3t"], "whitespace is trimmed")
check(accessHeaders(clientId: nil, clientSecret: "s") == nil, "no id -> nil")
check(accessHeaders(clientId: "id", clientSecret: "  ") == nil, "blank secret -> nil")
check(accessClientIdKey == "CF_ACCESS_CLIENT_ID" && accessClientSecretKey == "CF_ACCESS_CLIENT_SECRET", "Keychain keys")

// An Access refusal by the Worker (403 JSON with WWW-Authenticate: Cloudflare-Access, see
// worker/src/calls.js ACCESS_CHALLENGE) and by the Access edge pauses the queue on the Access key.
let workerRefusal = Data("{\"ok\":false,\"error\":{\"code\":\"forbidden\",\"message\":\"Geen toegang\"},\"at\":\"x\"}".utf8)
let outcome = classifyDSHResponse(status: 403, contentType: "application/json; charset=utf-8", location: nil,
                                  wwwAuthenticate: "Cloudflare-Access realm=\"callbridge\"", body: workerRefusal)
check(outcome == .accessMissing, "Worker 403 with the Access challenge -> accessMissing")
check(pauseReason(for: outcome) == .needsAccessKey, "accessMissing -> pause needsAccessKey")
check(pauseReason(for: classifyDSHResponse(status: 302, contentType: nil, location: "https://knoppsmart.cloudflareaccess.com/cdn-cgi/access/login/callbridge.knoppsmart.com", wwwAuthenticate: nil, body: nil)) == .needsAccessKey, "Access edge redirect -> pause needsAccessKey")
// The Worker's own client-token refusal stays a pairing pause, not an Access pause.
let unpaired = Data("{\"ok\":false,\"error\":{\"code\":\"unauthorized\",\"message\":\"Koppel opnieuw\"},\"at\":\"x\"}".utf8)
check(pauseReason(for: classifyDSHResponse(status: 401, contentType: "application/json", location: nil, wwwAuthenticate: nil, body: unpaired)) == .needsPairing, "401 unauthorized -> needsPairing")
check(!DSHPauseReason.needsAccessKey.countsAttempt, "the Access-key pause counts no attempt")
check(DSHPauseReason.needsAccessKey.menuTitle == "Access-sleutel ontbreekt of klopt niet (Instellingen)", "menu line for the Access-key pause")

// When the pause holds and when it clears (Settings saves a new secret).
check(accessKeyPaused(clientId: nil, clientSecret: nil, refusedSecret: nil), "no token -> paused")
check(accessKeyPaused(clientId: "id", clientSecret: nil, refusedSecret: nil), "half a token -> paused")
check(!accessKeyPaused(clientId: "id", clientSecret: "a", refusedSecret: nil), "a token, nothing refused -> not paused")
check(accessKeyPaused(clientId: "id", clientSecret: "a", refusedSecret: "a"), "the refused secret again -> still paused")
check(!accessKeyPaused(clientId: "id", clientSecret: "b", refusedSecret: "a"), "a new secret -> pause clears")

// The toggle: a new key, so a Mac that switched the cockpit route off starts on the Worker route.
check(dshEnabledDefaultsKey == "workerRouteEnabled", "toggle key is new")
let suiteName = "callbridge-worker-tests-\(UUID().uuidString)"
if let suite = UserDefaults(suiteName: suiteName) {
    suite.set(false, forKey: "dshEnabled")
    check(readDSHEnabled(suite) == true, "the old cockpit toggle off does not switch the Worker route off")
    suite.removePersistentDomain(forName: suiteName)
} else {
    check(false, "UserDefaults(suiteName:) returned nil")
}
check(cockpitStepLabel(status: "done", step: "dry_run") == "Klaar als proef (niets in Salesforce)", "menu label for a dry-run call")

print(failures == 0 ? "ALL PASSED" : "\(failures) FAILED")
exit(failures == 0 ? 0 : 1)
