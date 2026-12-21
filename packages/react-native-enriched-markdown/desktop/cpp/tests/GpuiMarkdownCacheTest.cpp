// What the bridge's caches keep and drop. Needs only a C++17 compiler; run it
// with GpuiMarkdownCache.test.mjs.

#include "../GpuiMarkdownCache.h"

#include <cstdio>
#include <memory>
#include <string>

namespace {

using markdown_cache::LruCache;
using markdown_cache::ObjectCache;

int gFailures = 0;

void check(bool passed, const char* behaviour) {
  if (!passed) {
    std::fprintf(stderr, "failed: %s\n", behaviour);
    gFailures++;
  }
}

/// An allocator that reports how many of its allocations are still alive.
template <typename T>
struct CountingAllocator {
  using value_type = T;
  int* blocks;

  explicit CountingAllocator(int* blocks) : blocks(blocks) {}

  template <typename U>
  CountingAllocator(const CountingAllocator<U>& other) : blocks(other.blocks) {}

  T* allocate(size_t count) {
    (*blocks)++;
    return std::allocator<T>().allocate(count);
  }

  void deallocate(T* pointer, size_t count) {
    (*blocks)--;
    std::allocator<T>().deallocate(pointer, count);
  }

  template <typename U>
  bool operator==(const CountingAllocator<U>& other) const {
    return blocks == other.blocks;
  }

  template <typename U>
  bool operator!=(const CountingAllocator<U>& other) const {
    return blocks != other.blocks;
  }
};

void dropsTheLeastRecentlyUsedEntryOverTheEntryLimit() {
  LruCache<int, std::string> cache(2, 100);
  cache.put(1, "one", 1);
  cache.put(2, "two", 1);
  cache.get(1);
  cache.put(3, "three", 1);

  check(cache.get(1) == "one", "an entry just read is kept");
  check(!cache.get(2), "the least recently used entry goes first");
  check(cache.get(3) == "three", "the newest entry is kept");
}

void dropsEntriesOverTheByteBudget() {
  LruCache<int, std::string> cache(100, 10);
  cache.put(1, "a", 4);
  cache.put(2, "b", 4);
  cache.put(3, "c", 4);

  check(!cache.get(1), "the oldest entry makes room for the bytes of a new one");
  check(cache.get(2) && cache.get(3), "entries within the budget are kept");
  check(cache.bytes() == 8, "the kept bytes are counted");

  cache.put(2, "bigger", 9);
  check(!cache.get(3), "replacing a value counts its new size");
  check(cache.bytes() == 9, "replacing a value forgets its old size");

  cache.put(4, "huge", 11);
  check(!cache.get(4), "a value larger than the whole budget is not kept");
  check(cache.get(2) == "bigger", "a value that is not kept drops nothing else");
}

void answersOnlyForTheObjectItStored() {
  ObjectCache<std::string> cache(4);
  auto first = std::make_shared<const int>(1);
  auto second = std::make_shared<const int>(1);
  cache.put(first, "first");

  check(cache.get(first) == "first", "the stored object finds its value");
  check(!cache.get(second), "an equal but separate object finds nothing");
}

void releasesDestroyedObjects() {
  // Declared before the cache, which gives its last block back when destroyed.
  int blocks = 0;
  ObjectCache<std::string> cache(256);
  for (int i = 0; i < 100; i++) {
    cache.put(std::allocate_shared<int>(CountingAllocator<int>(&blocks), i), "unmounted");
  }

  check(blocks <= 1, "a destroyed object's allocation is freed by the next put");
  check(cache.size() <= 1, "a destroyed object's value is dropped");
}

void keepsEveryLiveObjectWhileOthersAreDestroyed() {
  ObjectCache<std::string> cache(4);
  auto mounted = std::make_shared<const int>(0);
  cache.put(mounted, "mounted");
  for (int i = 1; i <= 100; i++) {
    cache.put(std::make_shared<const int>(i), "unmounted");
  }

  check(cache.get(mounted) == "mounted", "destroyed objects never push out a live one");
}

} // namespace

int main() {
  dropsTheLeastRecentlyUsedEntryOverTheEntryLimit();
  dropsEntriesOverTheByteBudget();
  answersOnlyForTheObjectItStored();
  releasesDestroyedObjects();
  keepsEveryLiveObjectWhileOthersAreDestroyed();
  return gFailures == 0 ? 0 : 1;
}
