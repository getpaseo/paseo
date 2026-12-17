"use strict";

import { Children, useState, useEffect } from 'react';
import { extractNodeText } from "../utils.js";
import { listItemStyle, checkedTaskTextStyle } from "../styles.js";
import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
const NESTED_LIST_TYPES = new Set(['UnorderedList', 'OrderedList']);
function ListRenderer({
  node,
  styles,
  parentType,
  renderChildren,
  listTag: ListTag
}) {
  const isNested = parentType === 'ListItem';
  const hasTaskChild = !isNested && node.children?.some(child => child.attributes?.isTask === 'true');
  const resolvedStyle = isNested ? styles.listNested : hasTaskChild ? styles.listTask : styles.list;
  return /*#__PURE__*/_jsx(ListTag, {
    start: ListTag === 'ol' ? Number(node.attributes?.start ?? 1) : undefined,
    style: resolvedStyle,
    children: renderChildren(node)
  });
}
function UnorderedListRenderer(props) {
  return /*#__PURE__*/_jsx(ListRenderer, {
    ...props,
    listTag: "ul"
  });
}
function OrderedListRenderer(props) {
  return /*#__PURE__*/_jsx(ListRenderer, {
    ...props,
    listTag: "ol"
  });
}
function isNestedList(child) {
  return NESTED_LIST_TYPES.has(child.type);
}
function ListItemRenderer({
  node,
  style,
  styles,
  index,
  callbacks,
  capabilities,
  renderChildren
}) {
  const isTask = node.attributes?.isTask === 'true';
  const initialChecked = node.attributes?.taskChecked === 'true';
  const taskText = isTask ? extractNodeText(node) : '';
  const [isChecked, setIsChecked] = useState(initialChecked);
  useEffect(() => {
    setIsChecked(initialChecked);
  }, [initialChecked]);
  const handleChange = () => {
    if (!capabilities.enableTaskListItemToggle) return;
    const taskIndex = node.attributes?.taskIndex;
    if (taskIndex === undefined) return;
    const newChecked = !isChecked;
    setIsChecked(newChecked);
    callbacks.onTaskListItemPress?.({
      index: taskIndex,
      checked: newChecked,
      text: taskText
    });
  };
  const checkedStyle = isTask && isChecked ? checkedTaskTextStyle(style) : undefined;

  // A leading paragraph shares the marker's line. Everything after it, including a paragraph
  // written below a nested list, follows in the order it was written.
  const startsWithNestedList = node.children?.[0] !== undefined && isNestedList(node.children[0]);
  const [lead, ...rest] = Children.toArray(renderChildren(node));
  const marked = startsWithNestedList ? undefined : lead;
  const below = startsWithNestedList ? [lead, ...rest] : rest;
  return /*#__PURE__*/_jsxs("li", {
    style: listItemStyle(style, isTask, (index ?? 0) === 0),
    children: [/*#__PURE__*/_jsxs("span", {
      style: checkedStyle,
      children: [isTask && /*#__PURE__*/_jsx("input", {
        type: "checkbox",
        checked: isChecked,
        onChange: handleChange,
        readOnly: !capabilities.enableTaskListItemToggle,
        "aria-disabled": capabilities.enableTaskListItemToggle ? undefined : true,
        style: capabilities.enableTaskListItemToggle ? styles.taskCheckbox : styles.taskCheckboxDisabled,
        "aria-label": `Task: ${taskText}`
      }), marked]
    }), below]
  });
}
export const listRenderers = {
  UnorderedList: UnorderedListRenderer,
  OrderedList: OrderedListRenderer,
  ListItem: ListItemRenderer
};
//# sourceMappingURL=ListRenderers.js.map
