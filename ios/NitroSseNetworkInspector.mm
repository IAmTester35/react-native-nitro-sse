#import "NitroSseNetworkInspector.h"

#if __has_include(<React/RCTInspectorNetworkReporter.h>)
#import <React/RCTInspectorNetworkReporter.h>
#define HAS_NETWORK_REPORTER 1
#endif

@implementation NitroSseNetworkInspector

+ (nullable NSString *)reportRequestStart:(NSURLRequest *)request {
#ifdef HAS_NETWORK_REPORTER
    NSString *requestId = [[NSUUID UUID] UUIDString];
    [RCTInspectorNetworkReporter reportRequestStart:(id)requestId request:request encodedDataLength:0];
    [RCTInspectorNetworkReporter reportConnectionTiming:(id)requestId request:request];
    return requestId;
#else
    return nil;
#endif
}

+ (void)reportResponseStart:(nullable NSString *)requestId
                   response:(NSURLResponse *)response
                 statusCode:(NSInteger)statusCode
                    headers:(NSDictionary<NSString *, NSString *> *)headers {
#ifdef HAS_NETWORK_REPORTER
    if (requestId) {
        [RCTInspectorNetworkReporter reportResponseStart:(id)requestId response:response statusCode:(int)statusCode headers:headers];
    }
#endif
}

+ (void)reportResponseEnd:(nullable NSString *)requestId
        encodedDataLength:(NSInteger)encodedDataLength {
#ifdef HAS_NETWORK_REPORTER
    if (requestId) {
        [RCTInspectorNetworkReporter reportResponseEnd:(id)requestId encodedDataLength:(int)encodedDataLength];
    }
#endif
}

+ (void)reportRequestFailed:(nullable NSString *)requestId {
#ifdef HAS_NETWORK_REPORTER
    if (requestId) {
        [RCTInspectorNetworkReporter reportRequestFailed:(id)requestId cancelled:NO];
    }
#endif
}

@end
