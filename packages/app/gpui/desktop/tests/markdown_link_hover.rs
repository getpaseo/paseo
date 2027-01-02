use gpui::{
    canvas, div, point, px, size, AppContext, Bounds, Context, DispatchPhase, HitboxBehavior,
    IntoElement, MouseExitEvent, MouseMoveEvent, ParentElement, PlatformInput, Render, Styled,
    TestAppContext, Window, WindowBounds, WindowOptions,
};
use rn_gpui_enriched_markdown::interaction::InteractionState;
use rn_gpui_enriched_markdown::layout::{InteractiveLinkRect, LaidOutDocument, LinkInfo};
use rn_gpui_enriched_markdown::render::render_document;
use rn_gpui_enriched_markdown::selection::Highlights;
use std::sync::Arc;

struct HoverTestView {
    doc: Arc<LaidOutDocument>,
    interaction: InteractionState,
    highlights: Highlights,
    stop_bubble_on_exit: bool,
}

impl Render for HoverTestView {
    fn render(&mut self, _window: &mut Window, _cx: &mut Context<Self>) -> impl IntoElement {
        let stop_bubble_on_exit = self.stop_bubble_on_exit;
        let sibling_blocker = canvas(
            |bounds, window, _| window.insert_hitbox(bounds, HitboxBehavior::Normal),
            move |_bounds, hitbox, window, _| {
                window.on_mouse_event(move |_event: &MouseMoveEvent, phase, window, cx| {
                    if phase == DispatchPhase::Bubble && hitbox.is_hovered(window) {
                        // Matches rn-gpui's node_view.rs handlers.mouse_move: any RN view
                        // painted after EnrichedMarkdown calls stop_propagation() in Bubble.
                        cx.stop_propagation();
                    }
                });
                if stop_bubble_on_exit {
                    window.on_mouse_event(move |_event: &MouseExitEvent, phase, _window, cx| {
                        if phase == DispatchPhase::Bubble {
                            cx.stop_propagation();
                        }
                    });
                }
            },
        )
        .absolute()
        .left(px(0.0))
        .top(px(120.0))
        .w(px(300.0))
        .h(px(120.0));

        div()
            .relative()
            .w(px(300.0))
            .h(px(260.0))
            .child(render_document(
                &self.doc,
                1,
                &self.interaction,
                &self.highlights,
            ))
            .child(sibling_blocker)
    }
}

fn two_link_doc() -> Arc<LaidOutDocument> {
    Arc::new(LaidOutDocument {
        width: 300.0,
        height: 60.0,
        content_hash: 42,
        links: vec![
            InteractiveLinkRect {
                x: 10.0,
                y: 8.0,
                width: 80.0,
                height: 20.0,
                info: Arc::new(LinkInfo {
                    id: 1,
                    url: "https://paseo.sh/docs".to_string(),
                    source_type: "markdown".to_string(),
                    title: None,
                    text: "First Docs".to_string(),
                }),
            },
            InteractiveLinkRect {
                x: 110.0,
                y: 8.0,
                width: 80.0,
                height: 20.0,
                info: Arc::new(LinkInfo {
                    id: 2,
                    url: "https://paseo.sh/docs".to_string(),
                    source_type: "markdown".to_string(),
                    title: None,
                    text: "Second Docs".to_string(),
                }),
            },
        ],
        ..Default::default()
    })
}

fn open_window(
    cx: &mut TestAppContext,
    stop_bubble_on_exit: bool,
) -> (gpui::WindowHandle<HoverTestView>, InteractionState, u64) {
    let doc = two_link_doc();
    let hash = doc.content_hash;
    let interaction = InteractionState::default();
    let view_interaction = interaction.clone();
    let options = WindowOptions {
        window_bounds: Some(WindowBounds::Windowed(Bounds::new(
            point(px(0.0), px(0.0)),
            size(px(300.0), px(260.0)),
        ))),
        ..Default::default()
    };
    let handle = cx
        .update(|cx| {
            cx.open_window(options, |_, cx| {
                cx.new(|_| HoverTestView {
                    doc,
                    interaction: view_interaction,
                    highlights: Highlights::default(),
                    stop_bubble_on_exit,
                })
            })
        })
        .expect("open window");
    (handle, interaction, hash)
}

