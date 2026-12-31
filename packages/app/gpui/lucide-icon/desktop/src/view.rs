//! `PaseoLucideIconView` host component and direct `paint_svg` GPUI element.

use gpui::{
    AnyElement, App, Bounds, Element, ElementId, GlobalElementId, InspectorElementId, IntoElement,
    LayoutId, Pixels, Style, TransformationMatrix, Window, div, px, relative,
};

use crate::svg::{PaintPass, RenderPlan, resolve_render_plan};
use crate::{
    PaseoLucideIconViewChanged, PaseoLucideIconViewContext, PaseoLucideIconViewProps,
    PaseoLucideIconViewSpec,
};

pub struct LucideIconView {
    plan: RenderPlan,
}

impl LucideIconView {
    fn plan_from_props(props: &PaseoLucideIconViewProps) -> RenderPlan {
        resolve_render_plan(
            props.icon_name(),
            props.stroke_color(),
            props.fill_color(),
            props.stroke_width(),
        )
    }
}

impl PaseoLucideIconViewSpec for LucideIconView {
    fn create(props: &PaseoLucideIconViewProps, _cx: &mut PaseoLucideIconViewContext) -> Self {
        Self {
            plan: Self::plan_from_props(props),
        }
    }

    fn update(
        &mut self,
        props: &PaseoLucideIconViewProps,
        changed: PaseoLucideIconViewChanged,
        _cx: &mut PaseoLucideIconViewContext,
    ) {
        if changed.icon_name()
            || changed.stroke_color()
            || changed.fill_color()
            || changed.stroke_width()
        {
            self.plan = Self::plan_from_props(props);
        }
    }

    fn render(
        &mut self,
        _props: &PaseoLucideIconViewProps,
        _window: &mut Window,
        _cx: &mut PaseoLucideIconViewContext,
    ) -> AnyElement {
        if self.plan.is_empty() {
            return div().into_any_element();
        }
        LucideIconElement {
            plan: self.plan.clone(),
        }
        .into_any_element()
    }
}

pub(crate) struct LucideIconElement {
    pub(crate) plan: RenderPlan,
}

impl IntoElement for LucideIconElement {
    type Element = Self;

    fn into_element(self) -> Self::Element {
        self
    }
}

fn paint_pass(
    pass: &PaintPass,
    bounds: Bounds<Pixels>,
    window: &mut Window,
    cx: &App,
) -> gpui::Result<()> {
    window.paint_svg(
        bounds,
        pass.svg.path.clone(),
        Some(&pass.svg.bytes),
        TransformationMatrix::unit(),
        pass.color,
        cx,
    )
}

pub(crate) fn paint_plan(
    plan: &RenderPlan,
    bounds: Bounds<Pixels>,
    window: &mut Window,
    cx: &App,
) -> gpui::Result<usize> {
    if bounds.size.width <= px(0.0) || bounds.size.height <= px(0.0) {
        return Ok(0);
    }
    let mut painted = 0;
    if let Some(pass1) = &plan.pass1 {
        paint_pass(pass1, bounds, window, cx)?;
        painted += 1;
    }
    if let Some(pass2) = &plan.pass2 {
        paint_pass(pass2, bounds, window, cx)?;
        painted += 1;
    }
    Ok(painted)
}

impl Element for LucideIconElement {
    type RequestLayoutState = ();
    type PrepaintState = ();

    fn id(&self) -> Option<ElementId> {
        None
    }

    fn source_location(&self) -> Option<&'static core::panic::Location<'static>> {
        None
    }

    fn request_layout(
        &mut self,
        _id: Option<&GlobalElementId>,
        _inspector_id: Option<&InspectorElementId>,
        window: &mut Window,
        cx: &mut App,
    ) -> (LayoutId, Self::RequestLayoutState) {
        let mut style = Style::default();
        style.size.width = relative(1.0).into();
        style.size.height = relative(1.0).into();
        (window.request_layout(style, [], cx), ())
    }

    fn prepaint(
        &mut self,
        _id: Option<&GlobalElementId>,
        _inspector_id: Option<&InspectorElementId>,
        _bounds: Bounds<Pixels>,
        _request_layout: &mut Self::RequestLayoutState,
        _window: &mut Window,
        _cx: &mut App,
    ) -> Self::PrepaintState {
    }

    fn paint(
        &mut self,
        _id: Option<&GlobalElementId>,
        _inspector_id: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        _request_layout: &mut Self::RequestLayoutState,
        _prepaint: &mut Self::PrepaintState,
        window: &mut Window,
        cx: &mut App,
    ) {
        let _ = paint_plan(&self.plan, bounds, window, cx);
    }
}
