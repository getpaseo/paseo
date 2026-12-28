import type { ReactNode } from 'react';
import type {
  ASTNode,
  NodeType,
  RendererCallbacks,
  RenderCapabilities,
  RendererMap,
} from '../types';
import type { MarkdownStyleInternal } from '../../types/MarkdownStyleInternal';
import type { Styles } from '../styles';
import { blockRenderers } from './BlockRenderers';
import { inlineRenderers } from './InlineRenderers';
import { listRenderers } from './ListRenderers';
import { tableRenderers } from './TableRenderers';

/**
 * Keys siblings by their type and their place among siblings of that type, so a custom code block
 * keeps its state when a block of another type is inserted above it.
 */
export function siblingKeys(nodes: readonly ASTNode[]): string[] {
  const counts = new Map<NodeType, number>();
  return nodes.map((node) => {
    const place = counts.get(node.type) ?? 0;
    counts.set(node.type, place + 1);
    if (node.type === 'ListItem' && node.attributes?.isTask === 'true') {
      const taskId = node.attributes.taskIndex ?? place;
      return `task-${taskId}-${node.attributes.taskChecked}`;
    }
    return `${node.type}-${place}`;
  });
}

const RENDERERS: RendererMap = {
  ...blockRenderers,
  ...inlineRenderers,
  ...listRenderers,
  ...tableRenderers,
};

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

export function RenderNode({
  node,
  style,
  styles,
  trailing,
  callbacks,
  capabilities,
  parentType,
  index,
}: RenderNodeProps): ReactNode {
  const Renderer = RENDERERS[node.type];
  if (!Renderer) return null;

  // Only the node's own margins are trimmed. Its descendants render with the regular styles, so a
  // quote's paragraphs keep the gaps they have wherever the quote sits in the document.
  const endsDocument = trailing.nodes.has(node);
  const ownStyle = endsDocument ? trailing.style : style;
  const ownStyles = endsDocument ? trailing.styles : styles;

  const renderChildren = (childNode: ASTNode): ReactNode => {
    if (!childNode.children) return null;
    const keys = siblingKeys(childNode.children);
    return childNode.children.map((child, childIndex) => (
      <RenderNode
        key={keys[childIndex]}
        node={child}
        style={style}
        styles={styles}
        trailing={trailing}
        callbacks={callbacks}
        capabilities={capabilities}
        parentType={childNode.type}
        index={childIndex}
      />
    ));
  };

  return (
    <Renderer
      node={node}
      style={ownStyle}
      styles={ownStyles}
      parentType={parentType}
      index={index}
      endsDocument={endsDocument}
      callbacks={callbacks}
      capabilities={capabilities}
      renderChildren={renderChildren}
    />
  );
}
