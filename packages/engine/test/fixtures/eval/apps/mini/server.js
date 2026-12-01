'use strict';
// A dependency-free app with a tiny Express-style router, for the eval runner test.
const http = require('node:http');

const routes = [];
const app = {
  get(path, handler) {
    routes.push({ path, handler });
  },
};
const send = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};
const match = (pattern, url) => {
  const p = pattern.split('/');
  const u = url.split('/');
  if (p.length !== u.length) return null;
  const params = {};
  for (let i = 0; i < p.length; i++) {
    if (p[i].startsWith(':')) params[p[i].slice(1)] = decodeURIComponent(u[i]);
    else if (p[i] !== u[i]) return null;
  }
  return params;
};

const ITEMS = [
  { id: 'i-7', name: 'seven' },
  { id: 'i-9', name: 'nine' },
];

app.get('/health', (req, res) => {
  send(res, 200, { ok: true });
});
app.get('/items', (req, res) => {
  send(res, 200, ITEMS);
});
app.get('/items/:id', (req, res, params) => {
  const item = ITEMS.find((candidate) => candidate.id === params.id);
  if (!item) return send(res, 404, { error: 'not found' });
  send(res, 200, item);
});

http
  .createServer((req, res) => {
    const url = req.url.split('?')[0];
    for (const route of routes) {
      const params = req.method === 'GET' ? match(route.path, url) : null;
      if (!params) continue;
      try {
        return route.handler(req, res, params);
      } catch (error) {
        console.error(error.stack);
        return send(res, 500, { error: 'internal error' });
      }
    }
    send(res, 404, { error: 'not found' });
  })
  .listen(Number(process.env.PORT), '127.0.0.1');
