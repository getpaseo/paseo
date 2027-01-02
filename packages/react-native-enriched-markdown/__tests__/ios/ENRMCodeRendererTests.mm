#import "../../ios/parser/MarkdownASTNode.h"
#import "../../ios/renderer/CodeRenderer.h"
#import "../../ios/renderer/RenderContext.h"
#import "../../ios/renderer/TextRenderer.h"
#import "../../ios/styles/StyleConfig.h"
#import "../../ios/utils/CodeBackground.h"
#import <XCTest/XCTest.h>

// No Xcode target builds this directory. Run from a clean checkout on macOS with Xcode:
//   bash packages/react-native-enriched-markdown/__tests__/ios/run-code-renderer-tests.sh [simulator-udid]

static CGFloat gTestFontSizeMultiplier = 1.0;

extern "C" CGFloat RCTFontSizeMultiplier(void)
{
  return gTestFontSizeMultiplier;
}

#ifdef ENRM_STANDALONE_XCTEST
#import <React/RCTConvert.h>

extern "C" void _RCTLogNativeInternal(int level, const char *fileName, int lineNumber, NSString *format, ...) {}

@implementation RCTConvert
+ (NSDictionary *)NSDictionary:(id)json
{
  return [json isKindOfClass:[NSDictionary class]] ? json : nil;
}
+ (NSString *)NSString:(id)json
{
  return [json isKindOfClass:[NSString class]] ? json : nil;
}
+ (NSNumber *)NSNumber:(id)json
{
  return [json isKindOfClass:[NSNumber class]] ? json : nil;
}
+ (NSArray<NSString *> *)NSStringArray:(id)json
{
  return [json isKindOfClass:[NSArray class]] ? json : nil;
}
+ (CGFloat)CGFloat:(id)json
{
  return [json respondsToSelector:@selector(doubleValue)] ? (CGFloat)[json doubleValue] : 0.0;
}
@end
#endif

@interface ENRMCodeTestFactory : NSObject
@end

@implementation ENRMCodeTestFactory {
  TextRenderer *_textRenderer;
}

- (instancetype)init
{
  if (self = [super init]) {
    _textRenderer = [[TextRenderer alloc] init];
  }
  return self;
}

- (void)renderChildrenOfNode:(MarkdownASTNode *)node
                        into:(NSMutableAttributedString *)output
                     context:(RenderContext *)context
{
  for (MarkdownASTNode *child in node.children) {
    if (child.type == MarkdownNodeTypeText) {
      [_textRenderer renderNode:child into:output context:context];
    }
  }
}

@end

static MarkdownASTNode *ENRMInlineCodeNode(NSString *code)
{
  MarkdownASTNode *codeNode = [[MarkdownASTNode alloc] initWithType:MarkdownNodeTypeCode];
  MarkdownASTNode *textNode = [[MarkdownASTNode alloc] initWithType:MarkdownNodeTypeText];
  textNode.content = code;
  [codeNode addChild:textNode];
  return codeNode;
}

@interface ENRMCodeRendererTests : XCTestCase
@end

@implementation ENRMCodeRendererTests

- (void)setUp
{
  [super setUp];
  gTestFontSizeMultiplier = 1.0;
}

- (void)tearDown
{
  gTestFontSizeMultiplier = 1.0;
  [super tearDown];
}

- (UIFont *)renderInlineCodeFontWithConfig:(StyleConfig *)config
                                 blockType:(BlockType)blockType
                                 blockFont:(UIFont *)blockFont
                          allowFontScaling:(BOOL)allowFontScaling
                     maxFontSizeMultiplier:(CGFloat)maxFontSizeMultiplier
{
  RenderContext *context = [[RenderContext alloc] init];
  context.allowFontScaling = allowFontScaling;
  context.maxFontSizeMultiplier = maxFontSizeMultiplier;
  [context setBlockStyle:blockType
                    font:blockFont
                   color:[UIColor labelColor]
            headingLevel:(blockType == BlockTypeHeading ? 1 : 0)];

  ENRMCodeTestFactory *factory = [[ENRMCodeTestFactory alloc] init];
  CodeRenderer *renderer = [[CodeRenderer alloc] initWithRendererFactory:factory config:config];
  NSMutableAttributedString *output = [[NSMutableAttributedString alloc] init];
  [renderer renderNode:ENRMInlineCodeNode(@"const x = 1") into:output context:context];

  XCTAssertGreaterThan(output.length, 0u);
  XCTAssertEqualObjects([output attribute:CodeAttributeName atIndex:0 effectiveRange:NULL], @YES);
  return [output attribute:NSFontAttributeName atIndex:0 effectiveRange:NULL];
}

