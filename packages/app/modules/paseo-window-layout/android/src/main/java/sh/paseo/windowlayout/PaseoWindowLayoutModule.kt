package sh.paseo.windowlayout

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class PaseoWindowLayoutModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("PaseoWindowLayout")
    View(WindowLayoutView::class) {
      Events("onGeometryChange")
    }
  }
}
