import Foundation

/// UIKit owns the marked range. Only the prefix before it has been confirmed.
struct TerminalInputState {
  struct Edit: Equatable {
    enum Kind: String {
      case edit, delete, `return`, reset, invalidate, composition
    }

    let kind: Kind
    let composing: Bool
    let removed: String
    let inserted: String

    init(_ kind: Kind, composing: Bool = false, removed: String = "", inserted: String = "") {
      self.kind = kind
      self.composing = composing
      self.removed = removed
      self.inserted = inserted
    }
  }

  private(set) var composing = false
  private(set) var confirmed = ""
  private var ignoringComposition = false

  mutating func update(_ text: String, marked: NSRange?, deleting: Bool = false) -> Edit? {
    let wasComposing = composing
    composing = marked != nil
    let previous = confirmed
    confirmed = marked.map { (text as NSString).substring(to: $0.location) } ?? text

    // An IME can move its mark into a word we have already sent. Neither that
    // word nor a newly selected replacement is safe to replay in a terminal.
    let appending = confirmed.utf8.starts(with: previous.utf8)
    if ignoringComposition || ((composing || wasComposing) && !appending)
      || (marked.map { NSMaxRange($0) != text.utf16.count } ?? false) {
      let wasIgnoring = ignoringComposition
      ignoringComposition = composing
      return wasIgnoring && composing ? nil : Edit(.invalidate, composing: composing)
    }

    let delete = deleting && !wasComposing && !composing
    if appending {
      if previous.utf8.count == confirmed.utf8.count {
        if delete { return Edit(.delete) }
        return composing == wasComposing ? nil : Edit(.composition, composing: composing)
      }
      let inserted = (confirmed as NSString).substring(from: previous.utf16.count)
      return Edit(.edit, composing: composing, inserted: inserted)
    }

    // Unmarked keyboards (e.g. Hangul) can rewrite the trailing syllable.
    // Leave the decision to erase it to the terminal's actual dispatch site.
    // Compare scalars so two emoji never share half a UTF-16 surrogate pair.
    let old = previous.unicodeScalars
    let new = confirmed.unicodeScalars
    let common = zip(old, new).lazy.prefix(while: ==).count
    return Edit(delete ? .delete : .edit, removed: String(old.dropFirst(common)),
                inserted: String(new.dropFirst(common)))
  }
}
