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
let t0 = Date(timeIntervalSince1970: 1_800_000_000)
let refused = AccessRefusal(clientId: "id", clientSecret: "a", at: t0)
check(accessKeyPaused(clientId: nil, clientSecret: nil, refusal: nil, now: t0), "no token -> paused")
check(accessKeyPaused(clientId: "id", clientSecret: nil, refusal: nil, now: t0), "half a token -> paused")
check(!accessKeyPaused(clientId: "id", clientSecret: "a", refusal: nil, now: t0), "a token, nothing refused -> not paused")
check(accessKeyPaused(clientId: "id", clientSecret: "a", refusal: refused, now: t0.addingTimeInterval(60)), "the refused pair again within 5 min -> still paused")
check(!accessKeyPaused(clientId: "id", clientSecret: "b", refusal: refused, now: t0.addingTimeInterval(60)), "a new secret -> tried at once")
check(!accessKeyPaused(clientId: "id-fixed", clientSecret: "a", refusal: refused, now: t0.addingTimeInterval(60)), "only the Client ID corrected (same secret) -> tried at once")
check(!accessKeyPaused(clientId: "id", clientSecret: "a", refusal: refused, now: t0.addingTimeInterval(accessRecheckInterval)), "the same pair after 5 min -> tried again (a fix on the server side resumes by itself)")
check(accessRecheckInterval == 300, "recheck interval is 5 minutes")
check(accessKeyPaused(clientId: "id", clientSecret: nil, refusal: refused, now: t0.addingTimeInterval(9999)), "half a token stays paused, whatever the time")

// One Access-key notification per key pair, not one per 5-minute recheck.
let pairA = AccessKeyPair(clientId: "id", clientSecret: "a")
check(shouldNotifyAccessPause(current: pairA, lastNotified: nil), "first refusal -> notify")
check(!shouldNotifyAccessPause(current: pairA, lastNotified: pairA), "the same pair refused again after the recheck -> no second notification")
check(shouldNotifyAccessPause(current: AccessKeyPair(clientId: "id", clientSecret: "b"), lastNotified: pairA), "a new secret refused -> notify again")
check(shouldNotifyAccessPause(current: AccessKeyPair(clientId: "id2", clientSecret: "a"), lastNotified: pairA), "a new Client ID refused -> notify again")
check(shouldNotifyAccessPause(current: AccessKeyPair(clientId: nil, clientSecret: nil), lastNotified: pairA), "key removed -> notify")

// 404 while polling: only a session not yet sent on is re-uploaded; later stages may already
// have a Task in Salesforce (old cockpit sessions), so they wait for a check.
check(actionAfterNotFound(stage: .uploading) == .reupload, "404 in uploading -> re-upload (nothing can be written yet)")
check(actionAfterNotFound(stage: .logging) == .holdForCheck, "404 in logging -> hold for a check, never a second Task")
check(actionAfterNotFound(stage: .transcribing) == .holdForCheck, "404 in transcribing -> hold (the cockpit may have written after the last poll)")
check(actionAfterNotFound(stage: .awaitingAccount) == .holdForCheck, "404 while waiting for an account -> hold (an account may have been linked in the cockpit)")
check(notFoundHeldMessage.contains("Salesforce") && notFoundHeldMessage.contains("Opnieuw proberen"), "the held session tells Kiran to check Salesforce first")
check(canTransition(from: .logging, to: .failed) && canTransition(from: .transcribing, to: .failed) && canTransition(from: .awaitingAccount, to: .failed), "every held stage may move to failed")

// One route since 3.0.1: the Worker. No toggle, no AI keys in the credential gate.
func localCall(_ stage: SessionStage) -> SessionRecord {
    var r = SessionRecord(source: .call, phoneNumber: "+31612345678", now: Date())
    r.stage = stage
    r.route = .local
    r.audioPath = "/rec/a.mp3"
    return r
}
check(chooseRoute(for: localCall(.awaitingDecision)) == .dsh, "every new session goes to the Worker")
check(!requiredCredentialKeys().contains("ASSEMBLYAI_API_KEY") && !requiredCredentialKeys().contains("GEMINI_API_KEY"), "no AI keys in the credential gate")

