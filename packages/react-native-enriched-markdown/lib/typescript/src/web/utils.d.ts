import type { ASTNode } from './types';
/** Recursively collects plain text content from an AST node's subtree. */
export declare function extractNodeText(node: ASTNode): string;
/**
 * The nodes that end the document: the last top-level block, its last child, that child's last
 * child, and so on. Only these carry a trailing margin that would show as space after the document.
 */
export declare function trailingNodes(lastBlock: ASTNode | undefined): Set<ASTNode>;
/** Extracts the filename from a URL path, without extension. */
export declare function filenameFromUrl(url: string): string;
/**
 * Stamps each task ListItem with a sequential `taskIndex` matching the order
 * native C++ assigns — so onTaskListItemPress.index is correct on web too.
 * Mutates the AST in-place (safe: called once on the freshly-parsed result).
 */
export declare function indexTaskItems(node: ASTNode, counter?: {
    value: number;
}): void;
/**
 * Stamps Image nodes with `isInline` when they appear inside a paragraph
 * that also contains other content (text, links, etc.).
 * Matches native behavior: sole-child images are block-level, mixed are inline.
 * Mutates the AST in-place (safe: called once on the freshly-parsed result).
 */
export declare function markInlineImages(node: ASTNode): void;
/** Returns true when the parsed AST contains at least one LaTeX math node. */
export declare function hasMathNode(node: ASTNode): boolean;
//# sourceMappingURL=utils.d.ts.map