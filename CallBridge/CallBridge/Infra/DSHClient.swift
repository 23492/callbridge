import Foundation
#if canImport(FoundationNetworking)
// Linux keeps URLSession in FoundationNetworking; macOS has it in Foundation.
import FoundationNetworking
#endif

// MARK: - DSH Client

/// Refuses every redirect, so the Authorization and CF-Access-Client-* headers never
/// follow a 302 to cloudflareaccess.com (T-03-08). The 3xx itself reaches
/// classifyDSHResponse, which reads it as "Access missing".
final class NoRedirectDelegate: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

/// Foundation-only HTTP client for the CallBridge-Worker's `callbridge/v1` routes and their
/// `test/` twins (D-01). Every answer becomes a DSHOutcome through classifyDSHResponse.
/// Cloudflare Access is passed with a service token: `accessCredentials` returns the
/// CF-Access-Client-Id/-Secret headers (from the Keychain) or nil, and nil sends nothing and
/// answers .accessMissing, so the queue pauses on "Access-sleutel".
/// Completions run off the main queue; callers hop to main themselves.
final class DSHClient {
    private let accessCredentials: () -> [String: String]?
    private let apiBase: String
    private let session: URLSession

    init(accessCredentials: @escaping () -> [String: String]?, apiBase: String = dshAPIBase) {
        self.accessCredentials = accessCredentials
        self.apiBase = apiBase
        // One ephemeral session: no cookies sent or stored, no URL cache (D-03). Long
        // timeouts because a two-hour call is close to 95 MB on a slow uplink (D-02).
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieAcceptPolicy = .never
        config.httpCookieStorage = nil
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.timeoutIntervalForRequest = 600
        config.timeoutIntervalForResource = 1800
        self.session = URLSession(configuration: config, delegate: NoRedirectDelegate(), delegateQueue: nil)
    }

    // MARK: - Routes

    /// GET test/echo: which credentials and headers reached the Worker (D-26).
    func echo(clientToken: String, completion: @escaping (DSHOutcome) -> Void) {
        perform(.echo, test: true, method: "GET", clientToken: clientToken,
                configure: { _ in },
                send: { request, handler in self.session.dataTask(with: request, completionHandler: handler) },
                completion: completion)
    }

    /// POST pair with the one-time code from the Worker's status page. The only route without the
    /// client token (D-06). Neither the code nor the answer body is ever logged; a
    /// `.success` body holds the client token for the Keychain.
    func pair(code: String, completion: @escaping (DSHOutcome) -> Void) {
        guard let body = try? JSONSerialization.data(withJSONObject: ["code": code]) else {
            completion(.rejected(code: "bad_request", message: "Ongeldige koppelcode"))
            return
        }
        perform(.pair, test: false, method: "POST", clientToken: nil,
                configure: { request in
                    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
                },
                send: { request, handler in self.session.uploadTask(with: request, from: body, completionHandler: handler) },
                completion: completion)
    }

    /// GET health or test/health.
    func health(clientToken: String, test: Bool, completion: @escaping (DSHOutcome) -> Void) {
        perform(.health, test: test, method: "GET", clientToken: clientToken,
                configure: { _ in },
                send: { request, handler in self.session.dataTask(with: request, completionHandler: handler) },
                completion: completion)
    }

    /// POST calls or test/calls. The body is written to a 0600 temp file and sent with
    /// uploadTask(fromFile:), so the recording is never held in memory (D-02). The temp
    /// file is removed when the answer arrives and on a writer error.
    func upload(clientToken: String, test: Bool, fields: [(String, String)], audioPath: String, mime: String,
                completion: @escaping (DSHOutcome) -> Void) {
        DispatchQueue.global(qos: .utility).async {
            let boundary = "CallBridge-" + UUID().uuidString
            let bodyURL = URL(fileURLWithPath: NSTemporaryDirectory())
                .appendingPathComponent("callbridge-dsh-\(UUID().uuidString).multipart")
            do {
                _ = try writeMultipartBody(fields: fields, audioPath: audioPath, mime: mime,
                                           boundary: boundary, to: bodyURL)
            } catch {
                try? FileManager.default.removeItem(at: bodyURL)
                debugLog("DSHClient: upload -> body not written, rejected(unreadable)")
                completion(.rejected(code: "unreadable", message: "Opname is leeg of niet leesbaar"))
                return
            }
            self.perform(.upload, test: test, method: "POST", clientToken: clientToken,
                         configure: { request in
                             request.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
                         },
                         send: { request, handler in
                             self.session.uploadTask(with: request, fromFile: bodyURL) { data, response, error in
                                 try? FileManager.default.removeItem(at: bodyURL)
                                 handler(data, response, error)
                             }
                         },
                         completion: { outcome in
                             // Also covers the paths where no request was sent (no token, no Access key).
                             try? FileManager.default.removeItem(at: bodyURL)
                             completion(outcome)
                         })
        }
    }

