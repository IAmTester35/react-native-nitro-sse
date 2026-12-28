import Foundation

/// Domain of every `NSError` this library creates. Its non-negative codes are HTTP statuses, its negative codes
/// are library errors (-1 generic, -2001 Content-Type, -2002 / -2003 parser limits).
internal let nitroSseErrorDomain = "NitroSse"

internal enum SseFailureDisconnectCategory: Equatable {
    case parserError
    case serverError
    case timeout
    case networkError
}

internal struct SseFailureContext {
    let response: HTTPURLResponse?
    let errorBody: String?
    let nsError: NSError
    /// Status of an HTTP response that is itself a failure; `nil` for a 200 and for transport and parser errors.
    let httpStatusCode: Int?
    let isTimeout: Bool
    let isParserLimit: Bool
    let isInvalidContentType: Bool
}

internal struct SseFailurePolicyInput {
    let hasInterceptor: Bool
    let nextAuthAttempt: Int
    let maxAuthRetries: Int
    let maxRetryIntervalSeconds: TimeInterval
    /// Whether the failed attempt had opened its stream; tells a read timeout from a connect timeout.
    let hasOpened: Bool
    let retryAfterJitterSeconds: TimeInterval

    init(
        hasInterceptor: Bool,
        nextAuthAttempt: Int,
        maxAuthRetries: Int,
        maxRetryIntervalSeconds: TimeInterval,
        hasOpened: Bool,
        retryAfterJitterSeconds: TimeInterval = Double.random(in: 0.5...1.5)
    ) {
        self.hasInterceptor = hasInterceptor
        self.nextAuthAttempt = nextAuthAttempt
        self.maxAuthRetries = maxAuthRetries
        self.maxRetryIntervalSeconds = maxRetryIntervalSeconds
        self.hasOpened = hasOpened
        self.retryAfterJitterSeconds = retryAfterJitterSeconds
    }
}

internal enum SseFailureDecision: Equatable {
    case failAndStop(message: String, statusCode: Double?, reason: SseEventReason)
    case authLimitReached(message: String, statusCode: Double)
    case authRetry(message: String, statusCode: Double)
    case retryAfter(message: String, statusCode: Double, delaySeconds: TimeInterval)
    case rateLimitBackoff(message: String, statusCode: Double)
    case transientRetry(message: String, statusCode: Double?, reason: SseEventReason)

    /// Reason carried by the `error` event and the `state` event that follows it.
    var reason: SseEventReason {
        switch self {
        case let .failAndStop(_, _, reason), let .transientRetry(_, _, reason):
            return reason
        case .authLimitReached:
            return .authLimit
        case .authRetry:
            return .authError
        case .retryAfter, .rateLimitBackoff:
            return .httpError
        }
    }
}

/// Pure classifier translating transport, parser, and HTTP errors into disconnection metrics and retry decisions.
internal enum SseFailureClassifier {
    static func isEventStreamMimeType(_ contentType: String) -> Bool {
        let rawMime = contentType.split(separator: ";", omittingEmptySubsequences: false).first
        let mimeType = rawMime?.trimmingCharacters(in: .whitespaces).lowercased() ?? ""
        return mimeType == "text/event-stream"
    }

    static func resolveHttpStatusCode(response: HTTPURLResponse?, nsError: NSError) -> Int? {
        // Decouple HTTP status code (meaningful only for HTTP 4xx/5xx or non-200 2xx) from transport/parser codes
        if let resp = response,
           resp.statusCode >= 400 || ((200..<300).contains(resp.statusCode) && resp.statusCode != 200) {
            return resp.statusCode
        }
        // Only our own errors carry a status in `code`: CFNetwork numbers transport errors 100-311 too.
        if nsError.domain == nitroSseErrorDomain && (100..<600).contains(nsError.code) {
            return nsError.code
        }
        return nil
    }

