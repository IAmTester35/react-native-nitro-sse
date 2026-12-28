import Foundation

/// Accepts every request and never answers. For tests that call the delegate methods directly: a cancelled
/// load can still start after its test ends, and `MockURLProtocol` would hand it to the next test's handler.
final class InertURLProtocol: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool {
        return true
    }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest {
        return request
    }

    /// Observes the requests the session receives. Set by one test at a time, cleared in `tearDown`.
    static var onRequest: ((URLRequest) -> Void)?

    override func startLoading() {
        InertURLProtocol.onRequest?(request)
    }

    override func stopLoading() {}
}
