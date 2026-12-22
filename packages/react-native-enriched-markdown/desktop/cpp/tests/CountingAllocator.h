#pragma once

#include <atomic>
#include <cstddef>
#include <memory>

/// Counts the blocks it handed out and has not had back. allocate_shared puts an
/// object and its control block in one, as make_shared does, so that block comes
/// back only once no weak_ptr is left.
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

  template <typename U>
  bool operator!=(const CountingAllocator<U>& other) const {
    return blocks != other.blocks;
  }
};
