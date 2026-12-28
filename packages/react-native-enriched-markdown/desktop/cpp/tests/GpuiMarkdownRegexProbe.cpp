// Runs GpuiMarkdownRegex.h from the command line. gpuiRegex.ts builds and drives it. Offsets are UTF-16 code
// units, so they compare directly with JavaScript string indices.
//
//   probe matches <pattern> <text>      prints "<start> <end>" for each match
//   probe variant <text> <pattern>...   prints the index of the first pattern found, or "none"

#include "../GpuiMarkdownRegex.h"

#include <iostream>

int main(int argc, char** argv) {
  const std::vector<std::string_view> args(argv + 1, argv + argc);
  std::vector<std::optional<boost::wregex>> regexes;
  const auto compile = [&regexes](std::string_view pattern) {
    regexes.push_back(markdown_regex::compileJsRegex(pattern, false, false));
    if (!regexes.back()) {
      std::cerr << "pattern did not compile: " << pattern << "\n";
    }
    return regexes.back().has_value();
  };

  if (args.size() == 3 && args[0] == "matches") {
    if (!compile(args[1])) {
      return 1;
    }
    for (const auto& range : markdown_regex::findLinkRanges(*regexes[0], args[2])) {
      std::cout << range.start << " " << range.end << "\n";
    }
    return 0;
  }

  if (args.size() >= 3 && args[0] == "variant") {
    for (size_t idx = 2; idx < args.size(); idx++) {
      if (!compile(args[idx])) {
        return 1;
      }
    }
    if (const auto idx = markdown_regex::firstMatchingRegex(regexes, args[1])) {
      std::cout << *idx << "\n";
    } else {
      std::cout << "none\n";
    }
    return 0;
  }

  std::cerr << "usage: probe matches <pattern> <text> | probe variant <text> <pattern>...\n";
  return 2;
}
