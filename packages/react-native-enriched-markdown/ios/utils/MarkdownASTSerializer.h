#pragma once
#import <Foundation/Foundation.h>

@class MarkdownASTNode;

NS_ASSUME_NONNULL_BEGIN

#ifdef __cplusplus
extern "C" {
#endif

/// Serializes an AST node (and its children) back to markdown syntax.
/// Handles inline elements: strong, emphasis, strikethrough, underline, code, links, images.
NSString *markdownFromASTNode(MarkdownASTNode *node);

/// Serializes a table cell's content to markdown. A row is one line, so a cell's
/// line break goes back to `<br>`.
NSString *markdownFromTableCell(MarkdownASTNode *cell);

/// Serializes the blocks inside a Blockquote to markdown, without the quote's own
/// `> ` prefix. A quote nested inside keeps its prefix.
NSString *markdownFromBlockquoteBody(MarkdownASTNode *node);

/// Serializes a Blockquote or Admonition node to full markdown, including `> ` line
/// prefixes and `> [!TYPE]` header for admonitions.
NSString *markdownFromBlockquoteNode(MarkdownASTNode *node);

/// Extracts plain text content from an AST node recursively (no markdown syntax).
NSString *plainTextFromASTNode(MarkdownASTNode *node);

#ifdef __cplusplus
}
#endif

NS_ASSUME_NONNULL_END