    /// GET calls/<client_ref> or its test twin.
    func call(clientRef: String, clientToken: String, test: Bool, completion: @escaping (DSHOutcome) -> Void) {
        perform(.call(clientRef), test: test, method: "GET", clientToken: clientToken,
                configure: { _ in },
                send: { request, handler in self.session.dataTask(with: request, completionHandler: handler) },
                completion: completion)
    }

    /// POST calls/<client_ref>/retry with an empty body; only a failed record accepts it.
    func retry(clientRef: String, clientToken: String, test: Bool, completion: @escaping (DSHOutcome) -> Void) {
        perform(.retry(clientRef), test: test, method: "POST", clientToken: clientToken,
                configure: { _ in },
                send: { request, handler in self.session.uploadTask(with: request, from: Data(), completionHandler: handler) },
                completion: completion)
    }

    /// Deletes body files left by a crash or a kill mid-upload: callbridge-dsh-*.multipart
    /// in NSTemporaryDirectory() older than one hour (T-03-11). Called on launch.
    static func sweepStaleBodies() {
        let fm = FileManager.default
        let dir = URL(fileURLWithPath: NSTemporaryDirectory())
        guard let names = try? fm.contentsOfDirectory(atPath: dir.path) else { return }
        let cutoff = Date().addingTimeInterval(-3600)
        var removed = 0
        for name in names where name.hasPrefix("callbridge-dsh-") && name.hasSuffix(".multipart") {
            let url = dir.appendingPathComponent(name)
            guard let modified = (try? fm.attributesOfItem(atPath: url.path))?[.modificationDate] as? Date,
                  modified < cutoff else { continue }
            if (try? fm.removeItem(at: url)) != nil { removed += 1 }
        }
        if removed > 0 { debugLog("DSHClient: swept \(removed) stale upload bodies") }
    }

    // MARK: - Request Path

    /// The one request path: Access service token, headers, send, classify. The URL is
    /// apiBase + dshRoutePath with no query string; no Origin and no Cookie header is
    /// ever set (D-03). The Bearer header is set only when a client token is given.
    private func perform(_ route: DSHRoute, test: Bool, method: String, clientToken: String?,
                         configure: @escaping (inout URLRequest) -> Void,
                         send: @escaping (URLRequest, @escaping (Data?, URLResponse?, Error?) -> Void) -> URLSessionTask,
                         completion: @escaping (DSHOutcome) -> Void) {
        let name = DSHClient.routeName(route)
        // Off the caller's queue: the Keychain read behind accessCredentials can block.
        DispatchQueue.global(qos: .utility).async {
            guard let access = self.accessCredentials() else {
                debugLog("DSHClient: \(name) -> no request, Access key missing")
                completion(.accessMissing)
                return
            }
            guard let url = URL(string: self.apiBase + dshRoutePath(route, test: test)) else {
                completion(.rejected(code: "bad_request", message: "Ongeldig serveradres"))
                return
            }
            var request = URLRequest(url: url)
            request.httpMethod = method
            request.httpShouldHandleCookies = false
            for (field, value) in access { request.setValue(value, forHTTPHeaderField: field) }
            request.setValue("application/json", forHTTPHeaderField: "Accept")
            if let clientToken = clientToken {
                request.setValue("Bearer " + clientToken, forHTTPHeaderField: "Authorization")
            }
            configure(&request)

            let task = send(request) { data, response, error in
                let http = response as? HTTPURLResponse
                // A transport error (also mid-body) is "not reachable", whatever arrived.
                let status: Int? = error == nil ? http?.statusCode : nil
                let outcome = classifyDSHResponse(
                    status: status,
                    contentType: http?.value(forHTTPHeaderField: "Content-Type"),
                    location: http?.value(forHTTPHeaderField: "Location"),
                    wwwAuthenticate: http?.value(forHTTPHeaderField: "WWW-Authenticate"),
                    body: data)
                debugLog("DSHClient: \(name) -> HTTP \(status.map(String.init) ?? "none") \(DSHClient.caseName(outcome))")
                completion(outcome)
            }
            task.resume()
        }
    }

    // MARK: - Log Names

    /// Route name for log lines; a client_ref is a session UUID, not a secret.
    private static func routeName(_ route: DSHRoute) -> String {
        switch route {
        case .pair: return "pair"
        case .health: return "health"
        case .echo: return "echo"
        case .upload: return "upload"
        case .call(let ref): return "call \(ref)"
        case .retry(let ref): return "retry \(ref)"
        }
    }

    /// Outcome case name for log lines; never the body.
    static func caseName(_ outcome: DSHOutcome) -> String {
        switch outcome {
        case .success: return "success"
        case .accessMissing: return "accessMissing"
        case .unauthorized: return "unauthorized"
        case .switchOff: return "switchOff"
        case .retryable: return "retryable"
        case .rejected(let code, _): return "rejected(\(code))"
        case .notFound: return "notFound"
        case .conflict: return "conflict"
        }
    }
}
