#pragma once

#include <cstddef>
#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

// Shared seam for optional syntax highlighting of fenced code blocks.
//
// The real implementation is compiled only when ENRICHED_MARKDOWN_CODE_HIGHLIGHT
// is defined by the build. Without the flag the stub in CodeBlockHighlighter.cpp
// reports every language as unsupported and platform callers keep the plain uncolored rendering, so
// the absent module degrades to the default code block appearance. The same
// fallback applies at runtime when a language has no compiled grammar or
// highlighting fails.
//
// The seam returns semantic tokens instead of a platform text type on
// purpose. Platform adapters map token types to foreground colors and apply
// them to their attributed string. Since foreground color never affects text
// metrics, the block height measured from the plain string is guaranteed to
// match the drawn height regardless of what an implementation returns.
//
// Token offsets are UTF-16 code units into the code string, because both
// Android (Spannable) and iOS (NSAttributedString) address text in UTF-16.
// Implementations are responsible for converting tree-sitter byte offsets.
//
// Token types are the roles of Paseo's syntax themes. tree-sitter capture names
// are folded onto them by highlightTokenTypeForCapture.
//
// Both markdown flavors call this seam: the github flavor highlights the code
// string in its container view, and the commonmark renderers
// (CodeBlockRenderer.kt / CodeBlockRenderer.m) apply the tokens to their
// content range through the platform adapters.

namespace Markdown {

// The values cross the JNI, GPUI and TurboModule boundaries as plain integers and
// match the order of CODE_HIGHLIGHT_ROLES in src/codeHighlightRoles.ts.
// ClassName avoids Objective-C's `Class`.
enum class HighlightTokenType : uint8_t {
    Keyword = 0,
    Comment = 1,
    String = 2,
    Number = 3,
    Literal = 4,
    Function = 5,
    Definition = 6,
    ClassName = 7,
    Type = 8,
    Tag = 9,
    Attribute = 10,
    Property = 11,
    Variable = 12,
    Operator = 13,
    Punctuation = 14,
    Regexp = 15,
    Escape = 16,
    Meta = 17,
    Heading = 18,
    Link = 19,
    DiffAddition = 20,
    DiffDeletion = 21,
};

constexpr size_t kHighlightTokenTypeCount = static_cast<size_t>(HighlightTokenType::DiffDeletion) + 1;

struct HighlightToken {
    uint32_t start;
    uint32_t end;
    HighlightTokenType type;
};

// The largest input worth parsing synchronously. Anything past it stays plain.
struct HighlightLimits {
    size_t maxBytes;
    size_t maxLines;
};

// Markdown code blocks are re-highlighted on the main thread as a message streams.
constexpr HighlightLimits kCodeBlockLimits{50 * 1024, 2000};
// A source file opened in a viewer is highlighted once, and may be far longer.
constexpr HighlightLimits kSourceFileLimits{1024 * 1024, SIZE_MAX};

// The role a highlight query capture paints, nullopt for captures that paint none.
std::optional<HighlightTokenType> highlightTokenTypeForCapture(std::string_view capture);

// Whether a grammar for this fence info string or language id is compiled in.
bool isLanguageSupported(const std::string& language);

// code is the UTF-8 code block content without the fence lines; language is
// the fence info string (for example "python"). Returns nullopt whenever the
// code cannot be highlighted: module compiled out, unknown language, over the
// limits, or a parse failure.
std::optional<std::vector<HighlightToken>> highlightCode(const std::string& code, const std::string& language,
                                                         HighlightLimits limits = kCodeBlockLimits);

} // namespace Markdown
