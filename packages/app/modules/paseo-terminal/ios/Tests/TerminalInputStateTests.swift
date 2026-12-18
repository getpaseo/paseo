import UIKit
import XCTest
@testable import PaseoTerminal

final class TerminalInputStateTests: XCTestCase {
  typealias Edit = TerminalInputState.Edit

  func testShuangpinSelectionCommitsOnlyWhenMarkedRangeGoesAway() {
    // iOS 26.5 Shuangpin delegate trace. The final two changes have identical
    // text but different marks, followed by an explicit unmarkText callback.
    let gap = "\u{2006}"
    let changes = [
      "x", "x\(gap)m", "xm", "xm\(gap)z", "x\(gap)m\(gap)z", "xm\(gap)z",
      "xm\(gap)z\(gap)d", "x\(gap)m\(gap)z\(gap)d", "xm\(gap)zd", "现在",
    ]
    var state = TerminalInputState()
    for (index, text) in changes.enumerated() {
      let edit = state.update(text, marked: NSRange(location: 0, length: text.utf16.count))
      XCTAssertEqual(edit, index == 0 ? Edit(.composition, composing: true) : nil)
    }
    XCTAssertEqual(state.update("现在", marked: nil), Edit(.edit, inserted: "现在"))
    XCTAssertNil(state.update("现在", marked: nil))
  }

  func testMarkedSpellingChangesAndBackspaceNeverEscapeTheEditor() {
    var state = TerminalInputState()
    let first = NSRange(location: 0, length: 1)
    let both = NSRange(location: 0, length: 2)
    XCTAssertEqual(state.update("x", marked: first), Edit(.composition, composing: true))
    XCTAssertNil(state.update("xu", marked: both))
    XCTAssertNil(state.update("xv", marked: both))
    XCTAssertNil(state.update("x", marked: first, deleting: true))
    XCTAssertEqual(state.update("", marked: nil, deleting: true), Edit(.composition))
    XCTAssertEqual(state.update("", marked: nil, deleting: true), Edit(.delete))
  }

  func testPartialConfirmationAfterAnEmojiUsesUTF16Offsets() {
    var state = TerminalInputState()
    XCTAssertEqual(state.update("😀", marked: nil), Edit(.edit, inserted: "😀"))
    XCTAssertEqual(state.update("😀nihao", marked: NSRange(location: 2, length: 5)),
                   Edit(.composition, composing: true))
    XCTAssertEqual(state.update("😀你hao", marked: NSRange(location: 3, length: 3)),
                   Edit(.edit, composing: true, inserted: "你"))
    XCTAssertEqual(state.update("😀你好", marked: nil), Edit(.edit, inserted: "好"))
    XCTAssertEqual(state.update("😀你好你", marked: nil), Edit(.edit, inserted: "你"))
  }

  func testChangingACommittedRangeDoesNotBlockLaterAppends() {
    var state = TerminalInputState()
    XCTAssertEqual(state.update("teh", marked: nil), Edit(.edit, inserted: "teh"))
    XCTAssertEqual(state.update("the", marked: nil), Edit(.edit, removed: "eh", inserted: "he"))
    XCTAssertEqual(state.update("the!", marked: nil), Edit(.edit, inserted: "!"))
    XCTAssertEqual(state.update("the!", marked: NSRange(location: 0, length: 4)),
                   Edit(.invalidate, composing: true))
    XCTAssertEqual(state.update("它", marked: nil), Edit(.invalidate))
    XCTAssertEqual(state.update("它a", marked: nil), Edit(.edit, inserted: "a"))
  }

  func testUnmarkedHangulRewriteAndDeleteEachProduceOneEdit() {
    var state = TerminalInputState()
    XCTAssertEqual(state.update("안", marked: nil), Edit(.edit, inserted: "안"))
    XCTAssertEqual(state.update("아니", marked: nil), Edit(.edit, removed: "안", inserted: "아니"))
    XCTAssertEqual(state.update("아ㄴ", marked: nil, deleting: true),
                   Edit(.delete, removed: "니", inserted: "ㄴ"))
    XCTAssertNil(state.update("아ㄴ", marked: nil))
  }

  func testDiffPreservesScalarBoundaries() {
    var state = TerminalInputState()
    XCTAssertEqual(state.update("😀e", marked: nil), Edit(.edit, inserted: "😀e"))
    XCTAssertEqual(state.update("😀e\u{301}", marked: nil), Edit(.edit, inserted: "\u{301}"))
    XCTAssertEqual(state.update("😁", marked: nil),
                   Edit(.edit, removed: "😀e\u{301}", inserted: "😁"))
  }

  @MainActor
  private func makeEditor() throws -> (TerminalTextView, UITextViewDelegate, () -> [Edit]) {
    let input = TerminalTextView()
    let delegate = try XCTUnwrap(input.delegate)
    var edits: [Edit] = []
    input.onEdit = { edits.append($0) }
    delegate.textViewDidBeginEditing?(input)
    return (input, delegate, { edits })
  }

