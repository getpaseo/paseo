#import "CodeRenderer.h"
#import "CodeBackground.h"
#import "ENRMUIKit.h"
#import "FontUtils.h"
#import "MarkdownASTNode.h"
#import "RenderContext.h"
#import "RendererFactory.h"
#import "StyleConfig.h"
#import <React/RCTFont.h>

@implementation CodeRenderer

- (void)renderNodeContent:(MarkdownASTNode *)node
                     into:(NSMutableAttributedString *)output
                  context:(RenderContext *)context
{

  BlockStyle *blockStyle = [context getBlockStyle];

  RCTUIColor *codeColor = _config.codeColor;

  UIFont *blockFont = cachedFontFromBlockStyle(blockStyle, context);

  UIFontDescriptorSymbolicTraits traits = blockFont.fontDescriptor.symbolicTraits;
  UIFontWeight weight = (traits & UIFontDescriptorTraitBold) ? UIFontWeightBold : UIFontWeightRegular;

  // Explicit code.fontSize is unscaled and needs the surrounding block's font scale multiplier.
  // Relative code.fontScale scales blockFont.pointSize, which already includes that multiplier.
  CGFloat codeFontSize;
  CGFloat fontScale;
  if (_config.codeFontSize > 0) {
    codeFontSize = _config.codeFontSize;
    fontScale = context.allowFontScaling ? RCTFontSizeMultiplierWithMax(context.maxFontSizeMultiplier) : 1.0;
  } else {
    CGFloat relativeScale = _config.codeFontScale > 0 ? _config.codeFontScale : 1.0;
    codeFontSize = blockFont.pointSize * relativeScale;
    fontScale = 1.0;
  }

  NSString *codeFontFamily = _config.codeFontFamily;
  UIFont *codeFont;
  if (codeFontFamily.length > 0) {
    NSString *weightStr = (weight == UIFontWeightBold) ? @"bold" : nil;
    codeFont = [RCTFont updateFont:nil
                        withFamily:codeFontFamily
                              size:@(codeFontSize)
                            weight:weightStr
                             style:nil
                           variant:nil
                   scaleMultiplier:fontScale];
  } else {
    codeFont = [UIFont monospacedSystemFontOfSize:codeFontSize * fontScale weight:weight];
  }

  NSUInteger start = output.length;

  [_rendererFactory renderChildrenOfNode:node into:output context:context];

  NSRange range = [RenderContext rangeForRenderedContent:output start:start];
  if (range.length > 0) {
    NSDictionary *existingAttributes = [output attributesAtIndex:start effectiveRange:NULL];
    NSMutableDictionary *codeAttributes = [existingAttributes ?: @{} mutableCopy];

    codeAttributes[NSFontAttributeName] = codeFont;
    if (codeColor) {
      codeAttributes[NSForegroundColorAttributeName] = codeColor;
    }
    codeAttributes[CodeAttributeName] = @YES;

    // Store block line height directly for CodeBackground to use
    codeAttributes[@"BlockLineHeight"] = @(UIFontLineHeight(blockFont));

    [output setAttributes:codeAttributes range:range];
  }
}

@end
