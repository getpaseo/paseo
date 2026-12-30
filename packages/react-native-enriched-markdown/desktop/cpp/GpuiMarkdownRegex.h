#pragma once

// JavaScript link patterns on Boost.Regex. Header-only so a test can run exactly what the bridge
// runs with only Boost and the parser's headers.

#ifndef BOOST_ALL_NO_LIB
#define BOOST_ALL_NO_LIB 1
#endif
#include "TextLinkRecognizer.hpp"

#include <boost/regex.hpp>

#include <cstddef>
#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace markdown_regex {

inline void utf8ToWideWithUtf16Offsets(
    std::string_view utf8,
    std::wstring& wide,
    std::vector<size_t>& utf16ByWideIdx) {
  wide.clear();
  utf16ByWideIdx.clear();
  wide.reserve(utf8.size());
  utf16ByWideIdx.reserve(utf8.size() + 1);

  size_t i = 0;
  size_t u16 = 0;
  const unsigned char* bytes = reinterpret_cast<const unsigned char*>(utf8.data());
  const size_t n = utf8.size();

  auto pushCodepoint = [&](uint32_t cp) {
    uint32_t units = cp > 0xFFFF ? 2u : 1u;
    if constexpr (sizeof(wchar_t) == 2) {
      if (cp <= 0xFFFF) {
        utf16ByWideIdx.push_back(u16);
        wide.push_back(static_cast<wchar_t>(cp));
      } else {
        uint32_t v = cp - 0x10000;
        utf16ByWideIdx.push_back(u16);
        wide.push_back(static_cast<wchar_t>(0xD800 + (v >> 10)));
        utf16ByWideIdx.push_back(u16 + 1);
        wide.push_back(static_cast<wchar_t>(0xDC00 + (v & 0x3FF)));
      }
    } else {
      utf16ByWideIdx.push_back(u16);
      wide.push_back(static_cast<wchar_t>(cp));
    }
    u16 += units;
  };

  while (i < n) {
    unsigned char c = bytes[i];
    if (c < 0x80) {
      pushCodepoint(c);
      i += 1;
    } else if ((c & 0xE0) == 0xC0 && i + 1 < n && (bytes[i + 1] & 0xC0) == 0x80) {
      uint32_t cp = ((c & 0x1F) << 6) | (bytes[i + 1] & 0x3F);
      pushCodepoint(cp);
      i += 2;
    } else if (
        (c & 0xF0) == 0xE0 && i + 2 < n && (bytes[i + 1] & 0xC0) == 0x80 &&
        (bytes[i + 2] & 0xC0) == 0x80) {
      uint32_t cp = ((c & 0x0F) << 12) | ((bytes[i + 1] & 0x3F) << 6) | (bytes[i + 2] & 0x3F);
      pushCodepoint(cp);
      i += 3;
    } else if (
        (c & 0xF8) == 0xF0 && i + 3 < n && (bytes[i + 1] & 0xC0) == 0x80 &&
        (bytes[i + 2] & 0xC0) == 0x80 && (bytes[i + 3] & 0xC0) == 0x80) {
      uint32_t cp = ((c & 0x07) << 18) | ((bytes[i + 1] & 0x3F) << 12) |
                    ((bytes[i + 2] & 0x3F) << 6) | (bytes[i + 3] & 0x3F);
      pushCodepoint(cp);
      i += 4;
    } else {
      pushCodepoint(0xFFFD);
      i += 1;
    }
  }
  utf16ByWideIdx.push_back(u16);
}

/**
 * Rewrites JavaScript's `\uXXXX` as `\x{XXXX}`. Boost reads `\u` as "any uppercase letter", which
 * silently changes what a pattern matches. Each escape stays one UTF-16 code unit.
 */