- (void)testDefaultMonospaceScalesWithBlockFontSize
{
  StyleConfig *config = [[StyleConfig alloc] init];
  [config setParagraphFontSize:17.0];
  [config setParagraphFontFamily:@"System"];
  [config setCodeFontSize:0.0];
  [config setCodeFontScale:1.0];
  [config setCodeFontFamily:@""];

  UIFont *font = [self renderInlineCodeFontWithConfig:config
                                            blockType:BlockTypeParagraph
                                            blockFont:config.paragraphFont
                                     allowFontScaling:YES
                                maxFontSizeMultiplier:0.0];
  XCTAssertNotNil(font);
  XCTAssertEqualWithAccuracy(font.pointSize, 17.0, 0.01);
  XCTAssertTrue((font.fontDescriptor.symbolicTraits & UIFontDescriptorTraitMonoSpace) != 0,
                @"Expected monospaced font, got %@", font.fontName);

  // Code size smaller than paragraph size (e.g. default 12px code in 15px content).
  [config setParagraphFontSize:15.0];
  [config setCodeFontScale:12.0 / 15.0];
  UIFont *smallerFont = [self renderInlineCodeFontWithConfig:config
                                                   blockType:BlockTypeParagraph
                                                   blockFont:config.paragraphFont
                                            allowFontScaling:YES
                                       maxFontSizeMultiplier:0.0];
  XCTAssertEqualWithAccuracy(smallerFont.pointSize, 12.0, 0.01);

  // Code size larger than paragraph size (e.g. 20px code in 17px content).
  [config setParagraphFontSize:17.0];
  [config setCodeFontScale:20.0 / 17.0];
  UIFont *largerFont = [self renderInlineCodeFontWithConfig:config
                                                  blockType:BlockTypeParagraph
                                                  blockFont:config.paragraphFont
                                           allowFontScaling:YES
                                      maxFontSizeMultiplier:0.0];
  XCTAssertEqualWithAccuracy(largerFont.pointSize, 20.0, 0.01);
}

- (void)testCustomCodeFontFamilyRespectsScaledSize
{
  StyleConfig *config = [[StyleConfig alloc] init];
  [config setParagraphFontSize:17.0];
  [config setParagraphFontFamily:@"System"];
  [config setCodeFontSize:0.0];
  [config setCodeFontScale:1.0];
  [config setCodeFontFamily:@"Menlo"];

  UIFont *font = [self renderInlineCodeFontWithConfig:config
                                            blockType:BlockTypeParagraph
                                            blockFont:config.paragraphFont
                                     allowFontScaling:YES
                                maxFontSizeMultiplier:0.0];
  XCTAssertNotNil(font);
  XCTAssertEqualObjects(font.familyName, @"Menlo");
  XCTAssertEqualWithAccuracy(font.pointSize, 17.0, 0.01);

  [config setCodeFontScale:22.0 / 17.0];
  UIFont *largerMenlo = [self renderInlineCodeFontWithConfig:config
                                                   blockType:BlockTypeParagraph
                                                   blockFont:config.paragraphFont
                                            allowFontScaling:YES
                                       maxFontSizeMultiplier:0.0];
  XCTAssertEqualObjects(largerMenlo.familyName, @"Menlo");
  XCTAssertEqualWithAccuracy(largerMenlo.pointSize, 22.0, 0.01);
}

