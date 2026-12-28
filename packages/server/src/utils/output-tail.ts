/** Keeps the end of a command's output stream, where a failing command prints its error. */
export class OutputTail {
  private tail = "";
  private totalChars = 0;

  constructor(private readonly maxChars: number) {}

  append(text: string): void {
    this.totalChars += text.length;
    this.tail += text;
    // Trim in batches: trimming on every small chunk would copy the whole tail each time.
    if (this.tail.length > this.maxChars * 2) {
      this.tail = this.tail.slice(-this.maxChars);
    }
  }

  /** The retained output, led by the number of characters dropped before it, if any. */
  toString(): string {
    if (this.totalChars <= this.maxChars) return this.tail;
    const kept = this.tail.slice(-this.maxChars);
    return `...<${this.totalChars - kept.length} earlier characters omitted>...\n${kept}`;
  }
}
