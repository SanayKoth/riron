// Kept from the first version of the project. Known issues, not fixed yet:
// - parseCsvLine splits inside quoted fields (see test/known-issues.test.ts);
// - legacyDefaults has a stray property that the type does not allow.

export function parseCsvLine(line: string): string[] {
  return line.split(',').map((field) => field.trim());
}

export const legacyDefaults: { delimiter: string } = { delimiter: ',', trim: true };
