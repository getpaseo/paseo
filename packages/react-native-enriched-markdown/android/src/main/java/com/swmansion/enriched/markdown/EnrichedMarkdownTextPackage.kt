package com.swmansion.enriched.markdown

import com.facebook.fbreact.specs.NativeCodeHighlighterSpec
import com.facebook.react.BaseReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.module.model.ReactModuleInfo
import com.facebook.react.module.model.ReactModuleInfoProvider
import com.facebook.react.uimanager.ViewManager
import com.swmansion.enriched.markdown.input.EnrichedMarkdownTextInputManager
import java.util.ArrayList

class EnrichedMarkdownTextPackage : BaseReactPackage() {
  override fun createViewManagers(reactContext: ReactApplicationContext): List<ViewManager<*, *>> {
    val viewManagers: MutableList<ViewManager<*, *>> = ArrayList()
    viewManagers.add(EnrichedMarkdownTextManager())
    viewManagers.add(EnrichedMarkdownManager())
    viewManagers.add(EnrichedMarkdownTextInputManager())
    return viewManagers
  }

  override fun getModule(
    name: String,
    reactContext: ReactApplicationContext,
  ): NativeModule? = if (name == NativeCodeHighlighterSpec.NAME) CodeHighlighterModule(reactContext) else null

  override fun getReactModuleInfoProvider() =
    ReactModuleInfoProvider {
      mapOf(
        NativeCodeHighlighterSpec.NAME to
          ReactModuleInfo(
            name = NativeCodeHighlighterSpec.NAME,
            className = NativeCodeHighlighterSpec.NAME,
            canOverrideExistingModule = false,
            needsEagerInit = false,
            isCxxModule = false,
            isTurboModule = true,
          ),
      )
    }
}
