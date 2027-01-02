package com.horcrux.svg;

import static org.junit.Assert.assertEquals;

import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.view.View;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import com.facebook.react.bridge.BridgeReactContext;
import com.facebook.react.bridge.DynamicFromObject;
import com.facebook.react.bridge.JavaOnlyMap;
import com.facebook.react.soloader.OpenSourceMergedSoMapping;
import com.facebook.react.uimanager.DisplayMetricsHolder;
import com.facebook.soloader.SoLoader;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class SvgLengthTest {
  // Untrusted SVG (a repository's own logo.svg) reaches these setters on the Android UI thread,
  // where an uncaught exception takes the whole app down. Inkscape writes `-inf` and `inf` into
  // filter regions, and Double.valueOf rejects both.
  @Test
  public void filterRegionIgnoresLengthsThatAreNotNumbers() {
    InstrumentationRegistry.getInstrumentation().runOnMainSync(() -> {
      BridgeReactContext context = reactContext();
      FilterView filter = new FilterView(context);
      filter.setX(new DynamicFromObject("-inf"));
      filter.setY(new DynamicFromObject("-0.2"));
      filter.setWidth(new DynamicFromObject("inf"));
      filter.setHeight(new DynamicFromObject("NaN"));
    });
  }

  @Test
  public void shapeLengthsIgnoreValuesThatAreNotNumbers() {
    InstrumentationRegistry.getInstrumentation().runOnMainSync(() -> {
      BridgeReactContext context = reactContext();
      RectView rectangle = new RectView(context);
      rectangle.setWidth(new DynamicFromObject("inf"));
      rectangle.setHeight(new DynamicFromObject("12abc%"));
      rectangle.setX(new DynamicFromObject("-inf%"));
    });
  }

  // A shape whose length is not a number draws nothing, and the valid shape beside it still draws.
  @Test
  public void validShapeStillDrawsBesideShapeWithInvalidLength() {
    InstrumentationRegistry.getInstrumentation().runOnMainSync(() -> {
      BridgeReactContext context = new DrawingContext(appContext());
      SvgView svg = new SvgView(context);
      RectView invalid = filledRectangle(context, 30, "inf");
      RectView valid = filledRectangle(context, 0, "20");
      svg.addView(invalid);
      svg.addView(valid);

      svg.measure(View.MeasureSpec.makeMeasureSpec(400, View.MeasureSpec.EXACTLY),
          View.MeasureSpec.makeMeasureSpec(200, View.MeasureSpec.EXACTLY));
      svg.layout(0, 0, 400, 200);
      Bitmap image = Bitmap.createBitmap(400, 200, Bitmap.Config.ARGB_8888);
      svg.draw(new Canvas(image));
      try {
        float scale = valid.mScale;
        assertEquals("valid rectangle is painted", Color.RED,
            image.getPixel((int) (10 * scale), (int) (10 * scale)));
        assertEquals("rectangle with a length that is not a number paints nothing",
            Color.TRANSPARENT, image.getPixel((int) (35 * scale), (int) (10 * scale)));
      } finally {
        image.recycle();
      }
    });
  }

  private static RectView filledRectangle(BridgeReactContext context, double x, String width) {
    RectView rectangle = new RectView(context);
    rectangle.setX(new DynamicFromObject(x));
    rectangle.setY(new DynamicFromObject(0.0));
    rectangle.setWidth(new DynamicFromObject(width));
    rectangle.setHeight(new DynamicFromObject(20.0));
    rectangle.setFill(JavaOnlyMap.of("type", 0, "payload", Color.RED));
    return rectangle;
  }

  // Pixel rendering needs a React context but does not send layout events to JavaScript.
  private static final class DrawingContext extends BridgeReactContext
      implements com.facebook.react.uimanager.events.EventDispatcherProvider {
    DrawingContext(android.content.Context context) { super(context); }

    @Override
    public com.facebook.react.uimanager.events.EventDispatcher getEventDispatcher() { return null; }
  }

  private static BridgeReactContext reactContext() {
    return new BridgeReactContext(appContext());
  }

  private static android.content.Context appContext() {
    android.content.Context app = InstrumentationRegistry.getInstrumentation().getTargetContext();
    DisplayMetricsHolder.initDisplayMetricsIfNotInitialized(app);
    try {
      SoLoader.init(app, OpenSourceMergedSoMapping.INSTANCE);
    } catch (java.io.IOException exception) {
      throw new RuntimeException(exception);
    }
    return app;
  }
}
