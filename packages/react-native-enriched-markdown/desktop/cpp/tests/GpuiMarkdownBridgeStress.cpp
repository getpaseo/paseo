// Sanitizer stress test for the GPUI Markdown bridge.
//
// Run through run-sanitized.sh with -fsanitize=address or -fsanitize=thread. It drives the bridge
// the way the renderer does: real shadow nodes are measured on a layout thread (Yoga's measure
// callback) while the main thread serializes the props it mounts, and props are created and freed
// continuously, so a freed props block's address is reused by the next one.

#include "EnrichedMarkdownGpuiComponentDescriptors.h"
#include "GpuiMarkdownBridge.h"

#include <react/renderer/core/ComponentDescriptor.h>
#include <react/renderer/core/ShadowNodeFamily.h>
#include <react/utils/ContextContainer.h>

#include <atomic>
#include <cstdio>
#include <cstdlib>
#include <memory>
#include <string>
#include <thread>
#include <vector>

using namespace facebook::react;

namespace {

std::atomic<long> measurements{0};
std::atomic<long> mismatches{0};

// Each message links to a URL only it contains, so the snapshot the measure callback receives says
// which props it was built from. The expectation comes from the seed the message was made with, not
// from the bridge, so a stale cache entry for a props block whose address was reused is caught
// even when the bridge would agree with itself.
thread_local std::string expectedUrl;

std::string urlFor(int seed) {
  return "https://example.com/" + std::to_string(seed) + "\"";
}

std::string markdownFor(int seed) {
  return "Paragraph " + std::to_string(seed) + " with a [link](https://example.com/" +
      std::to_string(seed) + ").";
}

bool snapshotHasUrl(const char* snapshotJson, const std::string& url) {
  std::string unescaped;
  for (const char* c = snapshotJson; *c != '\0'; ++c) {
    if (*c != '\\') {
      unescaped.push_back(*c);
    }
  }
  return unescaped.find(url) != std::string::npos;
}

void measureFn(
    const char* snapshotJson,
    uint64_t /*contentHash*/,
    float /*minWidth*/,
    float /*minHeight*/,
    float maxWidth,
    float /*maxHeight*/,
    float* outWidth,
    float* outHeight) {
  measurements.fetch_add(1, std::memory_order_relaxed);
  if (!snapshotHasUrl(snapshotJson, expectedUrl)) {
    mismatches.fetch_add(1, std::memory_order_relaxed);
  }
  *outWidth = maxWidth;
  *outHeight = 20;
}

struct Fixture {
  std::shared_ptr<const ContextContainer> contextContainer = std::make_shared<ContextContainer>();
  EnrichedMarkdownTextComponentDescriptor descriptor{
      ComponentDescriptorParameters{EventDispatcher::Weak{}, contextContainer, nullptr}};
  std::atomic<Tag> nextTag{1};

  struct Message {
    std::string url;
    std::shared_ptr<const ShadowNode> node;
  };

  // Mirrors what the renderer does for a message: new props, wrapped in a shadow node.
  Message makeMessage(int seed) {
    auto props = std::shared_ptr<EnrichedMarkdownTextProps>(new EnrichedMarkdownTextProps());
    props->markdown = markdownFor(seed);
    props->markdownStyle.paragraph.fontSize = 15.4f;
    auto family = descriptor.createFamily(
        ShadowNodeFamilyFragment{nextTag.fetch_add(1), SurfaceId{1}, nullptr});
    ShadowNodeFragment fragment{.props = props};
    return Message{urlFor(seed), descriptor.createShadowNode(fragment, family)};
  }
};

Size measure(const Fixture::Message& message, float width) {
  expectedUrl = message.url;
  auto size = static_cast<const EnrichedMarkdownTextShadowNode&>(*message.node)
                  .measureContent(LayoutContext{}, LayoutConstraints{{0, 0}, {width, 1000}});
  return size;
}

} // namespace

int main() {
  rn_gpui_markdown_set_measure_fn(measureFn);
  Fixture fixture;

  // One message measured on the calling thread: a stack-use-after-return in the shadow node's
  // measure path is reported here, with no concurrency needed.
  {
    auto message = fixture.makeMessage(0);
    measure(message, 400);
    if (mismatches.load() != 0) {
      std::fprintf(stderr, "measure() saw a snapshot for other props\n");
      return 1;
    }
  }

  // The props are allocated apart from their control block: a make_shared block stays allocated for
  // as long as the bridge's cache holds a weak_ptr to it, so its address could never be reused.
  // Layout threads measure messages while the main thread mounts (serializes) them and replaces
  // them with new props, so freed props addresses are reused across the two paths.
  constexpr int layoutThreads = 4;
  constexpr int rounds = 4000;
  std::atomic<bool> stop{false};
  std::vector<std::thread> threads;

  for (int t = 0; t < layoutThreads; ++t) {
    threads.emplace_back([&, t] {
      for (int i = 0; i < rounds; ++i) {
        auto message = fixture.makeMessage(t * rounds + i);
        measure(message, 300 + static_cast<float>(i % 4) * 50);
        measure(message, 400);
      }
    });
  }

  std::thread mounter([&] {
    int seed = 0;
    while (!stop.load(std::memory_order_relaxed)) {
      auto props = std::shared_ptr<EnrichedMarkdownTextProps>(new EnrichedMarkdownTextProps());
      const int linkSeed = seed++ % 64;
      props->markdown = markdownFor(linkSeed);
      std::shared_ptr<const EnrichedMarkdownTextProps> mounted = props;
      auto json = rngpui::markdown::serializePropsJson(mounted, false);
      if (!snapshotHasUrl(json.c_str(), urlFor(linkSeed))) {
        mismatches.fetch_add(1, std::memory_order_relaxed);
      }
    }
  });

  for (auto& thread : threads) {
    thread.join();
  }
  stop.store(true);
  mounter.join();

  std::printf(
      "measurements=%ld mismatches=%ld\n", measurements.load(), mismatches.load());
  return mismatches.load() == 0 ? 0 : 1;
}
