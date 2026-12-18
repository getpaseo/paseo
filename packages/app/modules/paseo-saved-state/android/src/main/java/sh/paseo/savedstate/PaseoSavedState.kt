package sh.paseo.savedstate

import android.os.Bundle

/**
 * `MainActivity` calls `onCreate(null)`, so it never restores what it saves. Android still parcels
 * that state into the binder transaction of `onStop()`, and the window's view hierarchy
 * (`android:viewHierarchyState`) grows with the view tree until the transaction overflows
 * (`TransactionTooLargeException`).
 */
object PaseoSavedState {
  /** Call after `super.onSaveInstanceState`, which is what writes the view hierarchy. */
  @JvmStatic
  fun discard(outState: Bundle) {
    outState.clear()
  }
}
