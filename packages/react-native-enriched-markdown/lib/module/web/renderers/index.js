"use strict";

import { blockRenderers } from "./BlockRenderers.js";
import { inlineRenderers } from "./InlineRenderers.js";
import { listRenderers } from "./ListRenderers.js";
import { tableRenderers } from "./TableRenderers.js";
import { jsx as _jsx } from "react/jsx-runtime";
/**
 * Keys siblings by their type and their place among siblings of that type, so a custom code block
 * keeps its state when a block of another type is inserted above it.
 */
export function siblingKeys(nodes) {
  const counts = new Map();
  return nodes.map(node => {
    const place = counts.get(node.type) ?? 0;
    counts.set(node.type, place + 1);
    if (node.type === 'ListItem' && node.attributes?.isTask === 'true') {
      const taskId = node.attributes.taskIndex ?? place;
      return `task-${taskId}-${node.attributes.taskChecked}`;
    }
    return `${node.type}-${place}`;
  });
}
const RENDERERS = {
  ...blockRenderers,
  ...inlineRenderers,
  ...listRenderers,
  ...tableRenderers
};
export function RenderNode({
  node,
  style,
  styles,
  trailing,
  callbacks,
  capabilities,
  parentType,
  index
}) {
  const Renderer = RENDERERS[node.type];
  if (!Renderer) return null;

  // Only the node's own margins are trimmed. Its descendants render with the regular styles, so a
  // quote's paragraphs keep the gaps they have wherever the quote sits in the document.
  const endsDocument = trailing.nodes.has(node);
  const ownStyle = endsDocument ? trailing.style : style;
  const ownStyles = endsDocument ? trailing.styles : styles;
  const renderChildren = childNode => {
    if (!childNode.children) return null;
    const keys = siblingKeys(childNode.children);
    return childNode.children.map((child, childIndex) => /*#__PURE__*/_jsx(RenderNode, {
      node: child,
      style: style,
      styles: styles,
      trailing: trailing,
      callbacks: callbacks,
      capabilities: capabilities,
      parentType: childNode.type,
      index: childIndex
    }, keys[childIndex]));
  };
  return /*#__PURE__*/_jsx(Renderer, {
    node: node,
    style: ownStyle,
    styles: ownStyles,
    parentType: parentType,
    index: index,
    endsDocument: endsDocument,
    callbacks: callbacks,
    capabilities: capabilities,
    renderChildren: renderChildren
  });
}
//# sourceMappingURL=index.js.map