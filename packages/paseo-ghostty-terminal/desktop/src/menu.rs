//! The terminal's context menu. The host component paints the node; this
//! renderer only answers the request for a menu, which a component renderer is
//! the one thing core asks.

use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::{Rc, Weak};

use gpui::{AnyElement, App, Modifiers, Window};
use react_native_gpui::extensions::input::{
    ContextMenuItem, ContextMenuTrigger, EditCommand, InputContext, InputSpec, Propagation,
};
use react_native_gpui::extensions::{ComponentNode, ComponentRenderer};

use crate::controller::Controller;
use crate::input::{program_has_mouse, Platform};
use crate::session::TerminalSession;

thread_local! {
    /// The mounted views' controllers, by node tag. Views and their menus live
    /// on the UI thread. The menu hook is given the node, but not the app and
    /// not the node's typed props, so the tag is how it finds the view.
    static VIEWS: RefCell<HashMap<i32, Weak<Controller>>> = RefCell::default();
}

/// Lets the menu of node `tag` reach `controller`, until it is dropped.
pub fn register_view(tag: i32, controller: &Rc<Controller>) {
    VIEWS.with_borrow_mut(|views| {
        views.retain(|_, view| view.strong_count() > 0);
        views.insert(tag, Rc::downgrade(controller));
    });
}

fn view(tag: i32) -> Option<Rc<Controller>> {
    VIEWS.with_borrow(|views| views.get(&tag)?.upgrade())
}

/// The entries, in the order the desktop app's terminal shows them.
const ENTRIES: [(&str, &str, EditCommand); 3] = [
    ("copy", "Copy", EditCommand::Copy),
    ("paste", "Paste", EditCommand::Paste),
    ("selectAll", "Select All", EditCommand::SelectAll),
];

fn items(has_selection: bool) -> Vec<ContextMenuItem> {
    ENTRIES
        .into_iter()
        .map(|(id, label, command)| {
            let item = ContextMenuItem::new(id, label);
            if command == EditCommand::Copy && !has_selection {
                item.disabled()
            } else {
                item
            }
        })
        .collect()
}

/// Carries out the entry `id` on the view of node `tag`.
pub fn choose(tag: i32, id: &str, cx: &mut App) {
    let Some(view) = view(tag) else {
        return;
    };
    if let Some((.., command)) = ENTRIES.into_iter().find(|entry| entry.0 == id) {
        view.run(command, cx);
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
        let session = view(node.tag).and_then(|view| view.session());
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
    Some(items(session.selected_text().is_some()))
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
        session.select(|selection| {
            selection.select_all();
            true
        });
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
