import ExpoModulesCore
import UIKit

final class PaseoTerminalInputView: ExpoView {
  let onTerminalEdit = EventDispatcher()
  let onFocusChange = EventDispatcher()

  private let input = TerminalTextView()
  private var sequence = 0

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    input.onEdit = { [weak self] edit in
      guard let self else { return }
      self.sequence += 1
      self.onTerminalEdit([
        "sequence": self.sequence, "kind": edit.kind.rawValue, "composing": edit.composing,
        "removed": edit.removed, "inserted": edit.inserted,
      ])
    }
    input.onFocus = { [weak self] focused in self?.onFocusChange(["focused": focused]) }
    addSubview(input)
    NotificationCenter.default.addObserver(
      self, selector: #selector(blurInput), name: UIApplication.willResignActiveNotification, object: nil)
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    input.frame = bounds
  }

  override func willMove(toWindow newWindow: UIWindow?) {
    if newWindow == nil { blurInput() }
    super.willMove(toWindow: newWindow)
  }

  func focusInput() {
    _ = input.becomeFirstResponder()
  }

  func showKeyboard() {
    input.showKeyboard()
  }

  @objc func blurInput() {
    _ = input.resignFirstResponder()
  }
}

/// A hidden editor gives the system keyboard its own local composition buffer.
/// Changing or clearing that buffer after every key can replay stale suggestions.
final class TerminalTextView: UITextView {
  // Keyboard Controller proxies the delegate and forwards optional selectors.
  // Pointing it at the editor itself recurses when switching input languages.
  private final class EditorDelegate: NSObject, UITextViewDelegate {
    func textViewDidBeginEditing(_ textView: UITextView) {
      guard let input = textView as? TerminalTextView, !input.active else { return }
      input.active = true
      input.onFocus?(true)
    }

    func textView(_ textView: UITextView, shouldChangeTextIn range: NSRange,
                  replacementText replacement: String) -> Bool {
      (textView as? TerminalTextView)?.shouldChange(range, replacement: replacement) ?? false
    }

    func textViewDidChangeSelection(_ textView: UITextView) {
      (textView as? TerminalTextView)?.selectionChanged()
    }

    func textViewDidChange(_ textView: UITextView) {
      (textView as? TerminalTextView)?.reconcile()
    }
  }

  private let editorDelegate = EditorDelegate()
  var onEdit: ((TerminalInputState.Edit) -> Void)?
  var onFocus: ((Bool) -> Void)?
  private var state = TerminalInputState()
  private var active = false
  private var editing = false
  private var deleting = false
  private var composing: Bool { markedTextRange != nil || state.composing }

  override init(frame: CGRect, textContainer: NSTextContainer?) {
    super.init(frame: frame, textContainer: textContainer)
    delegate = editorDelegate
    isAccessibilityElement = false
    backgroundColor = .clear
    textColor = .clear
    tintColor = .clear
    isScrollEnabled = false
    // Keep the default keyboard type so the globe and non-Latin layouts work.
    autocapitalizationType = .none
    autocorrectionType = .no
    spellCheckingType = .no
    smartQuotesType = .no
    smartDashesType = .no
    smartInsertDeleteType = .no
    if #available(iOS 17.0, *) { inlinePredictionType = .no }
    if #available(iOS 18.0, *) { writingToolsBehavior = .none }
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { fatalError() }

  override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool { false }

  override func buildMenu(with builder: UIMenuBuilder) {
    if #available(iOS 17.0, *) { builder.remove(menu: .autoFill) }
    super.buildMenu(with: builder)
  }

  // iPad can dismiss the keyboard without ending the editing session. Reopen it
  // synchronously without clearing a modifier just selected on the toolbar.
  func showKeyboard() {
    if isFirstResponder {
      guard !composing else {
        reloadInputViews()
        return
      }
      guard super.resignFirstResponder() else { return }
    }
    if !becomeFirstResponder() { endSession() }
  }

  override func resignFirstResponder() -> Bool {
    // UIKit can unmark the current reading while resigning. Disarm first.
    endSession()
    return super.resignFirstResponder()
  }

  private func endSession() {
    guard active else { return }
    clear(submitting: false)
    onFocus?(false)
  }

  private func clear(submitting: Bool) {
    active = false
    state = TerminalInputState()
    deleting = false
    if markedTextRange != nil { super.unmarkText() }
    text = ""
    onEdit?(.init(submitting ? .return : .reset))
    active = submitting
  }

  private func shouldChange(_ range: NSRange, replacement: String) -> Bool {
    guard active else { return false }
    if !composing && NSMaxRange(range) != textStorage.length {
      onEdit?(.init(.invalidate))
      return false
    }
    if replacement.utf8.contains(10) || replacement.utf8.contains(13) {
      // Bracketed paste is handled by the terminal, never by this editor.
      if replacement == "\n", range.length == 0, !composing { clear(submitting: true) }
      return false
    }
    deleting = !composing && replacement.isEmpty && range.length > 0
    return true
  }

  private func selectionChanged() {
    // Dragging the spacebar can move the local caret independently of the PTY.
    // UIKit also reports selection changes in the middle of an edit.
    guard active, !editing, !composing, selectedRange.location != NSNotFound else { return }
    let end = NSRange(location: textStorage.length, length: 0)
    guard selectedRange != end, text == state.confirmed else { return }
    selectedRange = end
    onEdit?(.init(.invalidate))
  }

  // Keep a single key's nested delegate callbacks together. Some IMEs change
  // only the mark on commit. An empty Backspace may have no callback at all.
  private func performEdit(_ change: () -> Void) {
    if editing { return change() }
    editing = true
    change()
    editing = false
    reconcile()
  }

  override func setMarkedText(_ markedText: String?, selectedRange: NSRange) {
    performEdit { super.setMarkedText(markedText, selectedRange: selectedRange) }
  }

  override func unmarkText() {
    performEdit { super.unmarkText() }
  }

  override func insertText(_ text: String) {
    performEdit { super.insertText(text) }
  }

  override func deleteBackward() {
    let sendDelete = !composing
    performEdit {
      super.deleteBackward()
      deleting = sendDelete
    }
  }

  private func reconcile() {
    guard active, !editing else { return }
    let marked = markedTextRange.map { range in
      NSRange(location: offset(from: beginningOfDocument, to: range.start),
              length: offset(from: range.start, to: range.end))
    }
    let edit = state.update(text, marked: marked, deleting: deleting)
    deleting = false
    if let edit { onEdit?(edit) }
  }

  // The window already routes physical arrows. Keep them out of this buffer
  // unless the IME owns the selection.
  override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
    guard !composing else { return super.pressesBegan(presses, with: event) }
    let remaining = presses.filter { press in
      switch press.key?.keyCode {
      case .keyboardLeftArrow, .keyboardRightArrow, .keyboardUpArrow, .keyboardDownArrow:
        return false
      default:
        return true
      }
    }
    if remaining.count != presses.count { onEdit?(.init(.invalidate)) }
    if !remaining.isEmpty { super.pressesBegan(remaining, with: event) }
  }
}
