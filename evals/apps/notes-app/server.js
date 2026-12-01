import Fastify from 'fastify';
import headersPlugin from './lib/headers.js';
import * as store from './lib/store.js';
import { slugify } from './lib/text.js';

const port = Number.parseInt(process.env.PORT, 10) || 3000;
const host = process.env.HOST || '127.0.0.1';

const app = Fastify();
await app.register(headersPlugin);

app.get('/health', async () => ({ status: 'ok' }));

app.get('/notes', async () => {
  return store
    .all()
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map(({ slug, title, tags, createdAt }) => ({ slug, title, tags, createdAt }));
});

app.get('/notes/:slug', async (request, reply) => {
  const note = store.get(request.params.slug);
  if (note === undefined) return reply.code(404).send({ error: 'note not found' });
  return note;
});

app.post('/notes', async (request, reply) => {
  const { title, body = '', tags = [], slug } = request.body ?? {};
  if (typeof title !== 'string' || title.trim() === '') {
    return reply.code(400).send({ error: 'title is required' });
  }
  const noteSlug = slugify(slug ?? title);
  if (noteSlug === '') return reply.code(400).send({ error: 'could not make a slug from that title' });
  if (store.has(noteSlug)) return reply.code(409).send({ error: `a note called "${noteSlug}" already exists` });
  const note = store.add({
    slug: noteSlug,
    title: title.trim(),
    body: String(body),
    tags: Array.isArray(tags) ? tags.map(String) : [],
    meta: { author: 'anonymous', pinned: false },
    createdAt: new Date().toISOString(),
  });
  return reply.code(201).send(note);
});

app.get('/search', async (request) => {
  const q = (request.query.q ?? '').toLowerCase();
  if (q === '') return [];
  return store
    .all()
    .filter((note) => `${note.title} ${note.body} ${note.tags.join(' ')}`.toLowerCase().includes(q))
    .map(({ slug, title }) => ({ slug, title }));
});

app.get('/tags', async () => {
  const counts = new Map();
  for (const note of store.all()) {
    const names = note.tags.length > 0 ? note.tags : ['(untagged)'];
    for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts].map(([tag, count]) => ({ tag, count })).sort((a, b) => a.tag.localeCompare(b.tag));
});

await app.listen({ port, host });
console.log(`notes-app listening on http://${host}:${port}`);
