export interface KaTeXRenderOptions {
    displayMode?: boolean;
    throwOnError?: boolean;
    trust?: boolean;
    maxSize?: number;
    maxExpand?: number;
    strict?: boolean | 'ignore' | 'warn' | 'error';
    output?: 'html' | 'mathml' | 'htmlAndMathml';
}
export interface KaTeXInstance {
    renderToString(expression: string, options?: KaTeXRenderOptions): string;
}
/** Synchronously returns the cached KaTeX instance once loaded, or null. */
export declare function getLoadedKaTeX(): KaTeXInstance | null;
/** Registers a lazy stylesheet loader invoked alongside KaTeX loading. */
export declare function registerKaTeXStyleLoader(loader: () => Promise<void> | void): void;
/** Lazily loads KaTeX and any registered stylesheet. Resolves to null if unavailable. */
export declare function loadKaTeX(): Promise<KaTeXInstance | null>;
//# sourceMappingURL=katex.d.ts.map
