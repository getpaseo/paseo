//! The terminal's context menu. The host component paints the node; this
//! renderer only answers the request for a menu, which a component renderer is
//! the one thing core asks.

use std::collections::HashMap;
use std::rc::{Rc, Weak};

use gpui::{AnyElement, App, Global, Modifiers, Window};
use react_native_gpui::extensions::input::{
    ContextMenuItem, ContextMenuTrigger, InputContext, InputSpec, Propagation,
};
use react_native_gpui::extensions::{ComponentNode, ComponentRenderer};

use crate::controller::Controller;
use crate::input::{program_has_mouse, Platform};
use crate::session::TerminalSession;

/// The mounted views' controllers, by node tag.
#[derive(Default)]
struct Views(HashMap<i32, Weak<Controller>>);

impl Global for Views {}

/// Lets the menu of node `tag` reach `controller`, until it is dropped.
pub fn register_view(tag: i32, controller: &Rc<Controller>, cx: &mut App) {
    let views = &mut cx.default_global::<Views>().0;
    views.retain(|_, view| view.strong_count() > 0);
    views.insert(tag, Rc::downgrade(controller));
}

fn view(tag: i32, cx: &App) -> Option<Rc<Controller>> {
    cx.try_global::<Views>()?.0.get(&tag)?.upgrade()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Choice {
    Copy,
    Paste,
    SelectAll,
}

impl Choice {
    /// In the order the desktop app's terminal shows them.
    const ALL: [Choice; 3] = [Choice::Copy, Choice::Paste, Choice::SelectAll];

    fn id(self) -> &'static str {
        match self {
            Choice::Copy => "copy",
            Choice::Paste => "paste",
            Choice::SelectAll => "selectAll",
        }
    }

    fn label(self) -> &'static str {
        match self {
            Choice::Copy => "Copy",
            Choice::Paste => "Paste",
            Choice::SelectAll => "Select All",
        }
    }
}

fn items(has_selection: bool) -> Vec<ContextMenuItem> {
    Choice::ALL
        .into_iter()
        .map(|choice| {
            let item = ContextMenuItem::new(choice.id(), choice.label());
            if choice == Choice::Copy && !has_selection {
                item.disabled()
            } else {
                item
            }
        })
        .collect()
}

/// Carries out the entry `id` on the view of node `tag`.
pub fn choose(tag: i32, id: &str, cx: &mut App) {
    let Some(view) = view(tag, cx) else {
        return;
    };
    match Choice::ALL.into_iter().find(|choice| choice.id() == id) {
        Some(Choice::Copy) => {
            view.copy_selection(cx);
        }
        Some(Choice::Paste) => view.paste_clipboard(cx),
        Some(Choice::SelectAll) => view.select_all(),
        None => {}
    }
}

pub struct TerminalMenu;

impl ComponentRenderer for TerminalMenu {
    fn render(&self, _: &ComponentNode, _: &mut Window, _: &mut App) -> Option<AnyElement> {
        None
    }

    fn input(&self, _node: &ComponentNode) -> InputSpec {
        InputSpec {
            context_menu: true,
            ..InputSpec::default()
        }
    }

    fn on_context_menu(
        &self,
        node: &ComponentNode,
        trigger: &ContextMenuTrigger,
        context: &mut InputContext<'_>,
    ) -> Propagation {
        // This hook is not given the app, and the press has to be judged now.
        let session = node
            .props
            .get("sessionId")
            .and_then(|id| id.as_str())
            .and_then(|id| crate::shared_registry().get(id));
        let modifiers = Modifiers {
            shift: trigger.modifiers.shift,
            alt: trigger.modifiers.alt,
            control: trigger.modifiers.ctrl,
            platform: trigger.modifiers.meta,
            ..Modifiers::default()
        };
        let items = session.and_then(|session| menu_for(&session, modifiers, Platform::CURRENT));
        if let Some(items) = items {
            let tag = node.tag;
            context.show_menu(items, trigger.position, move |id, cx| choose(tag, id, cx));
        }
        Propagation::Stop
    }
}

/// The menu to show for a press with `modifiers`, or `None` when the press went
/// to a program that tracks the mouse.
fn menu_for(
    session: &TerminalSession,
    modifiers: Modifiers,
    platform: Platform,
) -> Option<Vec<ContextMenuItem>> {
    if session.read(|terminal| program_has_mouse(terminal, modifiers, platform))? {
        return None;
    }
    let has_selection = session.selected_text().is_some_and(|text| !text.is_empty());
    Some(items(has_selection))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::tests::create;
    use crate::session::SessionRegistry;

    fn entries(items: Option<Vec<ContextMenuItem>>) -> Option<Vec<(String, bool)>> {
        Some(
            items?
                .into_iter()
                .map(|item| (item.label, item.enabled))
                .collect(),
        )
    }

    fn menu(copy: bool) -> Option<Vec<(String, bool)>> {
        let entry = |label: &str, enabled| (label.to_string(), enabled);
        Some(vec![
            entry("Copy", copy),
            entry("Paste", true),
            entry("Select All", true),
        ])
    }

    #[test]
    fn copy_is_offered_only_with_a_selection() {
        let registry = SessionRegistry::default();
        create(&registry, "a");
        let session = registry.get("a").unwrap();
        session.write(b"text");
        let open = || entries(menu_for(&session, Modifiers::default(), Platform::Linux));

        assert_eq!(open(), menu(false));
        session.select(|selection| selection.select_all());
        assert_eq!(open(), menu(true));
    }

    #[test]
    fn a_program_that_tracks_the_mouse_keeps_the_right_click() {
        let registry = SessionRegistry::default();
        create(&registry, "a");
        let session = registry.get("a").unwrap();
        session.write(b"\x1b[?1000h");
        let open = |modifiers, platform| menu_for(&session, modifiers, platform).is_some();
        let none = Modifiers::default();
        let shift = Modifiers::shift();
        let alt = Modifiers::alt();

        assert!(!open(none, Platform::Linux));
        assert!(open(shift, Platform::Linux));
        assert!(!open(alt, Platform::Linux));
        assert!(open(shift, Platform::Mac));
        assert!(open(alt, Platform::Mac));
    }
}
