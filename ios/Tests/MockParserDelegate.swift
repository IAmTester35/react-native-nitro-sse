import Foundation
@testable import NitroSse

/// Records everything a parser reports.
final class MockParserDelegate: SseEventParserDelegate {
    var events: [(id: String?, type: String?, data: String)] = []
    var comments: [String] = []
    var retries: [Int64] = []
    var idUpdates: [String?] = []
    var chronologicalItems: [String] = []
    var failedErrors: [Error] = []

    func parserDidReceiveEvent(id: String?, type: String?, data: String) {
        events.append((id: id, type: type, data: data))
        chronologicalItems.append("event:\(data)")
    }

    func parserDidReceiveComment(_ comment: String) {
        comments.append(comment)
        chronologicalItems.append("comment:\(comment)")
    }

    func parserDidReceiveRetry(retryMs: Int64) {
        retries.append(retryMs)
        chronologicalItems.append("retry:\(retryMs)")
    }

    func parserDidUpdateLastEventId(_ id: String?) {
        idUpdates.append(id)
    }

    func parserDidFail(error: Error) {
        failedErrors.append(error)
    }

    func parserDidParseLines(_ count: Int) {}
}
