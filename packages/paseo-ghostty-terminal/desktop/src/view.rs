//! The `PaseoGhosttyTerminalView` host component.

use std::cell::RefCell;
use std::rc::Rc;
use std::sync::Arc;

use gpui::{
    div, AnyElement, App, AppContext, Bounds, Entity, FocusHandle, IntoElement, Pixels, WeakEntity,
    Window,
};
use react_native_gpui::extensions::InteractiveComponent;

use crate::painter::FontSpec;
use crate::session::SessionRegistry;
use crate::surface::TerminalSurface;
use crate::{
    shared_registry, PaseoGhosttyTerminalViewChanged, PaseoGhosttyTerminalViewContext,
    PaseoGhosttyTerminalViewProps, PaseoGhosttyTerminalViewSpec,
};

/// Keeps a [`TerminalSurface`] matching the node's props. Unmounting drops it,
/// which detaches it from its session.
#[derive(Default)]
pub struct TerminalView {
    surface: Option<Entity<TerminalSurface>>,
    keyboard: Rc<Keyboard>,
}

/// Makes the node focusable, so that the cursor shows whether the terminal has
/// the keyboard. It claims no keys and takes no text.
#[derive(Default)]
struct Keyboard {
    surface: RefCell<Option<WeakEntity<TerminalSurface>>>,
}

impl InteractiveComponent for Keyboard {
    fn handle_input(
        &self,
        _bounds: Bounds<Pixels>,
        focus: &FocusHandle,
        window: &mut Window,
        cx: &mut App,
    ) {
        let surface = self.surface.borrow().as_ref().and_then(WeakEntity::upgrade);
        if let Some(surface) = surface {
            surface.update(cx, |surface, cx| surface.track_focus(focus, window, cx));
        }
    }
}

impl TerminalView {
    pub fn show(
        &mut self,
        registry: &Arc<SessionRegistry>,
        session_id: &str,
        presented: bool,
        font: FontSpec,
        cx: &mut App,
    ) -> &Entity<TerminalSurface> {
        let surface = self
            .surface
            .take()
            .filter(|surface| surface.read(cx).session_id() == session_id)
            .unwrap_or_else(|| {
                cx.new(|cx| TerminalSurface::new(registry, session_id, presented, cx))
            });
        surface.update(cx, |surface, cx| {
            surface.set_presented(presented);
            surface.set_font(font, cx);
        });
        self.keyboard.surface.replace(Some(surface.downgrade()));
        self.surface.insert(surface)
    }

    fn apply(
        &mut self,
        props: &PaseoGhosttyTerminalViewProps,
        cx: &mut PaseoGhosttyTerminalViewContext,
    ) {
        // A mount batch, which is what creates and updates a node, has an `App`.
        if let Some(app) = cx.host_mut().app() {
            self.show(
                shared_registry(),
                props.session_id(),
                props.presented(),
                FontSpec {
                    family: props.font_family().to_string(),
                    size: props.font_size(),
                },
                app,
            );
        }
    }
}

impl PaseoGhosttyTerminalViewSpec for TerminalView {
    fn create(
        props: &PaseoGhosttyTerminalViewProps,
        cx: &mut PaseoGhosttyTerminalViewContext,
    ) -> Self {
        let mut view = TerminalView::default();
        view.apply(props, cx);
        cx.host_mut().set_interactive(view.keyboard.clone());
        view
    }

    fn update(
        &mut self,
        props: &PaseoGhosttyTerminalViewProps,
        _changed: PaseoGhosttyTerminalViewChanged,
        cx: &mut PaseoGhosttyTerminalViewContext,
    ) {
        self.apply(props, cx);
    }

    fn render(
        &mut self,
        _props: &PaseoGhosttyTerminalViewProps,
        _window: &mut Window,
        _cx: &mut PaseoGhosttyTerminalViewContext,
    ) -> AnyElement {
        match &self.surface {
            Some(surface) => surface.clone().into_any_element(),
            None => div().into_any_element(),
        }
    }
}

#[cfg(test)]
mod tests {
    use gpui::TestAppContext;

    use super::*;

    #[gpui::test]
    fn the_surface_follows_the_props_and_detaches_on_unmount(cx: &mut TestAppContext) {
        let registry = Arc::<SessionRegistry>::default();
        let mut view = TerminalView::default();
        let mut show = |id: &str, presented, cx: &mut TestAppContext| {
            let surface = cx.update(|cx| {
                view.show(&registry, id, presented, FontSpec::default(), cx)
                    .entity_id()
            });
            cx.run_until_parked();
            surface
        };

        let first = show("a", true, cx);
        assert_eq!(show("a", false, cx), first);
        assert_eq!(registry.len(), 1);

        // The view for "a" lets go, so only "b" is still listed.
        assert_ne!(show("b", true, cx), first);
        assert_eq!(registry.len(), 1);
        assert!(registry.get("b").is_some());

        cx.update(|_| drop(view));
        cx.run_until_parked();
        assert!(registry.is_empty());
    }
}
