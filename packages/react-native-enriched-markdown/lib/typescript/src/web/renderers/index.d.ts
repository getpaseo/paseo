import type { ReactNode } from 'react';
import type { ASTNode, NodeType, RendererCallbacks, RenderCapabilities } from '../types';
import type { MarkdownStyleInternal } from '../../types/MarkdownStyleInternal';
import type { Styles } from '../styles';
/** The nodes that end the document, and the styles they render with. */
export interface TrailingSpacing {
    nodes: ReadonlySet<ASTNode>;
    style: MarkdownStyleInternal;
    styles: Styles;
}
export interface RenderNodeProps {
    node: ASTNode;
    style: MarkdownStyleInternal;
    styles: Styles;
    trailing: TrailingSpacing;
    callbacks: RendererCallbacks;
    capabilities: RenderCapabilities;
    parentType?: NodeType;
    index?: number;
}
export declare function RenderNode({ node, style, styles, trailing, callbacks, capabilities, parentType, index, }: RenderNodeProps): ReactNode;
//# sourceMappingURL=index.d.ts.map