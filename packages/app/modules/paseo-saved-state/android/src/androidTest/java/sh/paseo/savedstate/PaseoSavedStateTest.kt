package sh.paseo.savedstate

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.os.Parcel
import android.view.View
import android.widget.EditText
import android.widget.LinearLayout
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.After
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** An activity whose window holds many views with ids and typed text, like the app's view tree outside a screen. */
open class KeepsViewState : Activity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(null)
    val tree = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
    repeat(VIEWS) {
      tree.addView(
        EditText(this).apply {
          id = View.generateViewId()
          setText("x".repeat(TEXT_LENGTH))
        },
      )
    }
    setContentView(tree)
  }

  companion object {
    const val VIEWS = 800
    const val TEXT_LENGTH = 500
  }
}

/** MainActivity's override, which the Expo config plugin writes. */
class DiscardsViewState : KeepsViewState() {
  override fun onSaveInstanceState(outState: Bundle) {
    super.onSaveInstanceState(outState)
    PaseoSavedState.discard(outState)
  }
}

/**
 * The activity restores nothing (`super.onCreate(null)`), yet Android parcels what it saves into the
 * binder transaction of `onStop()`. A parcel over about 1 MB throws `TransactionTooLargeException`.
 */
@RunWith(AndroidJUnit4::class)
class PaseoSavedStateTest {
  private val instrumentation = InstrumentationRegistry.getInstrumentation()
  private var activity: Activity? = null

  @After fun finish() {
    activity?.finish()
  }

  @Test fun theLargeViewTreeFillsTheParcelWithoutTheOverride() {
    val saved = parceledSavedState(KeepsViewState::class.java)
    assertTrue("Saved state: ${saved.describe()}", saved.bytes > 500_000)
  }

  @Test fun theSavedStateStaysSmallWhateverTheViewTree() {
    val saved = parceledSavedState(DiscardsViewState::class.java)
    assertTrue("Saved state: ${saved.describe()}", saved.bytes < 1_000)
  }

  private class ParceledState(val bytes: Int, val bytesByKey: Map<String, Int>) {
    fun describe() = "$bytes bytes, by key $bytesByKey"
  }

  private fun parceledSavedState(type: Class<out Activity>): ParceledState {
    val opened = instrumentation.startActivitySync(Intent(instrumentation.targetContext, type).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    activity = opened
    val saved = Bundle()
    instrumentation.runOnMainSync { instrumentation.callActivityOnSaveInstanceState(opened, saved) }
    return ParceledState(parceledBytes(saved), saved.keySet().associateWith { key -> parceledBytes(Bundle(saved).apply { saved.keySet().filter { it != key }.forEach(::remove) }) })
  }

  private fun parceledBytes(bundle: Bundle): Int {
    val parcel = Parcel.obtain()
    try {
      parcel.writeBundle(bundle)
      return parcel.dataSize()
    } finally {
      parcel.recycle()
    }
  }
}
