#include "CodeBlockHighlighter.hpp"

namespace Markdown {

namespace {

// Capture names are matched by their longest dotted prefix, so "variable.member"
// is a property while a bare "variable" is a variable. Names with no entry (for
// example "spell") paint nothing.
struct CaptureMapping {
  std::string_view prefix;
  HighlightTokenType type;
};

constexpr CaptureMapping kCaptureMappings[] = {
    {"keyword", HighlightTokenType::Keyword},
    {"conditional", HighlightTokenType::Keyword},
    {"repeat", HighlightTokenType::Keyword},
    {"include", HighlightTokenType::Keyword},
    {"exception", HighlightTokenType::Keyword},
    {"comment", HighlightTokenType::Comment},
    {"string", HighlightTokenType::String},
    {"character", HighlightTokenType::String},
    {"text.literal", HighlightTokenType::String},
    {"number", HighlightTokenType::Number},
    {"float", HighlightTokenType::Number},
    {"boolean", HighlightTokenType::Literal},
    {"constant", HighlightTokenType::Literal},
    {"string.special.symbol", HighlightTokenType::Literal},
    {"function", HighlightTokenType::Function},
    {"method", HighlightTokenType::Function},
    {"definition", HighlightTokenType::Definition},
    {"function.definition", HighlightTokenType::Definition},
    {"method.definition", HighlightTokenType::Definition},
    {"property.definition", HighlightTokenType::Definition},
    {"constructor", HighlightTokenType::ClassName},
    {"class", HighlightTokenType::ClassName},
    {"type.class", HighlightTokenType::ClassName},
    {"type", HighlightTokenType::Type},
    {"module", HighlightTokenType::Type},
    {"namespace", HighlightTokenType::Type},
    {"tag", HighlightTokenType::Tag},
    {"attribute", HighlightTokenType::Attribute},
    {"property", HighlightTokenType::Property},
    {"field", HighlightTokenType::Property},
    {"variable.member", HighlightTokenType::Property},
    {"string.special.key", HighlightTokenType::Property},
    {"variable", HighlightTokenType::Variable},
    {"parameter", HighlightTokenType::Variable},
    {"operator", HighlightTokenType::Operator},
    {"punctuation", HighlightTokenType::Punctuation},
    {"delimiter", HighlightTokenType::Punctuation},
    {"regexp", HighlightTokenType::Regexp},
    {"regex", HighlightTokenType::Regexp},
    {"string.regexp", HighlightTokenType::Regexp},
    {"string.regex", HighlightTokenType::Regexp},
    {"string.special.regex", HighlightTokenType::Regexp},
    {"escape", HighlightTokenType::Escape},
    {"string.escape", HighlightTokenType::Escape},
    {"meta", HighlightTokenType::Meta},
    {"preproc", HighlightTokenType::Meta},
    {"label", HighlightTokenType::Meta},
    {"tag.doctype", HighlightTokenType::Meta},
    {"keyword.directive", HighlightTokenType::Meta},
    {"heading", HighlightTokenType::Heading},
    {"title", HighlightTokenType::Heading},
    {"text.title", HighlightTokenType::Heading},
    {"markup.heading", HighlightTokenType::Heading},
    {"link_uri", HighlightTokenType::Link},
    {"link_text", HighlightTokenType::Link},
    {"text.uri", HighlightTokenType::Link},
    {"text.reference", HighlightTokenType::Link},
    {"markup.link", HighlightTokenType::Link},
    {"diff.plus", HighlightTokenType::DiffAddition},
    {"addition", HighlightTokenType::DiffAddition},
    {"markup.inserted", HighlightTokenType::DiffAddition},
    {"diff.minus", HighlightTokenType::DiffDeletion},
    {"deletion", HighlightTokenType::DiffDeletion},
    {"markup.deleted", HighlightTokenType::DiffDeletion},
};

} // namespace

std::optional<HighlightTokenType> highlightTokenTypeForCapture(std::string_view capture) {
  std::optional<HighlightTokenType> type;
  size_t best = 0;
  for (const CaptureMapping &mapping : kCaptureMappings) {
    const size_t length = mapping.prefix.size();
    // Prefixes match on dotted boundaries only, so "type" never swallows "typename".
    const bool matches = length <= capture.size() && capture.compare(0, length, mapping.prefix) == 0 &&
                         (length == capture.size() || capture[length] == '.');
    if (matches && length > best) {
      best = length;
      type = mapping.type;
    }
  }
  return type;
}

} // namespace Markdown

// Stub compiled when the syntax highlighting module is disabled. The real
// implementation defines the same symbols under ENRICHED_MARKDOWN_CODE_HIGHLIGHT,
// so exactly one definition exists in any build configuration.

#if !defined(ENRICHED_MARKDOWN_CODE_HIGHLIGHT)

namespace Markdown {

bool isLanguageSupported(const std::string & /*language*/) {
  return false;
}

std::optional<std::vector<HighlightToken>> highlightCode(const std::string & /*code*/,
                                                         const std::string & /*language*/,
                                                         HighlightLimits /*limits*/) {
  return std::nullopt;
}

} // namespace Markdown

#else

#include "CodeBlockLanguages.hpp"
#include "HighlightGrammars.hpp"
#include "HighlightQuery.hpp"

#include <tree_sitter/api.h>

#include <algorithm>
#include <memory>