- (void)testInlineCodeInBoldHeadingScalesAndPreservesBoldWeight
{
  StyleConfig *config = [[StyleConfig alloc] init];
  [config setH1FontSize:27.0];
  [config setH1FontFamily:@"System"];
  [config setH1FontWeight:@"bold"];
  [config setCodeFontSize:0.0];
  [config setCodeFontScale:1.0];
  [config setCodeFontFamily:@"Menlo"];

  UIFont *font = [self renderInlineCodeFontWithConfig:config
                                            blockType:BlockTypeHeading
                                            blockFont:config.h1Font
                                     allowFontScaling:YES
                                maxFontSizeMultiplier:0.0];
  XCTAssertEqualObjects(font.familyName, @"Menlo");
  XCTAssertEqualWithAccuracy(font.pointSize, 27.0, 0.01);
  XCTAssertTrue((font.fontDescriptor.symbolicTraits & UIFontDescriptorTraitBold) != 0,
                @"Expected bold Menlo in heading, got %@", font.fontName);
}

- (void)testDynamicTypeDoesNotDoubleScaleRelativeCodeFont
{
  gTestFontSizeMultiplier = 1.5;

  StyleConfig *config = [[StyleConfig alloc] init];
  [config setFontScaleMultiplier:1.5];
  [config setParagraphFontSize:16.0];
  [config setParagraphFontFamily:@"System"];
  [config setCodeFontSize:0.0];
  [config setCodeFontScale:0.75];

  UIFont *blockFont = config.paragraphFont;
  XCTAssertEqualWithAccuracy(blockFont.pointSize, 24.0, 0.01);

  // Default monospace: 24 * 0.75 = 18.0 (not 24 * 0.75 * 1.5 = 27.0).
  [config setCodeFontFamily:@""];
  UIFont *systemCode = [self renderInlineCodeFontWithConfig:config
                                                  blockType:BlockTypeParagraph
                                                  blockFont:blockFont
                                           allowFontScaling:YES
                                      maxFontSizeMultiplier:0.0];
  XCTAssertEqualWithAccuracy(systemCode.pointSize, 18.0, 0.01);

  // Custom family: 24 * 0.75 = 18.0 (not 27.0).
  [config setCodeFontFamily:@"Menlo"];
  UIFont *menloCode = [self renderInlineCodeFontWithConfig:config
                                                 blockType:BlockTypeParagraph
                                                 blockFont:blockFont
                                          allowFontScaling:YES
                                     maxFontSizeMultiplier:0.0];
  XCTAssertEqualObjects(menloCode.familyName, @"Menlo");
  XCTAssertEqualWithAccuracy(menloCode.pointSize, 18.0, 0.01);
}

- (void)testExplicitCodeFontSizeAppliesDynamicTypeOnce
{
  gTestFontSizeMultiplier = 1.5;

  StyleConfig *config = [[StyleConfig alloc] init];
  [config setFontScaleMultiplier:1.5];
  [config setParagraphFontSize:16.0];
  [config setParagraphFontFamily:@"System"];
  [config setCodeFontSize:14.0];
  [config setCodeFontScale:0.5];
  [config setCodeFontFamily:@"Menlo"];

  UIFont *font = [self renderInlineCodeFontWithConfig:config
                                            blockType:BlockTypeParagraph
                                            blockFont:config.paragraphFont
                                     allowFontScaling:YES
                                maxFontSizeMultiplier:0.0];
  XCTAssertEqualObjects(font.familyName, @"Menlo");
  XCTAssertEqualWithAccuracy(font.pointSize, 21.0, 0.01);
}

- (void)testNonPositiveCodeFontScaleFallsBackToBlockFontSize
{
  StyleConfig *config = [[StyleConfig alloc] init];
  [config setParagraphFontSize:17.0];
  [config setParagraphFontFamily:@"System"];
  [config setCodeFontSize:0.0];
  [config setCodeFontScale:0.0];
  [config setCodeFontFamily:@""];

  UIFont *font = [self renderInlineCodeFontWithConfig:config
                                            blockType:BlockTypeParagraph
                                            blockFont:config.paragraphFont
                                     allowFontScaling:YES
                                maxFontSizeMultiplier:0.0];
  XCTAssertEqualWithAccuracy(font.pointSize, 17.0, 0.01);
}

@end
