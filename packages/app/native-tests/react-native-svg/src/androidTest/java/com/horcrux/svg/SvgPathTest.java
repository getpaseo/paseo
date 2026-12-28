package com.horcrux.svg;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import android.graphics.RectF;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import com.facebook.react.bridge.BridgeReactContext;
import com.facebook.react.soloader.OpenSourceMergedSoMapping;
import com.facebook.react.uimanager.DisplayMetricsHolder;
import com.facebook.soloader.SoLoader;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class SvgPathTest {
  // Untrusted SVG (a repository's own logo.svg, a provider icon) reaches PathView.setD on the
  // Android UI thread during view preallocation, where an uncaught exception takes the whole app
  // down. A malformed path must keep the segments before the bad token and drop the rest.
  private static final String LEADING_SEGMENTS = "M0 0 L10 10 ";

  @Test
  public void validPathDrawsEverySegment() {
    assertPathReaches("M0 0 L10 10 c 1 2 3 4 5 6", 15, 16);
  }

  @Test
  public void truncatedRelativeCurveKeepsLeadingSegments() {
    assertPathReaches(LEADING_SEGMENTS + "c 1 2 3 4 5", 10, 10);
  }

  @Test
  public void nonNumericSixthNumberOfRelativeCurveKeepsLeadingSegments() {
    assertPathReaches(LEADING_SEGMENTS + "c 1 2 3 4 5 x", 10, 10);
  }

  @Test
  public void nonNumericCoordinateKeepsLeadingSegments() {
    assertPathReaches(LEADING_SEGMENTS + "L 5 abc", 10, 10);
  }

  @Test
  public void signWithoutDigitsKeepsLeadingSegments() {
    assertPathReaches(LEADING_SEGMENTS + "L 5 -", 10, 10);
  }

  @Test
  public void unfinishedExponentKeepsLeadingSegments() {
    assertPathReaches(LEADING_SEGMENTS + "L 5 1e", 10, 10);
  }

  @Test
  public void infiniteNumberKeepsLeadingSegments() {
    assertPathReaches(LEADING_SEGMENTS + "L 5 1e999", 10, 10);
  }

  @Test
  public void badArcFlagKeepsLeadingSegments() {
    assertPathReaches(LEADING_SEGMENTS + "a 1 1 0 2 2 5 5", 10, 10);
  }

  @Test
  public void truncatedArcFlagKeepsLeadingSegments() {
    assertPathReaches(LEADING_SEGMENTS + "a 1 1 0", 10, 10);
  }

  @Test
  public void unknownCommandKeepsLeadingSegments() {
    assertPathReaches(LEADING_SEGMENTS + "K 5 5", 10, 10);
  }

  @Test
  public void numberAfterClosePathKeepsLeadingSegments() {
    assertPathReaches(LEADING_SEGMENTS + "z 5 5", 10, 10);
  }

  @Test
  public void pathThatDoesNotStartWithMoveToIsEmpty() {
    assertEmptyPath("L10 10");
  }

  @Test
  public void garbageAndEmptyPathsAreEmpty() {
    assertEmptyPath("");
    assertEmptyPath("   ");
    assertEmptyPath("garbage");
    assertEmptyPath("M");
    assertEmptyPath("M 0");
    assertEmptyPath("-");
  }

  private static void assertPathReaches(String d, float right, float bottom) {
    InstrumentationRegistry.getInstrumentation().runOnMainSync(() -> {
      PathView view = pathView(d);
      RectF bounds = new RectF();
      view.getPath(null, null).computeBounds(bounds, true);
      assertEquals("right edge of " + d, right * view.mScale, bounds.right, 0.01f);
      assertEquals("bottom edge of " + d, bottom * view.mScale, bounds.bottom, 0.01f);
    });
  }

  private static void assertEmptyPath(String d) {
    InstrumentationRegistry.getInstrumentation().runOnMainSync(() -> {
      assertTrue("path of '" + d + "' is empty", pathView(d).getPath(null, null).isEmpty());
    });
  }

  private static PathView pathView(String d) {
    android.content.Context app = InstrumentationRegistry.getInstrumentation().getTargetContext();
    DisplayMetricsHolder.initDisplayMetricsIfNotInitialized(app);
    try {
      SoLoader.init(app, OpenSourceMergedSoMapping.INSTANCE);
    } catch (java.io.IOException exception) {
      throw new RuntimeException(exception);
    }
    PathView view = new PathView(new BridgeReactContext(app));
    view.setD(d);
    return view;
  }
}
