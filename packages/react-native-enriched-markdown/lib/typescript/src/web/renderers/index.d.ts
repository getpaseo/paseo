import type { ReactNode } from 'react';
import type { ASTNode, NodeType, RendererCallbacks, RenderCapabilities } from '../types';
import type { MarkdownStyleInternal } from '../../types/MarkdownStyleInternal';
import type { Styles } from '../styles';
/** Styles for the nodes that end the document, whose trailing margins are zeroed. */
export interface TrailingSpacing {
    nodes: ReadonlySet<ASTNode>;
    style: MarkdownStyleInternal;
    styles: Styles;
}
export interface RenderNodeProps {
    node: ASTNode;
    style: MarkdownStyleInternal;
    styles: Styles;
    trailing?: TrailingSpacing;
    callbacks: RendererCallbacks;
    capabilities: RenderCapabilities;
    parentType?: NodeType;
    index?: number;
}
export declare function RenderNode({ node, style, styles, trailing, callbacks, capabilities, parentType, index, }: RenderNodeProps): ReactNode;
//# sourceMappingURL=index.d.ts.map