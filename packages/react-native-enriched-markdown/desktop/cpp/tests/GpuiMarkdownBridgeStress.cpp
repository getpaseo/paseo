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

// Only AddressSanitizer and ThreadSanitizer count the heap.
#if defined(__SANITIZE_ADDRESS__) || defined(__SANITIZE_THREAD__)
#define ENRICHED_MARKDOWN_STRESS_COUNTS_HEAP 1
#elif defined(__has_feature)
#if __has_feature(address_sanitizer) || __has_feature(thread_sanitizer)
#define ENRICHED_MARKDOWN_STRESS_COUNTS_HEAP 1
#endif
#endif
#ifdef ENRICHED_MARKDOWN_STRESS_COUNTS_HEAP
// Exported by the sanitizer runtime. GCC ships no header that declares it.
extern "C" size_t __sanitizer_get_current_allocated_bytes();
#endif

#include <atomic>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <string>
#include <thread>
#include <vector>

using namespace facebook::react;

namespace {

std::atomic<long> measurements{0};
std::atomic<long> mounts{0};
std::atomic<long> mismatches{0};

// Each message links to a URL only it contains, so the snapshot the measure callback receives says
// which props it was built from. The expectation comes from the seed the message was made with, not
// from the bridge, so a stale cache entry for a props block whose address was reused is caught
// even when the bridge would agree with itself.
thread_local std::string expectedUrl;
thread_local std::string lastSnapshot;
thread_local uint64_t lastContentHash = 0;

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

uint64_t snapshotContentHash(const char* snapshotJson) {
  const std::string key = "\"contentHash\":";
  const char* at = std::strstr(snapshotJson, key.c_str());
  return at == nullptr ? 0 : std::strtoull(at + key.size(), nullptr, 10);
}

void measureFn(
    const char* snapshotJson,
    uint64_t contentHash,
    float /*minWidth*/,
    float /*minHeight*/,
    float maxWidth,
    float /*maxHeight*/,
    float* outWidth,
    float* outHeight) {
  measurements.fetch_add(1, std::memory_order_relaxed);
  lastSnapshot = snapshotJson;
  lastContentHash = contentHash;
  // The renderer finds the parsed snapshot by this hash before it reads the JSON, so it has to be
  // the hash the snapshot carries.
  if (snapshotContentHash(snapshotJson) != contentHash) {
    mismatches.fetch_add(1, std::memory_order_relaxed);
  }
  if (!snapshotHasUrl(snapshotJson, expectedUrl)) {
    mismatches.fetch_add(1, std::memory_order_relaxed);
  }
  *outWidth = maxWidth;
  *outHeight = 20;
}

// Counts the blocks it handed out and has not had back. allocate_shared puts the props and their
// control block in one, as make_shared does, so it comes back only once no weak_ptr is left.
template <typename T>
struct CountingAllocator {
  using value_type = T;
  std::atomic<int>* blocks;

  explicit CountingAllocator(std::atomic<int>* counter) : blocks(counter) {}
  template <typename U>
  CountingAllocator(const CountingAllocator<U>& other) : blocks(other.blocks) {}

  T* allocate(size_t count) {
    blocks->fetch_add(1);
    return std::allocator<T>{}.allocate(count);
  }
  void deallocate(T* pointer, size_t count) {
    blocks->fetch_sub(1);
    std::allocator<T>{}.deallocate(pointer, count);
  }
  template <typename U>
  bool operator==(const CountingAllocator<U>& other) const {
    return blocks == other.blocks;
  }
};

// Builds a message's snapshot the way mounting it does, then unmounts it.
std::string mountAndUnmount(const std::string& markdown, float fontSize, bool selectable = true) {
  auto props = std::shared_ptr<EnrichedMarkdownTextProps>(new EnrichedMarkdownTextProps());
  props->markdown = markdown;
  props->markdownStyle.paragraph.fontSize = fontSize;
  props->selectable = selectable;
  return rngpui::markdown::serializePropsJson(
      std::shared_ptr<const EnrichedMarkdownTextProps>(props));
}

bool unmountedPropsAreReleased() {
  // Static: the bridge's cache gives its last block back at exit.
  static std::atomic<int> blocks{0};
  for (int i = 0; i < 100; ++i) {
    auto props = std::allocate_shared<EnrichedMarkdownTextProps>(
        CountingAllocator<EnrichedMarkdownTextProps>{&blocks});
    props->markdown = markdownFor(1000 + i);
    rngpui::markdown::serializePropsJson(std::shared_ptr<const EnrichedMarkdownTextProps>(props));
  }
  // The last one is released when the next message is built.
  return blocks.load() <= 1;
}

bool unmountedSnapshotsStayWithinBudget() {
#ifdef ENRICHED_MARKDOWN_STRESS_COUNTS_HEAP
  const size_t before = __sanitizer_get_current_allocated_bytes();
  for (int i = 0; i < 300; ++i) {
    mountAndUnmount(std::string(32 * 1024, 'a') + std::to_string(i), 15.0f);
  }
  const size_t kept = __sanitizer_get_current_allocated_bytes() - before;
  std::printf("kept after 300 unmounted 32 KiB messages: %zu bytes\n", kept);
  return kept < 8 * 1024 * 1024;
#else
  return true;
#endif
}

// A cached snapshot must never stand in for the same text under another style or option.
bool everyChangeIsAnotherSnapshot() {
  const std::string markdown = markdownFor(2000);
  const std::string original = mountAndUnmount(markdown, 15.0f);
  const std::string restyled = mountAndUnmount(markdown, 30.0f);
  const std::string unselectable = mountAndUnmount(markdown, 15.0f, false);
  return mountAndUnmount(markdown, 15.0f) == original &&
      mountAndUnmount(markdown, 30.0f) == restyled &&
      snapshotContentHash(restyled.c_str()) != snapshotContentHash(original.c_str()) &&
      snapshotContentHash(unselectable.c_str()) != snapshotContentHash(original.c_str()) &&
      restyled.find("\"fontSize\":30") != std::string::npos &&
      unselectable.find("\"selectable\":false") != std::string::npos;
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
    if (measurements.load() != 1 || mismatches.load() != 0) {
      std::fprintf(stderr, "measure() did not reach the callback with this message's snapshot\n");
      return 1;
    }
  }

