/** Lower-case, accent-free, dash-separated text for URLs and file names. */
export function slugify(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** "hello  WORLD" becomes "Hello World". */
export function titleCase(text: string): string {
  return text
    .split(/\s+/)
    .filter((word) => word !== '')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(' ');
}

/** Cuts the text to at most `max` characters, ending in an ellipsis when it was cut. */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

export function wordCount(text: string): number {
  const words = text.trim().split(/\s+/);
  return words.filter((word) => word !== '').length;
}
