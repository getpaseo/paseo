module.exports = {
  dependency: {
    platforms: {
      desktop: {
        crate: "rn-gpui-rich-prompt",
        hostComponents: [{ name: "PaseoPromptEditorView", measured: true }],
      },
    },
  },
};
