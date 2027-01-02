package sh.paseo.keyboard

// A modal can forward the same physical event into the activity window. Keep
// observation outside that nested delivery, without retaining recycled KeyEvents.
internal class WindowKeyDispatcher<Event : Any> {
  private val delivering = java.util.Collections.newSetFromMap(java.util.IdentityHashMap<Event, Boolean>())
  fun dispatch(event: Event, observe: () -> Boolean, deliver: () -> Boolean): Boolean {
    if (!delivering.add(event)) return deliver()
    return try { observe() || deliver() } finally { delivering.remove(event) }
  }
}

// Keeps key repeats and key-up claimed through release when an initial press
// closes the overlay (such as holding Enter or Tab to accept a suggestion).
internal class ConsumedKeyPresses {
  private val active = mutableSetOf<Int>()
  fun onDown(keyCode: Int, isRepeat: Boolean, claim: Boolean): Boolean {
    if (isRepeat && keyCode in active) return true
    if (claim) active.add(keyCode) else active.remove(keyCode)
    return claim
  }
  fun onUp(keyCode: Int): Boolean = active.remove(keyCode)
  fun clear() = active.clear()
}
