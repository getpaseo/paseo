#import "../../ios/parser/MarkdownASTNode.h"
#import "../../ios/renderer/CodeRenderer.h"
#import "../../ios/renderer/RenderContext.h"
#import "../../ios/renderer/TextRenderer.h"
#import "../../ios/styles/StyleConfig.h"
#import "../../ios/utils/CodeBackground.h"
#import <XCTest/XCTest.h>

// No Xcode target builds this directory. To run it, compile it into an XCTest bundle with
// ios/renderer/{BaseRenderer,CodeRenderer,RenderContext,TextRenderer}.m,
// ios/styles/{ENRMFontSlot.m,StyleConfig.mm}, ios/utils/FontUtils.m, ios/parser/MarkdownASTNode.m,
// a minimal RCTFont/RCTUtils harness (or React-Core's RCTFont.mm), then run with xctest on a simulator.

#ifdef __cplusplus
extern "C" {
#endif
void ENRMTestSetFontSizeMultiplier(CGFloat multiplier);
#ifdef __cplusplus
}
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

static UIFont *ENRMRenderInlineCodeFont(StyleConfig *config, BlockType blockType, UIFont *blockFont,
                                        BOOL allowFontScaling, CGFloat maxFontSizeMultiplier)
{
  RenderContext *context = [[RenderContext alloc] init];
  context.allowFontScaling = allowFontScaling;
  context.maxFontSizeMultiplier = maxFontSizeMultiplier;
  [context setBlockStyle:blockType font:blockFont color:[UIColor labelColor] headingLevel:(blockType == BlockTypeHeading ? 1 : 0)];

  ENRMCodeTestFactory *factory = [[ENRMCodeTestFactory alloc] init];
  CodeRenderer *renderer = [[CodeRenderer alloc] initWithRendererFactory:factory config:config];
  NSMutableAttributedString *output = [[NSMutableAttributedString alloc] init];
  [renderer renderNode:ENRMInlineCodeNode(@"const x = 1") into:output context:context];

  XCTAssertGreaterThan(output.length, 0u);
  XCTAssertEqualObjects([output attribute:CodeAttributeName atIndex:0 effectiveRange:NULL], @YES);
  return [output attribute:NSFontAttributeName atIndex:0 effectiveRange:NULL];
}

@interface ENRMCodeRendererTests : XCTestCase
@end

@implementation ENRMCodeRendererTests

- (void)setUp
{
  [super setUp];
  ENRMTestSetFontSizeMultiplier(1.0);
}

- (void)tearDown
{
  ENRMTestSetFontSizeMultiplier(1.0);
  [super tearDown];
}

- (void)testDefaultMonospaceScalesWithBlockFontSize
{
  StyleConfig *config = [[StyleConfig alloc] init];
  [config setParagraphFontSize:17.0];
  [config setParagraphFontFamily:@"System"];
  [config setCodeFontSize:0.0];
  [config setCodeFontScale:1.0];
  [config setCodeFontFamily:@""];

  UIFont *font = ENRMRenderInlineCodeFont(config, BlockTypeParagraph, config.paragraphFont, YES, 0.0);
  XCTAssertNotNil(font);
  XCTAssertEqualWithAccuracy(font.pointSize, 17.0, 0.01);
  XCTAssertTrue((font.fontDescriptor.symbolicTraits & UIFontDescriptorTraitMonoSpace) != 0,
                @"Expected monospaced font, got %@", font.fontName);

  // Code size smaller than paragraph size (e.g. default 12px code in 15px content).
  [config setParagraphFontSize:15.0];
  [config setCodeFontScale:12.0 / 15.0];
  UIFont *smallerFont = ENRMRenderInlineCodeFont(config, BlockTypeParagraph, config.paragraphFont, YES, 0.0);
  XCTAssertEqualWithAccuracy(smallerFont.pointSize, 12.0, 0.01);

  // Code size larger than paragraph size (e.g. 20px code in 17px content).
  [config setParagraphFontSize:17.0];
  [config setCodeFontScale:20.0 / 17.0];
  UIFont *largerFont = ENRMRenderInlineCodeFont(config, BlockTypeParagraph, config.paragraphFont, YES, 0.0);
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

  UIFont *font = ENRMRenderInlineCodeFont(config, BlockTypeParagraph, config.paragraphFont, YES, 0.0);
  XCTAssertNotNil(font);
  XCTAssertEqualObjects(font.familyName, @"Menlo");
  XCTAssertEqualWithAccuracy(font.pointSize, 17.0, 0.01);

  [config setCodeFontScale:22.0 / 17.0];
  UIFont *largerMenlo = ENRMRenderInlineCodeFont(config, BlockTypeParagraph, config.paragraphFont, YES, 0.0);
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

  UIFont *font = ENRMRenderInlineCodeFont(config, BlockTypeHeading, config.h1Font, YES, 0.0);
  XCTAssertEqualObjects(font.familyName, @"Menlo");
  XCTAssertEqualWithAccuracy(font.pointSize, 27.0, 0.01);
  XCTAssertTrue((font.fontDescriptor.symbolicTraits & UIFontDescriptorTraitBold) != 0,
                @"Expected bold Menlo in heading, got %@", font.fontName);
}