  // Two different messages must not share the key the renderer caches their layout under.
  {
    auto first = fixture.makeMessage(1);
    measure(first, 400);
    const uint64_t firstHash = lastContentHash;
    auto second = fixture.makeMessage(2);
    measure(second, 400);
    if (firstHash == 0 || firstHash == lastContentHash) {
      std::fprintf(stderr, "two different messages measured under the same content hash\n");
      return 1;
    }
  }

  // The container component renders as GFM whatever its props say. Measuring it and mounting it
  // must hand the renderer the same snapshot.
  {
    auto props = std::shared_ptr<EnrichedMarkdownProps>(new EnrichedMarkdownProps());
    props->markdown = markdownFor(7);
    props->isGFM = false;
    EnrichedMarkdownComponentDescriptor descriptor{
        ComponentDescriptorParameters{EventDispatcher::Weak{}, fixture.contextContainer, nullptr}};
    auto family = descriptor.createFamily(ShadowNodeFamilyFragment{9999, SurfaceId{1}, nullptr});
    auto node = descriptor.createShadowNode(ShadowNodeFragment{.props = props}, family);
    expectedUrl = urlFor(7);
    static_cast<const EnrichedMarkdownShadowNode&>(*node).measureContent(
        LayoutContext{}, LayoutConstraints{{0, 0}, {400, 1000}});
    std::shared_ptr<const EnrichedMarkdownProps> mounted = props;
    if (lastSnapshot != rngpui::markdown::serializePropsJson(mounted) ||
        lastSnapshot.find("\"isGFM\":true") == std::string::npos) {
      std::fprintf(stderr, "a container measures and mounts with different snapshots\n");
      return 1;
    }
  }

  // Every cache check reports, so one failure does not hide the next.
  bool cachesHold = true;
  const auto expect = [&cachesHold](bool passed, const char* failure) {
    if (!passed) {
      std::fprintf(stderr, "%s\n", failure);
      cachesHold = false;
    }
  };
  expect(everyChangeIsAnotherSnapshot(), "a restyled message was handed another style's snapshot");
  expect(unmountedPropsAreReleased(), "the bridge kept unmounted props allocated");
  expect(
      unmountedSnapshotsStayWithinBudget(),
      "the bridge kept more than its budget of unmounted snapshots");
  if (!cachesHold) {
    return 1;
  }

  // The props are allocated apart from their control block: a make_shared block stays allocated for
  // as long as the bridge's cache holds a weak_ptr to it, so its address could never be reused.
  // Layout threads measure messages while the main thread mounts (serializes) them and replaces
  // them with new props, so freed props addresses are reused across the two paths.
  constexpr int layoutThreads = 4;
  constexpr int rounds = 4000;
  std::atomic<bool> stop{false};
  std::vector<std::thread> threads;

  std::thread mounter([&] {
    int seed = 0;
    while (!stop.load(std::memory_order_relaxed)) {
      auto props = std::shared_ptr<EnrichedMarkdownTextProps>(new EnrichedMarkdownTextProps());
      const int linkSeed = seed++ % 64;
      props->markdown = markdownFor(linkSeed);
      std::shared_ptr<const EnrichedMarkdownTextProps> mounted = props;
      auto json = rngpui::markdown::serializePropsJson(mounted);
      if (!snapshotHasUrl(json.c_str(), urlFor(linkSeed))) {
        mismatches.fetch_add(1, std::memory_order_relaxed);
      }
      mounts.fetch_add(1, std::memory_order_relaxed);
    }
  });
  while (mounts.load() == 0) {
    std::this_thread::yield();
  }

  for (int t = 0; t < layoutThreads; ++t) {
    threads.emplace_back([&, t] {
      for (int i = 0; i < rounds; ++i) {
        auto message = fixture.makeMessage(t * rounds + i);
        measure(message, 300 + static_cast<float>(i % 4) * 50);
        measure(message, 400);
      }
    });
  }

  for (auto& thread : threads) {
    thread.join();
  }
  stop.store(true);
  mounter.join();

  // Every worker iteration measures twice, after the measures above and the container's.
  const long expectedMeasurements = 4 + static_cast<long>(layoutThreads) * rounds * 2;
  std::printf(
      "measurements=%ld mounts=%ld mismatches=%ld\n",
      measurements.load(),
      mounts.load(),
      mismatches.load());
  if (measurements.load() != expectedMeasurements || mounts.load() == 0) {
    std::fprintf(stderr, "the measure and mount paths did not both run\n");
    return 1;
  }
  return mismatches.load() == 0 ? 0 : 1;
}
