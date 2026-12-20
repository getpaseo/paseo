#pragma once

#include <tree_sitter/api.h>

#include <cstdint>
#include <memory>
#include <optional>
#include <regex>
#include <string>
#include <string_view>
#include <vector>

namespace Markdown {

struct QueryCapture {
  // Byte range in the source.
  uint32_t start;
  uint32_t end;
  // Both point into storage that outlives the query.
  std::string_view name;
  std::string_view nodeType;
};

// A grammar's highlight query, plus the two things the tree-sitter C API leaves
// to its host: text predicates (#match?, #eq?, #any-of?) and precedence between
// patterns that capture the same text.
class HighlightQuery {
 public:
  // Compiled once per language and reused. Returns nullptr when the query does
  // not compile against the grammar.
  static const HighlightQuery *forLanguage(const TSLanguage *language, const char *source);

  // The captures whose predicates hold, ordered so that painting them in turn
  // leaves the winner on top: wider before narrower, then on the same width a
  // pattern that says more about the tree over one that says less, then the
  // later pattern.
  std::vector<QueryCapture> captures(TSNode root, std::string_view code) const;

 private:
  struct TextPredicate {
    bool negated = false;
    uint32_t capture = 0;
    // Exactly one of these says what the captured text is compared with.
    std::optional<uint32_t> otherCapture;
    std::optional<std::regex> regex;
    std::vector<std::string> anyOf;
  };

  struct Pattern {
    std::vector<TextPredicate> predicates;
    // False when the pattern asks for something this host cannot answer.
    bool satisfiable = true;
    uint32_t depth = 0;
  };

  HighlightQuery(TSQuery *query, std::string_view source);
  Pattern readPattern(uint32_t index, std::string_view source) const;
  bool holds(const TextPredicate &predicate, const TSQueryMatch &match, std::string_view code) const;

  std::unique_ptr<TSQuery, decltype(&ts_query_delete)> query_;
  std::vector<Pattern> patterns_;
};

} // namespace Markdown