// A local call of an older build that did not finish is held, never resent by itself.
check(resumeAction(for: localCall(.transcribing), now: Date()) == .resendProcess, "an unfinished local call resumes as resendProcess")
// "Opnieuw proberen" on an old local call: the backend ledger decides first.
check(legacyRetryDecision(ledgerStage: "done", step: "done", taskID: "00T000000000001AAA", alreadyHeld: false) == .alreadyLogged(taskID: "00T000000000001AAA"), "ledger has the Task -> already logged, never sent again")
check(legacyRetryDecision(ledgerStage: "failed", step: "saving_to_salesforce", taskID: "00T000000000001AAA", alreadyHeld: true) == .alreadyLogged(taskID: "00T000000000001AAA"), "a Task id wins even after Kiran's confirmation")
check(legacyRetryDecision(ledgerStage: "unknown", step: nil, taskID: nil, alreadyHeld: false) == .sendToWorker, "the ledger never saw it -> nothing written, send to the Worker")
check(legacyRetryDecision(ledgerStage: "failed", step: "transcribing", taskID: nil, alreadyHeld: false) == .hold(legacyRetryCheckMessage), "a failed old call -> held once with the check-Salesforce message")
check(legacyRetryDecision(ledgerStage: "failed", step: "saving_to_salesforce", taskID: nil, alreadyHeld: false) == .hold(legacyRetryCheckMessage), "failed during the Salesforce step -> held")
check(legacyRetryDecision(ledgerStage: "processing", step: "transcribing", taskID: nil, alreadyHeld: false) == .hold(legacyRetryCheckMessage), "still processing -> held")
check(legacyRetryDecision(ledgerStage: "failed", step: "transcribing", taskID: nil, alreadyHeld: true) == .sendToWorker, "retry after the check message -> Kiran's confirmation, send")
check(legacyRetryDecision(ledgerStage: nil, step: nil, taskID: nil, alreadyHeld: true) == .hold(legacyRetryBackendDownMessage), "backend not answering -> held, even after a confirmation")
check(canTransition(from: .failed, to: .done), "an already-logged old call may move from failed to done")

// Before an old local call goes to the Worker, Kiran confirms he checked Salesforce: the ledger
// says "unknown" also for an entry pruned after 30 days or kept in the dry-run namespace.
check(legacyRetryNeedsConfirmation(legacyRetryDecision(ledgerStage: "unknown", step: nil, taskID: nil, alreadyHeld: false)), "ledger unknown on the first retry -> ask first")
check(legacyRetryNeedsConfirmation(legacyRetryDecision(ledgerStage: "failed", step: "transcribing", taskID: nil, alreadyHeld: true)), "send after the check message -> ask too")
check(!legacyRetryNeedsConfirmation(.alreadyLogged(taskID: "00T000000000001AAA")), "already logged -> no question, nothing is sent")
check(!legacyRetryNeedsConfirmation(.hold(legacyRetryCheckMessage)), "held -> no question, nothing is sent")
check(legacyRetryConfirmText.contains("Salesforce") && legacyRetryConfirmButton == "Versturen", "the question names Salesforce and the send button")

// Held sessions are never pruned: they stay with their recording until Kiran deletes them.
let week: TimeInterval = 7 * 24 * 3600
var held = localCall(.failed)
held.heldForCheck = true
held.updatedAt = Date().addingTimeInterval(-(week * 4))
var plainFailed = localCall(.failed)
plainFailed.updatedAt = Date().addingTimeInterval(-(week * 4))
check(sessionsToPrune([held], now: Date()).isEmpty, "a held session 4 weeks old is not pruned")
check(sessionsToPrune([plainFailed], now: Date()).count == 1, "an ordinary failed session 4 weeks old is still pruned")
let oldJSON = """
{"id":"6F1B3C2A-1111-4222-8333-944455556666","stage":"failed","source":"call","phoneNumber":"1","attempts":0,"createdAt":0,"updatedAt":0}
"""
let decoded = try? JSONDecoder().decode(SessionRecord.self, from: Data(oldJSON.utf8))
check(decoded != nil && decoded?.heldForCheck == false, "a record saved before 3.0.1 decodes with heldForCheck false")
check(legacyLocalHeldMessage.contains("Salesforce") && legacyLocalHeldMessage.contains("Opnieuw proberen"), "the held call tells Kiran to check Salesforce first")
check(cockpitStepLabel(status: "done", step: "dry_run") == "Klaar als proef (niets in Salesforce)", "menu label for a dry-run call")

print(failures == 0 ? "ALL PASSED" : "\(failures) FAILED")
exit(failures == 0 ? 0 : 1)
