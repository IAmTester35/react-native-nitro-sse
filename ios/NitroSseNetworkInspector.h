#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

@interface NitroSseNetworkInspector : NSObject

+ (nullable NSString *)reportRequestStart:(NSURLRequest *)request;

+ (void)reportResponseStart:(nullable NSString *)requestId
                   response:(NSURLResponse *)response
                 statusCode:(NSInteger)statusCode
                    headers:(NSDictionary<NSString *, NSString *> *)headers;

+ (void)reportResponseEnd:(nullable NSString *)requestId
        encodedDataLength:(NSInteger)encodedDataLength;

+ (void)reportRequestFailed:(nullable NSString *)requestId;

@end

NS_ASSUME_NONNULL_END
