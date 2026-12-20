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

// The measure callback receives the content hash of the props being measured. Each message knows
// the hash its own props serialize to, so the callback can tell a snapshot for other props (a stale
// cache entry for a props block whose address was reused) from the right one.
thread_local uint64_t expectedContentHash = 0;

void measureFn(
    const char* /*snapshotJson*/,
    uint64_t contentHash,
    float /*minWidth*/,
    float /*minHeight*/,
    float maxWidth,
    float /*maxHeight*/,
    float* outWidth,
    float* outHeight) {
  measurements.fetch_add(1, std::memory_order_relaxed);
  if (contentHash != expectedContentHash) {
    mismatches.fetch_add(1, std::memory_order_relaxed);
  }
  *outWidth = maxWidth;
  *outHeight = 20;
}

uint64_t contentHashOf(const std::string& snapshotJson) {
  const std::string key = "\"contentHash\":";
  return std::strtoull(snapshotJson.c_str() + snapshotJson.find(key) + key.size(), nullptr, 10);
}

std::string markdownFor(int seed) {
  return "Paragraph " + std::to_string(seed) + " with a [link](https://example.com/" +
      std::to_string(seed) + ").";
}

struct Fixture {
  std::shared_ptr<const ContextContainer> contextContainer = std::make_shared<ContextContainer>();
  EnrichedMarkdownTextComponentDescriptor descriptor{
      ComponentDescriptorParameters{EventDispatcher::Weak{}, contextContainer, nullptr}};
  std::atomic<Tag> nextTag{1};

  struct Message {
    uint64_t contentHash;
    std::shared_ptr<const ShadowNode> node;
  };

  // Mirrors what the renderer does for a message: new props, wrapped in a shadow node.
  Message makeMessage(int seed) {
    auto props = std::make_shared<EnrichedMarkdownTextProps>();
    props->markdown = markdownFor(seed);
    props->markdownStyle.paragraph.fontSize = 15.4f;
    auto family = descriptor.createFamily(
        ShadowNodeFamilyFragment{nextTag.fetch_add(1), SurfaceId{1}, nullptr});
    ShadowNodeFragment fragment{.props = props};
    std::shared_ptr<const EnrichedMarkdownTextProps> mounted = props;
    return Message{
        contentHashOf(rngpui::markdown::serializePropsJson(mounted, false)),
        descriptor.createShadowNode(fragment, family)};
  }
};

Size measure(const Fixture::Message& message, float width) {
  expectedContentHash = message.contentHash;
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
      auto props = std::make_shared<EnrichedMarkdownTextProps>();
      props->markdown = markdownFor(seed++ % 64);
      std::shared_ptr<const EnrichedMarkdownTextProps> mounted = props;
      auto json = rngpui::markdown::serializePropsJson(mounted, false);
      if (contentHashOf(json) == 0) {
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
