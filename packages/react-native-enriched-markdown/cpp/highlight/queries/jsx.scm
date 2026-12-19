; JSX for the javascript and tsx grammars. Appended rather than merged into
; javascript's highlights because typescript inherits those and has no JSX nodes.

; Intrinsic elements and punctuation, from tree-sitter-javascript 0.23.1
; queries/highlights-jsx.scm (MIT).
(jsx_opening_element (identifier) @tag (#match? @tag "^[a-z][^.]*$"))
(jsx_closing_element (identifier) @tag (#match? @tag "^[a-z][^.]*$"))
(jsx_self_closing_element (identifier) @tag (#match? @tag "^[a-z][^.]*$"))

(jsx_attribute (property_identifier) @attribute)
(jsx_opening_element (["<" ">"]) @punctuation.bracket)
(jsx_closing_element (["</" ">"]) @punctuation.bracket)
(jsx_self_closing_element (["<" "/>"]) @punctuation.bracket)

; Components. TypeScript's query calls every capitalized name a type, so tsx
; needs them said here.
(jsx_opening_element name: (identifier) @constructor (#match? @constructor "^[A-Z]"))
(jsx_closing_element name: (identifier) @constructor (#match? @constructor "^[A-Z]"))
(jsx_self_closing_element name: (identifier) @constructor (#match? @constructor "^[A-Z]"))
(jsx_opening_element name: (member_expression (_) @constructor))
(jsx_closing_element name: (member_expression (_) @constructor))
(jsx_self_closing_element name: (member_expression (_) @constructor))