  @MainActor
  func testMarkedTextStaysInUIKitUntilCandidateIsUnmarked() throws {
    let (input, _, edits) = try makeEditor()
    for reading in ["x", "x\u{2006}m", "xm", "xm\u{2006}z", "xm\u{2006}zd", "现在"] {
      input.setMarkedText(reading, selectedRange: NSRange(location: reading.utf16.count, length: 0))
      XCTAssertEqual(edits(), [Edit(.composition, composing: true)])
    }
    input.unmarkText()
    input.unmarkText()
    XCTAssertEqual(edits(), [Edit(.composition, composing: true), Edit(.edit, inserted: "现在")])
  }

  @MainActor
  func testShowingKeyboardWhileFocusedKeepsTheEditingSession() {
    let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 844))
    let controller = UIViewController()
    window.rootViewController = controller
    let input = TerminalTextView()
    controller.view.addSubview(input)
    window.makeKeyAndVisible()
    defer { window.isHidden = true }
    var edits: [Edit] = []
    var focus: [Bool] = []
    input.onEdit = { edits.append($0) }
    input.onFocus = { focus.append($0) }
    XCTAssertTrue(input.becomeFirstResponder())
    input.insertText("a")
    input.showKeyboard()
    XCTAssertTrue(input.isFirstResponder)
    XCTAssertEqual(focus, [true])
    XCTAssertEqual(edits, [Edit(.edit, inserted: "a")])
    input.setMarkedText("xm", selectedRange: NSRange(location: 2, length: 0))
    input.showKeyboard()
    XCTAssertNotNil(input.markedTextRange)
    XCTAssertEqual(edits, [Edit(.edit, inserted: "a"), Edit(.composition, composing: true)])
  }

  @MainActor
  func testBlurWithMarkedTextDiscardsTheReading() throws {
    let (input, _, edits) = try makeEditor()
    input.setMarkedText("xm", selectedRange: NSRange(location: 2, length: 0))
    _ = input.resignFirstResponder()
    input.unmarkText()
    XCTAssertEqual(input.text, "")
    XCTAssertEqual(edits(), [Edit(.composition, composing: true), Edit(.reset)])
  }

  @MainActor
  func testKeyboardDelegateCannotForwardBackToTheTextView() throws {
    let input = TerminalTextView()
    let delegate = try XCTUnwrap(input.delegate)
    XCTAssertFalse(delegate === input)
    XCTAssertFalse(delegate is UITextView)
  }

  @MainActor
  func testHiddenEditorKeepsLanguageSwitchingAndDisablesEditMenu() {
    let input = TerminalTextView()
    XCTAssertEqual(input.keyboardType, .default)
    XCTAssertEqual(input.autocorrectionType, .no)
    XCTAssertFalse(input.canPerformAction(#selector(UIResponderStandardEditActions.copy(_:)), withSender: nil))
    XCTAssertFalse(input.canPerformAction(#selector(UIResponderStandardEditActions.selectAll(_:)), withSender: nil))
  }

  @MainActor
  func testReturnIsSeparateFromMultilinePasteAndClearsTheEditor() throws {
    let (input, delegate, edits) = try makeEditor()
    input.text = "a"
    delegate.textViewDidChange?(input)
    let end = NSRange(location: 1, length: 0)
    for paste in ["one\ntwo", "\r", "a\r\nb"] {
      XCTAssertEqual(delegate.textView?(input, shouldChangeTextIn: end, replacementText: paste), false)
    }
    XCTAssertEqual(edits(), [Edit(.edit, inserted: "a")])
    XCTAssertEqual(delegate.textView?(input, shouldChangeTextIn: end, replacementText: "\n"), false)
    delegate.textViewDidChange?(input)
    XCTAssertEqual(input.text, "")
    XCTAssertEqual(edits(), [Edit(.edit, inserted: "a"), Edit(.return)])
  }

  @MainActor
  func testLocalCaretMovementInvalidatesRewritesAndRestoresTailInput() throws {
    let (input, delegate, edits) = try makeEditor()
    input.text = "abc"
    delegate.textViewDidChange?(input)
    input.selectedRange = NSRange(location: 1, length: 0)
    delegate.textViewDidChangeSelection?(input)
    XCTAssertEqual(input.selectedRange, NSRange(location: 3, length: 0))
    input.text = "abcd"
    delegate.textViewDidChange?(input)
    XCTAssertEqual(edits(), [Edit(.edit, inserted: "abc"), Edit(.invalidate), Edit(.edit, inserted: "d")])
  }

  @MainActor
  func testBlurIgnoresLateTextChanges() throws {
    let (input, delegate, edits) = try makeEditor()
    _ = input.resignFirstResponder()
    input.text = "xmzd"
    delegate.textViewDidChange?(input)
    XCTAssertEqual(edits(), [Edit(.reset)])
  }
}
