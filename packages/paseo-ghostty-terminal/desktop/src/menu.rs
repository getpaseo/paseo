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

/// What each command the menu offers is called.
const ENTRIES: [(EditCommand, &str, &str); 3] = [
    (EditCommand::Copy, "copy", "Copy"),
    (EditCommand::Paste, "paste", "Paste"),
    (EditCommand::SelectAll, "selectAll", "Select All"),
];

fn item((command, enabled): (EditCommand, bool)) -> Option<ContextMenuItem> {
    let (_, id, label) = ENTRIES.into_iter().find(|entry| entry.0 == command)?;
    let item = ContextMenuItem::new(id, label);
    Some(if enabled { item } else { item.disabled() })
}

/// Carries out the entry `id` on the view of node `tag`.
pub fn choose(tag: i32, id: &str, cx: &mut App) {
    let Some(view) = view(tag) else {
        return;
    };
    if let Some((command, ..)) = ENTRIES.into_iter().find(|entry| entry.1 == id) {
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
        let modifiers = Modifiers {
            shift: trigger.modifiers.shift,
            alt: trigger.modifiers.alt,
            control: trigger.modifiers.ctrl,
            platform: trigger.modifiers.meta,
            ..Modifiers::default()
        };
        if let Some(offered) = view(node.tag).and_then(|view| view.menu(modifiers)) {
            let tag = node.tag;
            let items = offered.into_iter().filter_map(item).collect();
            context.show_menu(items, trigger.position, move |id, cx| choose(tag, id, cx));
        }
        Propagation::Stop
    }
}
