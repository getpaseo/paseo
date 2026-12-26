/**
 * The default syntax palette of a code block: GitHub dark (Primer
 * prettylights), tuned for the dark code block background (#1F2937). Native and
 * web read these; native holds no default of its own.
 */
export declare const DEFAULT_SYNTAX_COLORS: {
    keyword: string;
    comment: string;
    string: string;
    number: string;
    literal: string;
    function: string;
    definition: string;
    classColor: string;
    type: string;
    tag: string;
    attribute: string;
    property: string;
    variable: string;
    operatorColor: string;
    punctuation: string;
    regexp: string;
    escape: string;
    meta: string;
    heading: string;
    link: string;
    diffAddition: string;
    diffDeletion: string;
};
export type SyntaxColorKey = keyof typeof DEFAULT_SYNTAX_COLORS;
export declare const PUBLIC_SYNTAX_TOKEN_KEYS: Partial<Record<string, string>>;
//# sourceMappingURL=codeSyntaxDefaults.d.ts.map