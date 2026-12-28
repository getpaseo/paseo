//! The terminal's context menu. The host component paints the node; this
//! renderer only answers the request for a menu, which a component renderer is
//! the one thing core asks.

use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::{Rc, Weak};

use gpui::{AnyElement, App, Modifiers, Window};
use react_native_gpui::extensions::input::{
    ContextMenuItem, ContextMenuTrigger, InputContext, InputSpec, Propagation,
};
use react_native_gpui::extensions::{ComponentNode, ComponentRenderer};

use crate::controller::{Controller, MenuCommand};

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

/// The ID and label the menu shows a command with.
fn entry(command: MenuCommand) -> (&'static str, &'static str) {
    match command {
        MenuCommand::Copy => ("copy", "Copy"),
        MenuCommand::Paste => ("paste", "Paste"),
        MenuCommand::SelectAll => ("selectAll", "Select All"),
    }
}

fn item((command, enabled): (MenuCommand, bool)) -> ContextMenuItem {
    let (id, label) = entry(command);
    let item = ContextMenuItem::new(id, label);
    if enabled {
        item
    } else {
        item.disabled()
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
            let items = offered.into_iter().map(item).collect();
            context.show_menu(items, trigger.position, move |id, cx| {
                let chosen = offered
                    .into_iter()
                    .find(|&(command, _)| entry(command).0 == id);
                if let (Some(view), Some((command, _))) = (view(tag), chosen) {
                    view.run(command.edit(), cx);
                }
            });
        }
        Propagation::Stop
    }
}
