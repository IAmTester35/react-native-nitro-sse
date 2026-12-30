extension SseConfig {
    /// Creates an immutable copy of `SseConfig`, allowing field-level updates while preserving unchanged properties.
    /// Used when mutating connection headers or retry parameters across async operations.
    /// The library only passes `headers`. The other parameters are for the tests, which would repeat every field.
    func copyWith(
        url: String? = nil,
        headers: [String: String]?? = nil,
        backgroundExecution: Bool?? = nil,
        batchingIntervalMs: Double?? = nil,
        connectionTimeoutMs: Double?? = nil,
        retryIntervalMs: Double?? = nil,
        maxRetryIntervalMs: Double?? = nil,
        jitterFactor: Double?? = nil,
        maxAuthRetries: Double?? = nil,
        minStableConnectionMs: Double?? = nil
    ) -> SseConfig {
        let newUrl: String = url ?? self.url
        let newHeaders: [String: String]? = headers ?? self.headers
        let newBackgroundExecution: Bool? = backgroundExecution ?? self.backgroundExecution
        let newBatchingIntervalMs: Double? = batchingIntervalMs ?? self.batchingIntervalMs
        let newConnectionTimeoutMs: Double? = connectionTimeoutMs ?? self.connectionTimeoutMs
        let newRetryIntervalMs: Double? = retryIntervalMs ?? self.retryIntervalMs
        let newMaxRetryIntervalMs: Double? = maxRetryIntervalMs ?? self.maxRetryIntervalMs
        let newJitterFactor: Double? = jitterFactor ?? self.jitterFactor
        let newMaxAuthRetries: Double? = maxAuthRetries ?? self.maxAuthRetries
        let newMinStableConnectionMs: Double? = minStableConnectionMs ?? self.minStableConnectionMs

        return SseConfig(
            url: newUrl,
            method: method,
            headers: newHeaders,
            body: body,
            backgroundExecution: newBackgroundExecution,
            batchingIntervalMs: newBatchingIntervalMs,
            maxBufferSize: maxBufferSize,
            connectionTimeoutMs: newConnectionTimeoutMs,
            readTimeoutMs: readTimeoutMs,
            retryIntervalMs: newRetryIntervalMs,
            maxRetryIntervalMs: newMaxRetryIntervalMs,
            jitterFactor: newJitterFactor,
            maxReconnectAttempts: maxReconnectAttempts,
            maxAuthRetries: newMaxAuthRetries,
            monitorNetwork: monitorNetwork,
            minStableConnectionMs: newMinStableConnectionMs
        )
    }
}
