#import "../../ios/parser/ENRMMarkdownParser.h"
#import "../../ios/utils/ENRMLinkRegexConfig.h"
#import <XCTest/XCTest.h>

// Records what the parser hands to the regex engine.
@interface ENRMRecordingRegex : NSRegularExpression
@property (nonatomic, readonly) NSMutableArray<NSString *> *strings;
@end

@implementation ENRMRecordingRegex {
  NSMutableArray<NSString *> *_strings;
}

- (NSMutableArray<NSString *> *)strings
{
  if (!_strings) {
    _strings = [NSMutableArray array];
  }
  return _strings;
}

- (NSArray<NSTextCheckingResult *> *)matchesInString:(NSString *)string
                                             options:(NSMatchingOptions)options
                                               range:(NSRange)range
{
  [self.strings addObject:string];
  return [super matchesInString:string options:options range:range];
}

- (NSTextCheckingResult *)firstMatchInString:(NSString *)string options:(NSMatchingOptions)options range:(NSRange)range
{
  [self.strings addObject:string];
  return [super firstMatchInString:string options:options range:range];
}

@end

@interface ENRMRecordingConfig : ENRMLinkRegexConfig
@property (nonatomic, strong) ENRMRecordingRegex *recorder;
@end

@implementation ENRMRecordingConfig

+ (instancetype)config
{
  ENRMRecordingConfig *config = [[self alloc] initWithPattern:@"ENG-[0-9]+"
                                              caseInsensitive:NO
                                                       dotAll:NO
                                                   isDisabled:NO
                                                    isDefault:NO];
  config.recorder = [[ENRMRecordingRegex alloc] initWithPattern:config.pattern options:0 error:nil];
  return config;
}

- (NSRegularExpression *)parsedRegex
{
  return self.recorder;
}

- (NSRegularExpression *)parsedWholeSpanRegex
{
  return self.recorder;
}

@end

static void ENRMCollectLinks(MarkdownASTNode *node, NSMutableArray<NSString *> *urls)
{
  if (node.type == MarkdownNodeTypeLink) {
    [urls addObject:node.attributes[@"url"]];
  }
  for (MarkdownASTNode *child in node.children) {
    ENRMCollectLinks(child, urls);
  }
}

static NSArray<NSString *> *ENRMRecognizedLinks(NSString *markdown, ENRMRecordingConfig *text,
                                                ENRMRecordingConfig *code)
{
  MarkdownASTNode *root = [[[ENRMMarkdownParser alloc] init] parseMarkdown:markdown
                                                                     flags:[ENRMMd4cFlags defaultFlags]
                                                                     isGFM:YES
                                                                 linkRegex:text
                                                       inlineCodeLinkRegex:code];
  NSMutableArray<NSString *> *urls = [NSMutableArray array];
  ENRMCollectLinks(root, urls);
  return urls;
}

@interface ENRMTextLinkMatchingTests : XCTestCase
@end

@implementation ENRMTextLinkMatchingTests

// ICU runs lookbehinds many times slower over the 8-bit storage Foundation picks for ASCII.
- (void)testMatchesTextAndInlineCodeInSixteenBitStorage
{
  ENRMRecordingConfig *text = [ENRMRecordingConfig config];
  ENRMRecordingConfig *code = [ENRMRecordingConfig config];
  ENRMRecognizedLinks(@"A paragraph that mentions ENG-412 in plain words, then `ENG-413`.", text, code);

  NSArray<NSString *> *strings = [text.recorder.strings arrayByAddingObjectsFromArray:code.recorder.strings];
  XCTAssertGreaterThan(text.recorder.strings.count, 0u);
  XCTAssertGreaterThan(code.recorder.strings.count, 0u);
  for (NSString *string in strings) {
    XCTAssertTrue(CFStringGetCharactersPtr((__bridge CFStringRef)string) != NULL, @"8-bit storage: %@", string);
  }
}

- (void)testFindsTheSameTextAroundNonASCIICharacters
{
  NSArray<NSString *> *links = ENRMRecognizedLinks(@"café ENG-1, 한글 ENG-2, 😀!ENG-3", [ENRMRecordingConfig config],
                                                   [ENRMRecordingConfig config]);

  XCTAssertEqualObjects(links, (@[ @"ENG-1", @"ENG-2", @"ENG-3" ]));
}

@end