namespace Markdown {

namespace {

const GrammarEntry *grammarFor(const std::string &language) {
  const std::string grammarId = canonicalGrammarId(language);
  return grammarId.empty() ? nullptr : findGrammar(grammarId.c_str());
}

bool withinLimits(const std::string &code, HighlightLimits limits) {
  if (code.size() > limits.maxBytes) {
    return false;
  }
  size_t lines = 1;
  for (char c : code) {
    if (c == '\n' && ++lines > limits.maxLines) {
      return false;
    }
  }
  return true;
}

// Precomputes, for every byte offset that starts a code point, the number of
// UTF-16 code units preceding it. Token boundaries always land on code-point
// boundaries, so mapping a byte offset is a single lookup. Astral code points
// (4-byte UTF-8) contribute a surrogate pair (+2).
std::vector<uint32_t> buildUtf16PrefixMap(const std::string &code) {
  const size_t n = code.size();
  std::vector<uint32_t> prefix(n + 1, 0);
  uint32_t units = 0;
  size_t i = 0;
  while (i < n) {
    unsigned char c = static_cast<unsigned char>(code[i]);
    size_t len;
    uint32_t width;
    if (c < 0x80) {
      len = 1;
      width = 1;
    } else if ((c >> 5) == 0x6) {
      len = 2;
      width = 1;
    } else if ((c >> 4) == 0xE) {
      len = 3;
      width = 1;
    } else if ((c >> 3) == 0x1E) {
      len = 4;
      width = 2;
    } else {
      len = 1;
      width = 1;
    }
    units += width;
    for (size_t k = 1; k <= len && i + k <= n; ++k) {
      prefix[i + k] = units;
    }
    i += len;
  }
  return prefix;
}

using ParserPtr = std::unique_ptr<TSParser, decltype(&ts_parser_delete)>;
using TreePtr = std::unique_ptr<TSTree, decltype(&ts_tree_delete)>;

constexpr int8_t kPlain = -1;

// The role a capture paints: kPlain clears, nullopt leaves what is there.
std::optional<int8_t> paintOf(const QueryCapture &capture) {
  // "embedded" and "none" mark code inside a string or block: they clear the
  // surrounding color so only what is captured within them shows.
  if (capture.name == "embedded" || capture.name == "none") {
    return kPlain;
  }
  // JavaScript names its regex literals only "string.special".
  const bool isRegex = capture.name == "string.special" && capture.nodeType == "regex";
  const auto type = isRegex ? HighlightTokenType::Regexp : highlightTokenTypeForCapture(capture.name);
  if (!type) {
    return std::nullopt;
  }
  return static_cast<int8_t>(*type);
}

// Paints the captures in order over one role per byte, so the last one wins.
// Regex literals are painted after everything else: a grammar captures their
// delimiters as operators, and a literal reads as one thing.
std::vector<int8_t> paint(const std::vector<QueryCapture> &captures, size_t size) {
  std::vector<int8_t> byteType(size, kPlain);
  const auto fill = [&byteType](const QueryCapture &capture, int8_t role) {
    std::fill(byteType.begin() + capture.start, byteType.begin() + capture.end, role);
  };
  constexpr auto kRegexp = static_cast<int8_t>(HighlightTokenType::Regexp);
  std::vector<const QueryCapture *> regexLiterals;
  for (const QueryCapture &capture : captures) {
    const auto role = paintOf(capture);
    if (role == kRegexp) {
      regexLiterals.push_back(&capture);
    } else if (role) {
      fill(capture, *role);
    }
  }
  for (const QueryCapture *literal : regexLiterals) {
    fill(*literal, kRegexp);
  }
  return byteType;
}

std::vector<HighlightToken> coalesce(const std::vector<int8_t> &byteType, const std::string &code) {
  const std::vector<uint32_t> u16 = buildUtf16PrefixMap(code);
  std::vector<HighlightToken> tokens;
  size_t b = 0;
  const size_t n = code.size();
  while (b < n) {
    if (byteType[b] == kPlain) {
      ++b;
      continue;
    }
    const int8_t type = byteType[b];
    const size_t runStart = b;
    while (b < n && byteType[b] == type) {
      ++b;
    }
    tokens.push_back({u16[runStart], u16[b], static_cast<HighlightTokenType>(type)});
  }
  return tokens;
}

} // namespace

bool isLanguageSupported(const std::string &language) {
  return grammarFor(language) != nullptr;
}

std::optional<std::vector<HighlightToken>> highlightCode(const std::string &code, const std::string &language,
                                                         HighlightLimits limits) {
  try {
    const GrammarEntry *grammar = grammarFor(language);
    if (grammar == nullptr || !withinLimits(code, limits)) {
      return std::nullopt;
    }

    ParserPtr parser(ts_parser_new(), ts_parser_delete);
    const TSLanguage *tsLanguage = grammar->language();
    if (!parser || tsLanguage == nullptr || !ts_parser_set_language(parser.get(), tsLanguage)) {
      return std::nullopt;
    }

    const HighlightQuery *query = HighlightQuery::forLanguage(tsLanguage, grammar->highlightsQuery);
    if (query == nullptr) {
      return std::nullopt;
    }

    TreePtr tree(ts_parser_parse_string(parser.get(), nullptr, code.c_str(), static_cast<uint32_t>(code.size())),
                 ts_tree_delete);
    if (!tree) {
      return std::nullopt;
    }

    const auto captures = query->captures(ts_tree_root_node(tree.get()), code);
    return coalesce(paint(captures, code.size()), code);
  } catch (...) {
    return std::nullopt;
  }
}

} // namespace Markdown

#endif
