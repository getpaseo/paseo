#import "ENRMCodeHighlighter.h"
#import <ReactNativeEnrichedMarkdown/EnrichedMarkdownTextSpec.h>
#include "CodeBlockHighlighter.hpp"

static std::string ENRMUTF8String(NSString *value)
{
  // Lossy so a lone surrogate costs one character, not the whole highlight.
  NSData *data = [value dataUsingEncoding:NSUTF8StringEncoding allowLossyConversion:YES];
  return data.length == 0 ? std::string() : std::string(static_cast<const char *>(data.bytes), data.length);
}

static NSArray<NSNumber *> *_Nullable ENRMHighlightTriplets(NSString *code, NSString *language)
{
  const auto tokens =
      Markdown::highlightCode(ENRMUTF8String(code), ENRMUTF8String(language), Markdown::kSourceFileLimits);
  if (!tokens) {
    return nil;
  }
  NSMutableArray<NSNumber *> *triplets = [NSMutableArray arrayWithCapacity:tokens->size() * 3];
  for (const auto &token : *tokens) {
    [triplets addObject:@(token.start)];
    [triplets addObject:@(token.end)];
    [triplets addObject:@(static_cast<NSInteger>(token.type))];
  }
  return triplets;
}

@interface ENRMCodeHighlighter () <NativeCodeHighlighterSpec>
@end

@implementation ENRMCodeHighlighter

RCT_EXPORT_MODULE(NativeCodeHighlighter)

- (NSArray<NSNumber *> *_Nullable)highlightCode:(NSString *)code language:(NSString *)language
{
  return ENRMHighlightTriplets(code, language);
}

- (void)highlightSource:(NSString *)code
               language:(NSString *)language
                resolve:(RCTPromiseResolveBlock)resolve
                 reject:(RCTPromiseRejectBlock)reject
{
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
    resolve(ENRMHighlightTriplets(code, language));
  });
}

- (NSNumber *)isLanguageSupported:(NSString *)language
{
  return @(Markdown::isLanguageSupported(ENRMUTF8String(language)));
}

- (std::shared_ptr<facebook::react::TurboModule>)getTurboModule:
    (const facebook::react::ObjCTurboModule::InitParams &)params
{
  return std::make_shared<facebook::react::NativeCodeHighlighterSpecJSI>(params);
}

@end
