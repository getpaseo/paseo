#import "../../ios/parser/ENRMMarkdownParser.h"
#import "../../ios/utils/ENRMLinkRegexConfig.h"
#import <XCTest/XCTest.h>

// No Xcode target builds this directory. To run it, compile it into an XCTest bundle with ios/parser,
// ios/utils/ENRMLinkRegexConfig.mm, cpp/parser, cpp/md4c (-DMD4C_USE_UTF8=1) and a stub <React/RCTLog.h>,
// then run that bundle with xctest on a simulator.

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

static ENRMRecordingRegex *ENRMRecorder(NSRegularExpression *regex)
{
  return [[ENRMRecordingRegex alloc] initWithPattern:regex.pattern options:regex.options error:nil];
}

// The production config, with each of its regexes recording what it is given.
@interface ENRMRecordingConfig : ENRMLinkRegexConfig
@end

@implementation ENRMRecordingConfig {
  ENRMRecordingRegex *_textRecorder;
  ENRMRecordingRegex *_wholeSpanRecorder;
}

- (ENRMRecordingRegex *)parsedRegex
{
  if (!_textRecorder) {
    _textRecorder = ENRMRecorder(super.parsedRegex);
  }
  return _textRecorder;
}

- (ENRMRecordingRegex *)parsedWholeSpanRegex
{
  if (!_wholeSpanRecorder) {
    _wholeSpanRecorder = ENRMRecorder(super.parsedWholeSpanRegex);
  }
  return _wholeSpanRecorder;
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

static NSArray<NSString *> *ENRMRecognizedLinks(NSString *markdown, ENRMLinkRegexConfig *config)
{
  MarkdownASTNode *root = [[[ENRMMarkdownParser alloc] init] parseMarkdown:markdown
                                                                     flags:[ENRMMd4cFlags defaultFlags]
                                                                     isGFM:YES
                                                                 linkRegex:config
                                                       inlineCodeLinkRegex:config];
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
  ENRMRecordingConfig *config = [[ENRMRecordingConfig alloc] initWithPattern:@"ENG-[0-9]+"
                                                             caseInsensitive:NO
                                                                      dotAll:NO
                                                                  isDisabled:NO
                                                                   isDefault:NO];
  ENRMRecognizedLinks(@"A paragraph that mentions ENG-412 in plain words, then `ENG-413`.", config);

  NSArray<NSString *> *text = ((ENRMRecordingRegex *)config.parsedRegex).strings;
  NSArray<NSString *> *code = ((ENRMRecordingRegex *)config.parsedWholeSpanRegex).strings;
  XCTAssertGreaterThan(text.count, 0u);
  XCTAssertGreaterThan(code.count, 0u);
  for (NSString *string in [text arrayByAddingObjectsFromArray:code]) {
    XCTAssertTrue(CFStringGetCharactersPtr((__bridge CFStringRef)string) != NULL, @"8-bit storage: %@", string);
  }
}

- (void)testFindsTheSameLinksAroundNonASCIICharacters
{
  ENRMLinkRegexConfig *config = [ENRMLinkRegexConfig cachedConfigWithPattern:@"ENG-[0-9]+"
                                                             caseInsensitive:NO
                                                                      dotAll:NO];

  NSArray<NSString *> *links = ENRMRecognizedLinks(@"café ENG-1, 한글 ENG-2, 😀!ENG-3, `ENG-4`", config);

  XCTAssertEqualObjects(links, (@[ @"ENG-1", @"ENG-2", @"ENG-3", @"ENG-4" ]));
}

@end
