package sh.paseo.switchcover

import android.app.Activity
import android.view.MotionEvent
import android.view.View
import com.facebook.react.uimanager.PointerEvents
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class SwitchCoverHostOverlayTest {
  @Test
  fun coverAndLiftToggleRealDeckAccessibilityTouchBlockingAndSpinnerVisibility() {
    val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
    val overlay = SwitchCoverOverlayViews(activity)
    val child = View(activity)
    overlay.deckContainer.addView(child)
    overlay.deckContainer.layout(0, 0, 1080, 2400)
    child.layout(0, 0, 1080, 2400)

    val down = MotionEvent.obtain(0L, 0L, MotionEvent.ACTION_DOWN, 100f, 100f, 0)
    try {
      // Initial idle state: overlay hidden, pointer events pass through, deck accessible.
      assertEquals(View.GONE, overlay.maskOverlay.visibility)
      assertEquals(0f, overlay.maskOverlay.alpha)
      assertEquals(PointerEvents.NONE, overlay.maskOverlay.pointerEvents)
      assertFalse(overlay.maskOverlay.onInterceptTouchEvent(down))
      assertFalse(overlay.maskOverlay.onTouchEvent(down))
      assertEquals(
        View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS,
        overlay.maskOverlay.importantForAccessibility,
      )
      assertEquals(View.GONE, overlay.spinner.visibility)
      assertTrue(overlay.hasNonZeroDeckBounds(1080, 2400))

      // Covering: opaque overlay blocks touches and hides deck descendants from TalkBack.
      overlay.showCover(1080, 2400)
      assertEquals(View.VISIBLE, overlay.maskOverlay.visibility)
      assertEquals(1f, overlay.maskOverlay.alpha)
      assertEquals(PointerEvents.BOX_ONLY, overlay.maskOverlay.pointerEvents)
      assertTrue(overlay.maskOverlay.onInterceptTouchEvent(down))
      assertTrue(overlay.maskOverlay.onTouchEvent(down))
      assertEquals(
        View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS,
        overlay.deckContainer.importantForAccessibility,
      )
      assertEquals(
        View.IMPORTANT_FOR_ACCESSIBILITY_YES,
        overlay.maskOverlay.importantForAccessibility,
      )
      assertEquals(View.GONE, overlay.spinner.visibility)

      // Delayed spinner appears on top of opaque cover.
      overlay.showSpinner(1080, 2400)
      assertEquals(View.VISIBLE, overlay.spinner.visibility)

      // Lifting: overlay hidden, touch pass-through restored, deck TalkBack restored.
      overlay.hideCover()
      assertEquals(View.GONE, overlay.maskOverlay.visibility)
      assertEquals(0f, overlay.maskOverlay.alpha)
      assertEquals(PointerEvents.NONE, overlay.maskOverlay.pointerEvents)
      assertFalse(overlay.maskOverlay.onInterceptTouchEvent(down))
      assertFalse(overlay.maskOverlay.onTouchEvent(down))
      assertEquals(
        View.IMPORTANT_FOR_ACCESSIBILITY_AUTO,
        overlay.deckContainer.importantForAccessibility,
      )
      assertEquals(
        View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS,
        overlay.maskOverlay.importantForAccessibility,
      )
      assertEquals(View.GONE, overlay.spinner.visibility)
    } finally {
      down.recycle()
    }
  }
}
