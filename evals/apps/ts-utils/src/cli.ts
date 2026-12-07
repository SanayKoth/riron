import { slugify, titleCase, wordCount } from './strings.ts';
import { describe } from './stats.ts';
import { formatSummary } from './table.ts';

export const VERSION = '1.0.0';

const HELP = [
  'Usage: ts-utils <command> [arguments]',
  '',
  'Commands:',
  '  slug <text...>      print a URL-safe slug',
  '  title <text...>     print the text in Title Case',
  '  words <text...>     print the number of words',
  '  stats <numbers...>  print a summary table of the numbers',
  '',
  'Options:',
  '  --help       show this text',
  '  --version    show the version',
].join('\n');

/** Runs one command and returns what to print and the exit code. */
export function main(argv: string[]): { output: string; code: number } {
  const [command, ...rest] = argv;
  switch (command) {
    case undefined:
    case '--help':
      return { output: HELP, code: 0 };
    case '--version':
      return { output: VERSION, code: 0 };
    case 'slug':
      return { output: slugify(rest.join(' ')), code: 0 };
    case 'title':
      return { output: titleCase(rest.join(' ')), code: 0 };
    case 'words':
      return { output: String(wordCount(rest.join(' '))), code: 0 };
    case 'stats': {
      const values = rest.map(Number);
      if (values.length === 0 || values.some((value) => Number.isNaN(value))) {
        return { output: 'stats needs one or more numbers', code: 2 };
      }
      return { output: formatSummary(describe(values)), code: 0 };
    }
    default:
      return { output: `unknown command: ${command}\n${HELP}`, code: 2 };
  }
}
