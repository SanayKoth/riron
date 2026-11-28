export const LOG_CAP_BYTES = 1024 * 1024;
export const LOG_HEAD_BYTES = 256 * 1024;

/**
 * In-memory log capped at 1 MB: the first 256 KB are kept, then only the latest bytes, with a
 * marker where bytes were cut.
 */
export class LogBuffer {
  private head: Buffer[] = [];
  private headBytes = 0;
  private tail: Buffer[] = [];
  private tailBytes = 0;
  private cutBytes = 0;
  private readonly tailLimit: number;

  constructor(
    private readonly headLimit: number = LOG_HEAD_BYTES,
    capBytes: number = LOG_CAP_BYTES,
  ) {
    this.tailLimit = capBytes - headLimit;
  }

  append(chunk: Buffer): void {
    let rest = chunk;
    if (this.headBytes < this.headLimit) {
      const take = Math.min(this.headLimit - this.headBytes, rest.length);
      this.head.push(rest.subarray(0, take));
      this.headBytes += take;
      rest = rest.subarray(take);
    }
    if (rest.length === 0) return;
    this.tail.push(rest);
    this.tailBytes += rest.length;
    while (this.tailBytes > this.tailLimit) {
      const first = this.tail[0] as Buffer;
      const excess = this.tailBytes - this.tailLimit;
      if (first.length <= excess) {
        this.tail.shift();
        this.tailBytes -= first.length;
        this.cutBytes += first.length;
      } else {
        this.tail[0] = first.subarray(excess);
        this.tailBytes -= excess;
        this.cutBytes += excess;
      }
    }
  }

  get truncated(): boolean {
    return this.cutBytes > 0;
  }

  get totalBytes(): number {
    return this.headBytes + this.tailBytes;
  }

  toString(): string {
    const head = Buffer.concat(this.head).toString('utf8');
    const tail = Buffer.concat(this.tail).toString('utf8');
    return this.cutBytes > 0 ? `${head}\n[... ${this.cutBytes} bytes cut ...]\n${tail}` : head + tail;
  }

  /** The last `maxLines` lines (and at most `maxChars` characters) of the log. */
  tailText(maxLines = 200, maxChars = 64 * 1024): string {
    let text = this.toString();
    if (text.length > maxChars) text = text.slice(text.length - maxChars);
    const lines = text.split('\n');
    const hadTrailingNewline = lines.at(-1) === '';
    const kept = lines.slice(-(maxLines + (hadTrailingNewline ? 1 : 0)));
    return kept.join('\n');
  }
}