/// Mirrors rn-gpui's test_driver.rs mouseMove: draws the current frame, then
/// dispatches one or more MouseMoveEvents before effects flush.
fn mouse_moves(
    cx: &mut TestAppContext,
    window: gpui::WindowHandle<HoverTestView>,
    positions: &[(f32, f32)],
) {
    window
        .update(cx, |_, window, cx| {
            let clear = window.draw(cx);
            clear.clear(cx);
            for &(x, y) in positions {
                window.dispatch_event(
                    PlatformInput::MouseMove(MouseMoveEvent {
                        position: point(px(x), px(y)),
                        pressed_button: None,
                        modifiers: Default::default(),
                    }),
                    cx,
                );
            }
        })
        .expect("mouse moves");
    cx.run_until_parked();
}

fn mouse_move(cx: &mut TestAppContext, window: gpui::WindowHandle<HoverTestView>, x: f32, y: f32) {
    mouse_moves(cx, window, &[(x, y)]);
}

fn mouse_exit(cx: &mut TestAppContext, window: gpui::WindowHandle<HoverTestView>) {
    window
        .update(cx, |_, window, cx| {
            let clear = window.draw(cx);
            clear.clear(cx);
            window.dispatch_event(
                PlatformInput::MouseExited(MouseExitEvent {
                    position: point(px(-1.0), px(-1.0)),
                    pressed_button: None,
                    modifiers: Default::default(),
                }),
                cx,
            );
        })
        .expect("mouse exit");
    cx.run_until_parked();
}

#[test]
fn single_move_off_link_onto_bubble_stopping_sibling_clears_hover() {
    let mut cx = TestAppContext::single();
    let (window, interaction, hash) = open_window(&mut cx, false);

    // Move onto First Docs.
    mouse_move(&mut cx, window, 30.0, 16.0);
    assert_eq!(interaction.hovered_link_id(1, hash), Some(1));

    // A single move onto a later sibling that stops Bubble propagation must clear hover
    // immediately without requiring a second mouseMove or extra draw.
    mouse_move(&mut cx, window, 30.0, 160.0);
    assert_eq!(
        interaction.hovered_link_id(1, hash),
        None,
        "hover stayed stuck after a single mouseMove onto a Bubble-stopping sibling"
    );
}

#[test]
fn direct_switch_between_links_and_single_move_leave() {
    let mut cx = TestAppContext::single();
    let (window, interaction, hash) = open_window(&mut cx, false);

    mouse_move(&mut cx, window, 30.0, 16.0);
    assert_eq!(interaction.hovered_link_id(1, hash), Some(1));
    let after_enter = interaction.hover_changes();

    mouse_move(&mut cx, window, 130.0, 16.0);
    assert_eq!(interaction.hovered_link_id(1, hash), Some(2));
    assert_eq!(
        interaction.hover_changes(),
        after_enter + 1,
        "direct switch between links emitted an intervening leave"
    );

    mouse_move(&mut cx, window, 30.0, 160.0);
    assert_eq!(interaction.hovered_link_id(1, hash), None);
    assert_eq!(interaction.hover_changes(), after_enter + 2);
}

#[test]
fn move_off_and_immediately_back_to_same_link_keeps_link_hovered() {
    let mut cx = TestAppContext::single();
    let (window, interaction, hash) = open_window(&mut cx, false);

    mouse_move(&mut cx, window, 30.0, 16.0);
    assert_eq!(interaction.hovered_link_id(1, hash), Some(1));
    let after_enter = interaction.hover_changes();

    // Dispatch both moves without an intermediate draw, matching rapid pointer movement.
    mouse_moves(&mut cx, window, &[(30.0, 160.0), (30.0, 16.0)]);

    assert_eq!(interaction.hovered_link_id(1, hash), Some(1));
    assert_eq!(
        interaction.hover_changes(),
        after_enter,
        "rapid move off and back emitted an intervening leave and reset the tooltip"
    );
}

#[test]
fn mouse_exit_clears_hover_even_when_bubble_is_stopped() {
    let mut cx = TestAppContext::single();
    let (window, interaction, hash) = open_window(&mut cx, true);

    mouse_move(&mut cx, window, 30.0, 16.0);
    assert_eq!(interaction.hovered_link_id(1, hash), Some(1));

    mouse_exit(&mut cx, window);
    assert_eq!(
        interaction.hovered_link_id(1, hash),
        None,
        "hover stayed stuck after MouseExited when Bubble was stopped"
    );
}