inline std::wstring jsToBoostPattern(std::wstring_view pattern) {
  constexpr std::wstring_view kHexDigits = L"0123456789ABCDEFabcdef";
  std::wstring out;
  out.reserve(pattern.size());
  for (size_t i = 0; i < pattern.size(); i++) {
    if (pattern[i] != L'\\' || i + 1 == pattern.size()) {
      out.push_back(pattern[i]);
      continue;
    }
    const std::wstring_view hex = pattern.substr(i + 2, 4);
    if (pattern[i + 1] == L'u' && hex.size() == 4 &&
        hex.find_first_not_of(kHexDigits) == std::wstring_view::npos) {
      out.append(L"\\x{").append(hex).push_back(L'}');
      i += 5;
    } else {
      // Take the pair together, so the second backslash of `\\` never starts an escape.
      out.append(pattern.substr(i, 2));
      i++;
    }
  }
  return out;
}

inline boost::regex_constants::syntax_option_type boostFlagsForJs(
    bool caseInsensitive,
    bool dotAll) {
  auto syntax = boost::regex_constants::perl | boost::regex_constants::no_mod_s |
                boost::regex_constants::no_mod_m;
  if (caseInsensitive) {
    syntax |= boost::regex_constants::icase;
  }
  if (dotAll) {
    syntax &= ~boost::regex_constants::no_mod_s;
  }
  return syntax;
}

inline std::optional<boost::wregex> compileJsRegex(
    std::string_view pattern,
    bool caseInsensitive,
    bool dotAll) {
  if (pattern.empty()) {
    return std::nullopt;
  }
  try {
    std::wstring widePattern;
    std::vector<size_t> dummy;
    utf8ToWideWithUtf16Offsets(pattern, widePattern, dummy);
    return boost::wregex(jsToBoostPattern(widePattern), boostFlagsForJs(caseInsensitive, dotAll));
  } catch (...) {
    return std::nullopt;
  }
}

/** Non-empty matches of `regex` in `utf8`, in order, as UTF-16 ranges that do not overlap. */
inline std::vector<Markdown::TextRange> findLinkRanges(
    const boost::wregex& regex,
    std::string_view utf8) {
  std::vector<Markdown::TextRange> ranges;
  if (utf8.empty()) {
    return ranges;
  }
  std::wstring wide;
  std::vector<size_t> utf16Map;
  utf8ToWideWithUtf16Offsets(utf8, wide, utf16Map);
  try {
    boost::wsregex_iterator it(wide.begin(), wide.end(), regex);
    boost::wsregex_iterator end;
    size_t lastEnd = 0;
    for (; it != end; ++it) {
      if ((*it).length() <= 0) {
        continue;
      }
      size_t ws = static_cast<size_t>((*it).position());
      size_t we = ws + static_cast<size_t>((*it).length());
      if (ws >= utf16Map.size() || we >= utf16Map.size()) {
        continue;
      }
      size_t u16Start = utf16Map[ws];
      size_t u16End = utf16Map[we];
      if (u16Start >= lastEnd && u16End > u16Start) {
        ranges.push_back({u16Start, u16End});
        lastEnd = u16End;
      }
    }
  } catch (...) {
  }
  return ranges;
}

/** Whether `regex` finds a non-empty match in `utf8`. */
inline bool hasNonEmptyMatch(const boost::wregex& regex, std::string_view utf8) {
  if (utf8.empty()) {
    return false;
  }
  std::wstring wide;
  std::vector<size_t> utf16Map;
  utf8ToWideWithUtf16Offsets(utf8, wide, utf16Map);
  try {
    boost::wsmatch m;
    return boost::regex_search(wide, m, regex) && m.length() > 0;
  } catch (...) {
    return false;
  }
}

/** Index of the first pattern found in `utf8`, in declaration order. */
inline std::optional<size_t> firstMatchingRegex(
    const std::vector<std::optional<boost::wregex>>& regexes,
    std::string_view utf8) {
  std::wstring wide;
  std::vector<size_t> utf16Map;
  utf8ToWideWithUtf16Offsets(utf8, wide, utf16Map);
  for (size_t idx = 0; idx < regexes.size(); idx++) {
    if (!regexes[idx]) {
      continue;
    }
    try {
      boost::wsmatch m;
      if (boost::regex_search(wide, m, *regexes[idx])) {
        return idx;
      }
    } catch (...) {
    }
  }
  return std::nullopt;
}

} // namespace markdown_regex
