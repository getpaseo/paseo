"use strict";

import { blockRenderers } from "./BlockRenderers.js";
import { inlineRenderers } from "./InlineRenderers.js";
import { listRenderers } from "./ListRenderers.js";
import { tableRenderers } from "./TableRenderers.js";
import { jsx as _jsx } from "react/jsx-runtime";
function nodeKey(node, index) {
  if (node.type === 'ListItem' && node.attributes?.isTask === 'true') {
    const taskId = node.attributes.taskIndex ?? index;
    return `task-${taskId}-${node.attributes.taskChecked}`;
  }
  return index;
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
  const ownStyle = trailing?.nodes.has(node) ? trailing.style : style;
  const ownStyles = trailing?.nodes.has(node) ? trailing.styles : styles;
  const renderChildren = childNode => childNode.children?.map((child, childIndex) => /*#__PURE__*/_jsx(RenderNode, {
    node: child,
    style: style,
    styles: styles,
    trailing: trailing,
    callbacks: callbacks,
    capabilities: capabilities,
    parentType: childNode.type,
    index: childIndex
  }, nodeKey(child, childIndex))) ?? null;
  return /*#__PURE__*/_jsx(Renderer, {
    node: node,
    style: ownStyle,
    styles: ownStyles,
    parentType: parentType,
    index: index,
    callbacks: callbacks,
    capabilities: capabilities,
    renderChildren: renderChildren
  });
}
//# sourceMappingURL=index.js.map