    static func isInvalidEventStreamContentType(response: HTTPURLResponse?, nsError: NSError) -> Bool {
        if nsError.domain == nitroSseErrorDomain && nsError.code == -2001 {
            return true
        }
        guard let resp = response, (200..<300).contains(resp.statusCode) else {
            return false
        }
        let rawContentType = resp.value(forHTTPHeaderField: "Content-Type") ??
            (resp.allHeaderFields["Content-Type"] as? String) ?? ""
        return !isEventStreamMimeType(rawContentType)
    }

    static func buildContext(
        error: Error,
        response: HTTPURLResponse?,
        errorBody: String?
    ) -> SseFailureContext {
        let nsError = error as NSError
        let httpStatusCode = resolveHttpStatusCode(response: response, nsError: nsError)
        return SseFailureContext(
            response: response,
            errorBody: errorBody,
            nsError: nsError,
            httpStatusCode: httpStatusCode,
            isTimeout: nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorTimedOut,
            isParserLimit: nsError.domain == nitroSseErrorDomain && (nsError.code == -2002 || nsError.code == -2003),
            isInvalidContentType: isInvalidEventStreamContentType(response: response, nsError: nsError)
        )
    }

    static func disconnectCategory(
        for context: SseFailureContext,
        hasAttemptParseError: Bool
    ) -> SseFailureDisconnectCategory {
        if context.isParserLimit || hasAttemptParseError {
            return .parserError
        }
        // `httpStatusCode` is set for every response that is not a 200: all of them are the server's doing.
        if context.isInvalidContentType || context.httpStatusCode != nil {
            return .serverError
        }
        if context.isTimeout {
            return .timeout
        }
        return .networkError
    }

    static func errorCodeString(for context: SseFailureContext) -> String {
        let codeValue = context.httpStatusCode ?? context.nsError.code
        return "\(context.nsError.domain)(\(codeValue))"
    }

    static func classify(context: SseFailureContext, policy: SseFailurePolicyInput) -> SseFailureDecision {
        if let terminal = classifyTerminal(context) {
            return terminal
        }
        if let auth = classifyAuth(httpStatusCode: context.httpStatusCode, policy: policy) {
            return auth
        }
        if let rateLimit = classifyRetryAfterOrRateLimit(context: context, policy: policy) {
            return rateLimit
        }
        return .transientRetry(
            message: buildDefaultErrorMessage(context),
            statusCode: context.httpStatusCode.map(Double.init),
            reason: transientReason(context, hasOpened: policy.hasOpened)
        )
    }

    /// An HTTP status wins over a timeout: the server did answer, only its error body stalled.
    private static func transientReason(_ context: SseFailureContext, hasOpened: Bool) -> SseEventReason {
        if (context.httpStatusCode ?? 0) >= 400 {
            return .httpError
        }
        if context.isTimeout {
            return hasOpened ? .readTimeout : .connectTimeout
        }
        return .networkError
    }

    private static func classifyTerminal(_ context: SseFailureContext) -> SseFailureDecision? {
        // WHATWG EventSource Section 7: HTTP 204 No Content explicitly terminates stream across platforms.
        if context.httpStatusCode == 204 {
            return .failAndStop(message: "No Content (204). Stopping.", statusCode: 204, reason: .invalidResponse)
        }
        if context.isInvalidContentType {
            return .failAndStop(
                message: "Invalid Content-Type: expected text/event-stream. Stopping.",
                statusCode: context.response.map { Double($0.statusCode) },
                reason: .invalidResponse
            )
        }
        // Other 2xx, and a 3xx that URLSession did not follow (e.g. 304 or no Location), never open a stream.
        if let nonOkStatus = context.httpStatusCode, (200..<400).contains(nonOkStatus), nonOkStatus != 200 {
            return .failAndStop(
                message: "HTTP \(nonOkStatus) is not a valid SSE response. Stopping.",
                statusCode: Double(nonOkStatus),
                reason: .invalidResponse
            )
        }
        if context.isParserLimit {
            return .failAndStop(
                message: context.nsError.localizedDescription,
                statusCode: context.httpStatusCode.map(Double.init),
                reason: .parserError
            )
        }
        if let fatalHttp = context.httpStatusCode,
           (400...499).contains(fatalHttp),
           ![401, 403, 408, 429].contains(fatalHttp) {
            let fatalMessage = formatErrorBodyPreview(context.errorBody)
                .map { "Fatal Error (\(fatalHttp)): \($0)" }
                ?? "Fatal Error (\(fatalHttp)). Stopping."
            return .failAndStop(message: fatalMessage, statusCode: Double(fatalHttp), reason: .httpError)
        }
        return nil
    }

