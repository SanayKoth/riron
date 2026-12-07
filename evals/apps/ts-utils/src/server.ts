import { createServer } from 'node:http';
import { chunk } from './arrays.ts';
import { describe } from './stats.ts';
import { slugify, titleCase } from './strings.ts';

interface HandlerResult {
  status: number;
  body: unknown;
}
type Handler = (url: URL) => HandlerResult;

const routes = new Map<string, Handler>();
const app = {
  get(path: string, handler: Handler): void {
    routes.set(path, handler);
  },
};

app.get('/health', () => ({ status: 200, body: { status: 'ok' } }));

app.get('/slug', (url) => {
  const text = url.searchParams.get('text') ?? '';
  if (text.trim() === '') return { status: 400, body: { error: 'text is required' } };
  return { status: 200, body: { text, slug: slugify(text), title: titleCase(text) } };
});

app.get('/stats', (url) => {
  const raw = url.searchParams.get('values') ?? '';
  const values = raw.split(',').filter((part) => part !== '').map(Number);
  if (values.length === 0 || values.some((value) => Number.isNaN(value))) {
    return { status: 400, body: { error: 'values must be a comma-separated list of numbers' } };
  }
  return { status: 200, body: describe(values) };
});

app.get('/chunk', (url) => {
  const items = (url.searchParams.get('items') ?? '').split(',').filter((part) => part !== '');
  const size = Number(url.searchParams.get('size') ?? '2');
  try {
    return { status: 200, body: { chunks: chunk(items, size) } };
  } catch (error) {
    return { status: 400, body: { error: (error as Error).message } };
  }
});

const port = Number.parseInt(process.env.PORT ?? '', 10) || 3000;
const host = process.env.HOST || '127.0.0.1';

createServer((request, response) => {
  const url = new URL(request.url ?? '/', `http://${host}`);
  const handler = request.method === 'GET' ? routes.get(url.pathname) : undefined;
  const result: HandlerResult = handler === undefined ? { status: 404, body: { error: 'not found' } } : handler(url);
  response.writeHead(result.status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(result.body));
}).listen(port, host, () => {
  console.log(`ts-utils listening on http://${host}:${port}`);
});
