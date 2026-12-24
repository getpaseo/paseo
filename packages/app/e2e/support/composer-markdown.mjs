/** Installs the DOM reader for the rendered Markdown composer, including source-offset selections. */
export function installMarkdownComposerReader() {
  const read = (root) => {
    let text = "";
    const points = [];
    const offsets = new Map();
    const remember = (node, offset) => {
      let values = offsets.get(node);
      if (!values) {
        values = [];
        offsets.set(node, values);
      }
      values[offset] = text.length;
    };
    const syntax = (value, point) => {
      for (let index = 0; index < value.length; index++) points[text.length + index] ??= point;
      text += value;
      points[text.length] ??= point;
    };
    const literal = (node, value, prefix, escape) => {
      remember(node, 0);
      for (let index = 0; index < value.length; index++) {
        const character = value[index];
        const blockStart = index === 0 || value[index - 1] === "\n";
        const special =
          /[\\`*_[\]<>&]/.test(character) ||
          (blockStart && /[#>+\-=]/.test(character)) ||
          (character === "." && /^\d+$/.test(value.slice(0, index)));
        if (escape && special) syntax("\\", [node, index]);
        points[text.length] = [node, index];
        remember(node, index);
        text += character;
        if (character === "\n" && prefix) syntax(prefix, [node, index + 1]);
      }
      remember(node, value.length);
      points[text.length] = [node, value.length];
    };
    const children = (node, separator, prefix, escape) => {
      Array.from(node.childNodes).forEach((child, index) => {
        if (index && separator) syntax(separator, [node, index]);
        remember(node, index);
        write(child, prefix, escape);
        remember(node, index + 1);
      });
    };
    const wrap = (node, open, close, prefix, escape) => {
      syntax(open, [node, 0]);
      children(node, "", prefix, escape);
      syntax(close, [node, node.childNodes.length]);
    };
    function writeLink(node, prefix, escape) {
      const href = (node.getAttribute("href") ?? "")
        .replaceAll("\\", "\\\\")
        .replaceAll("(", "\\(")
        .replaceAll(")", "\\)")
        .replaceAll(" ", "%20");
      const title = node.getAttribute("title");
      const suffix =
        title === null ? "" : ` "${title.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
      wrap(node, "[", `](${href}${suffix})`, prefix, escape);
    }
    function writeInlineCode(node, prefix) {
      const value = node.textContent ?? "";
      const longest = Array.from(value.matchAll(/`+/g)).reduce(
        (count, match) => Math.max(count, match[0].length),
        0,
      );
      const fence = "`".repeat(longest + 1);
      const padded =
        value.startsWith("`") ||
        value.endsWith("`") ||
        (value.startsWith(" ") && value.endsWith(" ") && value.trim());
      wrap(node, fence + (padded ? " " : ""), (padded ? " " : "") + fence, prefix, false);
    }
    function writeCodeBlock(node, prefix) {
      const code = node.querySelector("code") ?? node;
      const value = code.textContent ?? "";
      const longest = Array.from(value.matchAll(/`+/g)).reduce(
        (count, match) => Math.max(count, match[0].length),
        0,
      );
      const fence = "`".repeat(Math.max(3, longest + 1));
      const language =
        Array.from(code.classList)
          .find((name) => name.startsWith("language-"))
          ?.slice(9) ?? "";
      syntax(prefix + fence + language + "\n" + prefix, [code, 0]);
      children(code, "", prefix, false);
      syntax("\n" + prefix + fence, [code, code.childNodes.length]);
    }
    function writeList(node, prefix, escape, tag) {
      Array.from(node.children).forEach((item, index) => {
        if (index) syntax("\n", [node, index]);
        remember(node, index);
        const marker = tag === "ul" ? "- " : `${Number(node.getAttribute("start") ?? 1) + index}. `;
        write(item, prefix + marker, escape);
        remember(node, index + 1);
      });
    }
    function writeListItem(node, prefix, escape) {
      const continued = prefix.replace(/[^> ]/g, " ");
      Array.from(node.childNodes).forEach((child, index) => {
        if (index) syntax("\n" + continued.trimEnd() + "\n", [node, index]);
        remember(node, index);
        write(child, index ? continued : prefix, escape);
        remember(node, index + 1);
      });
    }
    function writeElement(node, prefix, escape) {
      const tag = node.tagName.toLowerCase();
      if (/^h[1-6]$/.test(tag)) {
        syntax(prefix + "#".repeat(Number(tag[1])) + " ", [node, 0]);
        children(node, "", prefix, escape);
        return;
      }
      switch (tag) {
        case "p":
          syntax(prefix, [node, 0]);
          children(node, "", prefix.replace(/[^> ]/g, " "), escape);
          break;
        case "strong":
          wrap(node, "**", "**", prefix, escape);
          break;
        case "em":
          wrap(node, "*", "*", prefix, escape);
          break;
        case "s":
          wrap(node, "~~", "~~", prefix, escape);
          break;
        case "a":
          writeLink(node, prefix, escape);
          break;
        case "code":
          writeInlineCode(node, prefix);
          break;
        case "pre":
          writeCodeBlock(node, prefix);
          break;
        case "ul":
        case "ol":
          writeList(node, prefix, escape, tag);
          break;
        case "li":
          writeListItem(node, prefix, escape);
          break;
        case "blockquote":
          children(node, "\n" + prefix + ">\n", prefix + "> ", escape);
          break;
        case "br":
          if (!node.classList.contains("ProseMirror-trailingBreak"))
            syntax("\n" + prefix, [
              node.parentNode,
              Array.from(node.parentNode.childNodes).indexOf(node),
            ]);
          break;
        case "hr":
          syntax("---", [node.parentNode, Array.from(node.parentNode.childNodes).indexOf(node)]);
          break;
        default:
          children(node, node === root ? "\n\n" : "", prefix, escape);
      }
    }
    const write = (node, prefix = "", escape = true) => {
      if (node.nodeType === Node.TEXT_NODE) {
        literal(node, node.textContent ?? "", prefix, escape);
        return;
      }
      if (!(node instanceof Element)) {
        children(node, "", prefix, escape);
        return;
      }
      const source = node.getAttribute("data-token-source");
      if (source !== null) {
        const parent = node.parentNode;
        const index = Array.from(parent.childNodes).indexOf(node);
        for (let offset = 0; offset < source.length; offset++)
          points[text.length + offset] = [parent, index + Number(offset * 2 >= source.length)];
        text += source;
        points[text.length] = [parent, index + 1];
        return;
      }
      writeElement(node, prefix, escape);
    };
    write(root);
    return { text, points, offsets };
  };
  window.__readMarkdownComposer = (element) => read(element).text;
  window.__selectMarkdownComposer = (element, selection) => {
    const result = read(element);
    const at = (offset) =>
      result.points[Math.max(0, Math.min(offset, result.text.length))] ?? [element, 0];
    const [anchor, anchorOffset] = at(selection.start);
    const [focus, focusOffset] = at(selection.end);
    document.getSelection()?.setBaseAndExtent(anchor, anchorOffset, focus, focusOffset);
    document.dispatchEvent(new Event("selectionchange"));
  };
  window.__markdownComposerSelection = (element) => {
    const selected = document.getSelection();
    if (
      !selected?.anchorNode ||
      !selected.focusNode ||
      !element.contains(selected.anchorNode) ||
      !element.contains(selected.focusNode)
    )
      return null;
    const { offsets } = read(element);
    const anchor = offsets.get(selected.anchorNode)?.[selected.anchorOffset] ?? 0;
    const focus = offsets.get(selected.focusNode)?.[selected.focusOffset] ?? 0;
    return { start: Math.min(anchor, focus), end: Math.max(anchor, focus) };
  };
}