    private static func classifyAuth(
        httpStatusCode: Int?,
        policy: SseFailurePolicyInput
    ) -> SseFailureDecision? {
        // HTTP 401/403 Auth errors trigger token refresh via onBeforeRequest interceptor up to maxAuthRetries.
        // NOTE: 403 is retried through onBeforeRequest on purpose. RFC 9110 §15.5.4: a client SHOULD NOT
        // repeat the request with the same credentials but MAY repeat it with new or different ones, and
        // gateways commonly answer 403 for expired tokens. Without an interceptor a 403 fails immediately.
        guard let http = httpStatusCode, http == 401 || http == 403 else {
            return nil
        }
        if !policy.hasInterceptor {
            return .failAndStop(
                message: "Auth Error (\(http)) - No interceptor provided. Stopping.",
                statusCode: Double(http),
                reason: .authError
            )
        }
        if policy.nextAuthAttempt > policy.maxAuthRetries {
            return .authLimitReached(
                message: "Auth Error (\(http)) - Retry limit reached (\(policy.maxAuthRetries)). Stopping.",
                statusCode: Double(http)
            )
        }
        return .authRetry(
            message: "Auth Error (\(http)) - Retry \(policy.nextAuthAttempt)/\(policy.maxAuthRetries). " +
                "Refreshing token...",
            statusCode: Double(http)
        )
    }

    private static func classifyRetryAfterOrRateLimit(
        context: SseFailureContext,
        policy: SseFailurePolicyInput
    ) -> SseFailureDecision? {
        // HTTP 429/503: Honor server Retry-After delay with randomized jitter to prevent thundering herd.
        let retryAfterSeconds = context.response.flatMap { SseReconnectStrategy.extractRetryAfterSeconds(from: $0) }
        if let http = context.httpStatusCode, http == 429 || http == 503, let retryAfter = retryAfterSeconds {
            let boundedRetryAfter = max(0.0, min(retryAfter, policy.maxRetryIntervalSeconds))
            let totalDelay = max(1.0, boundedRetryAfter + policy.retryAfterJitterSeconds)
            return .retryAfter(
                message: "Retry-After received: \(Int(totalDelay))s",
                statusCode: Double(http),
                delaySeconds: totalDelay
            )
        }
        // HTTP 429 without Retry-After: Fallback to exponential backoff as rate limits are recoverable.
        if context.httpStatusCode == 429 {
            return .rateLimitBackoff(
                message: "Rate Limited (429). Retrying with backoff...",
                statusCode: 429
            )
        }
        return nil
    }

    private static let maxErrorMessageBodyChars = 256

    private static func formatErrorBodyPreview(_ errorBody: String?) -> String? {
        guard let trimmed = errorBody?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else {
            return nil
        }
        if trimmed.count > maxErrorMessageBodyChars {
            return String(trimmed.prefix(maxErrorMessageBodyChars)) + "…"
        }
        return trimmed
    }

    private static func buildDefaultErrorMessage(_ context: SseFailureContext) -> String {
        if let http = context.httpStatusCode,
           http >= 500,
           let bodyPreview = formatErrorBodyPreview(context.errorBody) {
            return "Server Error (\(http)): \(bodyPreview)"
        }
        return context.nsError.localizedDescription
    }
}