- (void)testDynamicTypeDoesNotDoubleScaleRelativeCodeFont
{
  ENRMTestSetFontSizeMultiplier(1.5);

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
  UIFont *systemCode = ENRMRenderInlineCodeFont(config, BlockTypeParagraph, blockFont, YES, 0.0);
  XCTAssertEqualWithAccuracy(systemCode.pointSize, 18.0, 0.01);

  // Custom family: 24 * 0.75 = 18.0 (not 27.0).
  [config setCodeFontFamily:@"Menlo"];
  UIFont *menloCode = ENRMRenderInlineCodeFont(config, BlockTypeParagraph, blockFont, YES, 0.0);
  XCTAssertEqualObjects(menloCode.familyName, @"Menlo");
  XCTAssertEqualWithAccuracy(menloCode.pointSize, 18.0, 0.01);
}

- (void)testExplicitCodeFontSizeAppliesDynamicTypeOnce
{
  ENRMTestSetFontSizeMultiplier(1.5);

  StyleConfig *config = [[StyleConfig alloc] init];
  [config setFontScaleMultiplier:1.5];
  [config setParagraphFontSize:16.0];
  [config setParagraphFontFamily:@"System"];
  [config setCodeFontSize:14.0];
  [config setCodeFontScale:0.5];
  [config setCodeFontFamily:@"Menlo"];

  UIFont *font = ENRMRenderInlineCodeFont(config, BlockTypeParagraph, config.paragraphFont, YES, 0.0);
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

  UIFont *font = ENRMRenderInlineCodeFont(config, BlockTypeParagraph, config.paragraphFont, YES, 0.0);
  XCTAssertEqualWithAccuracy(font.pointSize, 17.0, 0.01);
}

- (void)testListAndBlockquoteInlineCodeScaleWithTheirBlockFont
{
  StyleConfig *config = [[StyleConfig alloc] init];
  [config setListStyleFontSize:18.0];
  [config setListStyleFontFamily:@"System"];
  [config setBlockquoteFontSize:16.0];
  [config setBlockquoteFontFamily:@"System"];
  [config setCodeFontSize:0.0];
  [config setCodeFontScale:1.0];
  [config setCodeFontFamily:@"Menlo"];

  UIFont *listCode = ENRMRenderInlineCodeFont(config, BlockTypeUnorderedList, config.listStyleFont, YES, 0.0);
  XCTAssertEqualObjects(listCode.familyName, @"Menlo");
  XCTAssertEqualWithAccuracy(listCode.pointSize, 18.0, 0.01);

  UIFont *quoteCode = ENRMRenderInlineCodeFont(config, BlockTypeBlockquote, config.blockquoteFont, YES, 0.0);
  XCTAssertEqualObjects(quoteCode.familyName, @"Menlo");
  XCTAssertEqualWithAccuracy(quoteCode.pointSize, 16.0, 0.01);
}

@end
