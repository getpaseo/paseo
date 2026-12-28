//! The `PaseoGhosttyTerminalView` host component.

use std::rc::Rc;
use std::sync::Arc;

use gpui::{div, AnyElement, App, AppContext, Entity, IntoElement, Subscription, Window};

use crate::controller::{Controller, Emit, Output};
use crate::input::{AppShortcut, Platform};
use crate::menu::register_view;
use crate::painter::FontSpec;
use crate::session::SessionRegistry;
use crate::surface::TerminalSurface;
use crate::{
    shared_registry, OnTerminalInput, OnTerminalLinkActivate, OnTerminalLinkLine, OnTerminalResize,
    OnTerminalSelectionChange, PaseoGhosttyTerminalViewChanged, PaseoGhosttyTerminalViewContext,
    PaseoGhosttyTerminalViewProps, PaseoGhosttyTerminalViewSpec,
};

/// Keeps a [`TerminalSurface`] and its [`Controller`] matching the node's props.
/// Unmounting drops them, which detaches the surface from its session.
pub struct TerminalView {
    attached: Option<Attached>,
    controller: Rc<Controller>,
}

struct Attached {
    surface: Entity<TerminalSurface>,
    _events: Subscription,
}

impl TerminalView {
    pub fn new(platform: Platform, emit: Emit) -> TerminalView {
        TerminalView {
            attached: None,
            controller: Rc::new(Controller::new(platform, emit)),
        }
    }

    /// What the node's keys, commands and input go to.
    pub fn controller(&self) -> &Rc<Controller> {
        &self.controller
    }

    pub fn show(
        &mut self,
        registry: &Arc<SessionRegistry>,
        session_id: &str,
        presented: bool,
        font: FontSpec,
        cx: &mut App,
    ) -> &Entity<TerminalSurface> {
        let attached = self
            .attached
            .take()
            .filter(|attached| attached.surface.read(cx).session_id() == session_id)
            .unwrap_or_else(|| {
                let surface =
                    cx.new(|cx| TerminalSurface::new(registry, session_id, presented, cx));
                self.controller.attach(&surface, cx);
                let controller = self.controller.clone();
                let events = cx.subscribe(&surface, move |_, event, _| {
                    controller.surface_event(event);
                });
                Attached {
                    surface,
                    _events: events,
                }
            });
        attached.surface.update(cx, |surface, cx| {
            surface.set_presented(presented);
            surface.set_font(font, cx);
        });
        &self.attached.insert(attached).surface
    }

    fn apply(
        &mut self,
        props: &PaseoGhosttyTerminalViewProps,
        cx: &mut PaseoGhosttyTerminalViewContext,
    ) {
        self.controller.set_shortcuts(
            props
                .app_shortcuts()
                .iter()
                .map(|shortcut| AppShortcut {
                    code: shortcut.code().to_string(),
                    shift: shortcut.shift(),
                    alt: shortcut.alt(),
                    ctrl: shortcut.ctrl(),
                    meta: shortcut.meta(),
                })
                .collect(),
        );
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
        let events = cx.event_sender();
        let emit = Rc::new(move |output| match output {
            Output::Input(data) => events.terminal_input(OnTerminalInput { data }),
            Output::Resize { cols, rows } => events.terminal_resize(OnTerminalResize {
                cols: cols.into(),
                rows: rows.into(),
            }),
            Output::Selection(has_selection) => {
                events.terminal_selection_change(OnTerminalSelectionChange { has_selection })
            }
            Output::LinkLine {
                line,
                text,
                hyperlinks,
            } => events.terminal_link_line(OnTerminalLinkLine {
                line,
                text,
                hyperlink_spans: hyperlinks
                    .iter()
                    .flat_map(|link| [link.start, link.end])
                    .collect(),
                hyperlink_uris: hyperlinks.into_iter().map(|link| link.uri).collect(),
            }),
            Output::LinkActivate { line, offset, side } => {
                events.terminal_link_activate(OnTerminalLinkActivate { line, offset, side })
            }
        });
        let mut view = TerminalView::new(Platform::CURRENT, emit);
        view.apply(props, cx);
        cx.host_mut().set_interactive(view.controller().clone());
        let tag = cx.tag();
        register_view(tag, view.controller());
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

    fn focus(&mut self, cx: &mut PaseoGhosttyTerminalViewContext) {
        cx.with_window(|window, app| self.controller.focus(window, app));
    }

    fn blur(&mut self, cx: &mut PaseoGhosttyTerminalViewContext) {
        cx.with_window(|window, app| self.controller.blur(window, app));
    }

    fn paste(&mut self, text: String, _cx: &mut PaseoGhosttyTerminalViewContext) {
        self.controller.paste(&text);
    }

    fn set_links(&mut self, line: i32, spans: Vec<i32>, cx: &mut PaseoGhosttyTerminalViewContext) {
        cx.with_window(|_, app| self.controller.set_links(line, &spans, app));
    }

    fn render(
        &mut self,
        _props: &PaseoGhosttyTerminalViewProps,
        _window: &mut Window,
        _cx: &mut PaseoGhosttyTerminalViewContext,
    ) -> AnyElement {
        match &self.attached {
            Some(attached) => attached.surface.clone().into_any_element(),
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
        let mut view = TerminalView::new(Platform::Linux, Rc::new(|_| {}));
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
