#include "HighlightQuery.hpp"

// Compiled out with the rest of highlighting: the tree-sitter headers and runtime
// are only present when the module is enabled.
#if defined(ENRICHED_MARKDOWN_CODE_HIGHLIGHT)

#include <algorithm>
#include <cstring>
#include <mutex>
#include <unordered_map>

namespace Markdown {

namespace {

// libstdc++ backtracks recursively, so a regex over an arbitrarily long token can
// overflow the stack. The vendored predicates test identifiers, far below this.
constexpr size_t kMaxRegexInput = 1024;

std::string_view textOf(TSNode node, std::string_view code) {
  const uint32_t start = ts_node_start_byte(node);
  const uint32_t end = ts_node_end_byte(node);
  if (start > end || end > code.size()) {
    return {};
  }
  return code.substr(start, end - start);
}

// How deeply a pattern's source nests named nodes. `(identifier)` is 1,
// `(call_expression function: (identifier))` is 2, a bare `"if"` is 0. Grouping
// parentheses and predicates describe no node and do not count.
uint32_t nodeDepth(std::string_view pattern) {
  uint32_t depth = 0;
  uint32_t deepest = 0;
  std::vector<bool> opensNode;
  for (size_t i = 0; i < pattern.size(); ++i) {
    const char c = pattern[i];
    if (c == '"') {
      for (++i; i < pattern.size() && pattern[i] != '"'; ++i) {
        if (pattern[i] == '\\') {
          ++i;
        }
      }
    } else if (c == ';') {
      while (i < pattern.size() && pattern[i] != '\n') {
        ++i;
      }
    } else if (c == '(') {
      const char next = i + 1 < pattern.size() ? pattern[i + 1] : '\0';
      const bool isNode = next == '_' || (next >= 'a' && next <= 'z') || (next >= 'A' && next <= 'Z');
      opensNode.push_back(isNode);
      if (isNode) {
        deepest = std::max(deepest, ++depth);
      }
    } else if (c == ')' && !opensNode.empty()) {
      if (opensNode.back()) {
        --depth;
      }
      opensNode.pop_back();
    }
  }
  return deepest;
}

} // namespace

const HighlightQuery *HighlightQuery::forLanguage(const TSLanguage *language, const char *source) {
  static std::mutex mutex;
  // A cached nullptr marks a query that failed to compile so it is not retried.
  static std::unordered_map<const TSLanguage *, std::unique_ptr<HighlightQuery>> cache;

  std::lock_guard<std::mutex> lock(mutex);
  auto found = cache.find(language);
  if (found != cache.end()) {
    return found->second.get();
  }

  uint32_t errorOffset = 0;
  TSQueryError errorType = TSQueryErrorNone;
  TSQuery *query = ts_query_new(language, source, static_cast<uint32_t>(std::strlen(source)), &errorOffset, &errorType);
  std::unique_ptr<HighlightQuery> compiled(query == nullptr ? nullptr : new HighlightQuery(query, source));
  return cache.emplace(language, std::move(compiled)).first->second.get();
}

HighlightQuery::HighlightQuery(TSQuery *query, std::string_view source) : query_(query, ts_query_delete) {
  const uint32_t count = ts_query_pattern_count(query);
  patterns_.reserve(count);
  for (uint32_t index = 0; index < count; ++index) {
    patterns_.push_back(readPattern(index, source));
  }
}

HighlightQuery::Pattern HighlightQuery::readPattern(uint32_t index, std::string_view source) const {
  Pattern pattern;
  const uint32_t startByte = ts_query_start_byte_for_pattern(query_.get(), index);
  const uint32_t endByte = ts_query_end_byte_for_pattern(query_.get(), index);
  pattern.depth = nodeDepth(source.substr(startByte, endByte - startByte));

  uint32_t stepCount = 0;
  const TSQueryPredicateStep *steps = ts_query_predicates_for_pattern(query_.get(), index, &stepCount);
  const auto stringAt = [this](uint32_t id) {
    uint32_t length = 0;
    const char *value = ts_query_string_value_for_id(query_.get(), id, &length);
    return std::string(value, length);
  };

  // `#is-not? local` needs scope tracking we do not do. A pattern guarded by
  // nothing else would paint every identifier it names, so it is dropped.
  bool needsScopes = false;
  for (uint32_t first = 0; first < stepCount;) {
    uint32_t last = first;
    while (last < stepCount && steps[last].type != TSQueryPredicateStepTypeDone) {
      ++last;
    }
    const std::string name = stringAt(steps[first].value_id);
    const TSQueryPredicateStep *args = steps + first + 1;
    const uint32_t argCount = last - first - 1;
    first = last + 1;

    if (name == "is-not?") {
      needsScopes = true;
      continue;
    }
    if (name.empty() || name.back() != '?') {
      continue; // A directive such as #set!, not a condition.
    }

    TextPredicate predicate;
    predicate.negated = name.rfind("not-", 0) == 0;
    const std::string test = predicate.negated ? name.substr(4) : name;
    if (argCount < 2 || args[0].type != TSQueryPredicateStepTypeCapture) {
      pattern.satisfiable = false;
      continue;
    }
    predicate.capture = args[0].value_id;
    if (test == "eq?" && args[1].type == TSQueryPredicateStepTypeCapture) {
      predicate.otherCapture = args[1].value_id;
    } else if (test == "match?") {
      try {
        predicate.regex.emplace(stringAt(args[1].value_id));
      } catch (const std::regex_error &) {
        pattern.satisfiable = false;
        continue;
      }
    } else if (test == "eq?" || test == "any-of?") {
      for (uint32_t i = 1; i < argCount; ++i) {
        predicate.anyOf.push_back(stringAt(args[i].value_id));
      }
    } else {
      pattern.satisfiable = false;
      continue;
    }
    pattern.predicates.push_back(std::move(predicate));
  }

  if (needsScopes && pattern.predicates.empty()) {
    pattern.satisfiable = false;
  }
  return pattern;
}

bool HighlightQuery::holds(const TextPredicate &predicate, const TSQueryMatch &match, std::string_view code) const {
  const auto passes = [&](std::string_view text) {
    if (predicate.regex) {
      return text.size() <= kMaxRegexInput && std::regex_search(text.begin(), text.end(), *predicate.regex);
    }
    if (predicate.otherCapture) {
      for (uint16_t i = 0; i < match.capture_count; ++i) {
        if (match.captures[i].index == *predicate.otherCapture) {
          return text == textOf(match.captures[i].node, code);
        }
      }
      return false;
    }
    return std::find(predicate.anyOf.begin(), predicate.anyOf.end(), text) != predicate.anyOf.end();
  };

  for (uint16_t i = 0; i < match.capture_count; ++i) {
    if (match.captures[i].index == predicate.capture &&
        passes(textOf(match.captures[i].node, code)) == predicate.negated) {
      return false;
    }
  }
  return true;
}

std::vector<QueryCapture> HighlightQuery::captures(TSNode root, std::string_view code) const {
  struct Ranked {
    QueryCapture capture;
    uint32_t depth;
    uint16_t pattern;
  };

  std::unique_ptr<TSQueryCursor, decltype(&ts_query_cursor_delete)> cursor(ts_query_cursor_new(),
                                                                          ts_query_cursor_delete);
  if (!cursor) {
    return {};
  }
  ts_query_cursor_exec(cursor.get(), query_.get(), root);

  std::vector<Ranked> ranked;
  TSQueryMatch match;
  while (ts_query_cursor_next_match(cursor.get(), &match)) {
    const Pattern &pattern = patterns_[match.pattern_index];
    const bool applies =
        pattern.satisfiable && std::all_of(pattern.predicates.begin(), pattern.predicates.end(),
                                           [&](const TextPredicate &p) { return holds(p, match, code); });
    if (!applies) {
      continue;
    }
    for (uint16_t i = 0; i < match.capture_count; ++i) {
      const TSQueryCapture &capture = match.captures[i];
      const uint32_t start = ts_node_start_byte(capture.node);
      const uint32_t end = ts_node_end_byte(capture.node);
      if (end <= start || end > code.size()) {
        continue;
      }
      uint32_t length = 0;
      const char *name = ts_query_capture_name_for_id(query_.get(), capture.index, &length);
      ranked.push_back({{start, end, std::string_view(name, length), ts_node_type(capture.node)},
                        pattern.depth,
                        match.pattern_index});
    }
  }

  std::stable_sort(ranked.begin(), ranked.end(), [](const Ranked &a, const Ranked &b) {
    const uint32_t widthA = a.capture.end - a.capture.start;
    const uint32_t widthB = b.capture.end - b.capture.start;
    if (widthA != widthB) {
      return widthA > widthB;
    }
    if (a.depth != b.depth) {
      return a.depth < b.depth;
    }
    return a.pattern < b.pattern;
  });

  std::vector<QueryCapture> ordered;
  ordered.reserve(ranked.size());
  for (const Ranked &entry : ranked) {
    ordered.push_back(entry.capture);
  }
  return ordered;
}

} // namespace Markdown

#endif
