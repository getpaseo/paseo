#pragma once

// The bridge's caches. Both are safe to use from the layout and UI threads.

#include <cstddef>
#include <functional>
#include <iterator>
#include <list>
#include <memory>
#include <mutex>
#include <optional>
#include <unordered_map>
#include <utility>

namespace markdown_cache {

/// A least-recently-used map bounded by how many entries it holds and by the
/// bytes its caller says they take.
template <typename Key, typename Value, typename Hash = std::hash<Key>>
class LruCache {
 public:
  LruCache(size_t maxEntries, size_t maxBytes)
      : maxEntries_(maxEntries), maxBytes_(maxBytes) {}

  std::optional<Value> get(const Key& key) {
    std::lock_guard<std::mutex> lock(mutex_);
    auto found = index_.find(key);
    if (found == index_.end()) {
      return std::nullopt;
    }
    recent_.splice(recent_.begin(), recent_, found->second);
    return found->second->value;
  }

  /// A value larger than the whole budget is not kept.
  void put(const Key& key, Value value, size_t bytes) {
    std::lock_guard<std::mutex> lock(mutex_);
    auto found = index_.find(key);
    if (found != index_.end()) {
      erase(found->second);
    }
    if (bytes > maxBytes_ || maxEntries_ == 0) {
      return;
    }
    while (recent_.size() >= maxEntries_ || bytes_ + bytes > maxBytes_) {
      erase(std::prev(recent_.end()));
    }
    recent_.push_front(Entry{key, std::move(value), bytes});
    index_.emplace(key, recent_.begin());
    bytes_ += bytes;
  }

  template <typename Predicate>
  void eraseIf(Predicate matches) {
    std::lock_guard<std::mutex> lock(mutex_);
    for (auto entry = recent_.begin(); entry != recent_.end();) {
      auto next = std::next(entry);
      if (matches(entry->value)) {
        erase(entry);
      }
      entry = next;
    }
  }

  size_t size() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return recent_.size();
  }

  size_t bytes() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return bytes_;
  }

 private:
  struct Entry {
    Key key;
    Value value;
    size_t bytes;
  };

  void erase(typename std::list<Entry>::iterator entry) {
    bytes_ -= entry->bytes;
    index_.erase(entry->key);
    recent_.erase(entry);
  }

  const size_t maxEntries_;
  const size_t maxBytes_;
  mutable std::mutex mutex_;
  std::list<Entry> recent_;
  std::unordered_map<Key, typename std::list<Entry>::iterator, Hash> index_;
  size_t bytes_ = 0;
};

/// Values by the object they were built from. An entry answers only for that
/// very object, and holds it weakly: the next put drops the entries of destroyed
/// objects, which frees an object that was allocated with its control block.
template <typename Value>
class ObjectCache {
 public:
  explicit ObjectCache(size_t maxEntries) : entries_(maxEntries, 0) {}

  std::optional<Value> get(const std::shared_ptr<const void>& object) {
    auto entry = entries_.get(object.get());
    // The weak pointer tells a live object from a reused address.
    if (!entry || entry->object.lock() != object) {
      return std::nullopt;
    }
    return std::move(entry->value);
  }

  void put(const std::shared_ptr<const void>& object, Value value) {
    entries_.eraseIf([](const Entry& entry) { return entry.object.expired(); });
    entries_.put(object.get(), Entry{object, std::move(value)}, 0);
  }

  size_t size() const {
    return entries_.size();
  }

 private:
  struct Entry {
    std::weak_ptr<const void> object;
    Value value;
  };

  LruCache<const void*, Entry> entries_;
};

} // namespace markdown_cache
