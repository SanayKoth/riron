'use strict';

const express = require('express');
const config = require('./lib/config');
const store = require('./lib/store');
const { requestLogger } = require('./lib/logger');
const { errorHandler } = require('./lib/errors');

const app = express();
app.use(express.json());
app.use(requestLogger);

app.get('/health', (req, res) => {
  res.json({ status: 'ok' });
});

app.get('/todos', (req, res) => {
  res.json(store.list());
});

app.get('/todos/:id', (req, res) => {
  const todo = store.get(req.params.id);
  if (!todo) return res.status(404).json({ error: 'todo not found' });
  res.json(todo);
});

app.post('/todos', (req, res) => {
  const title = req.body && req.body.title;
  if (typeof title !== 'string' || title.trim() === '') {
    return res.status(400).json({ error: 'title is required' });
  }
  res.status(201).json(store.create({ title }));
});

app.patch('/todos/:id', (req, res) => {
  const todo = store.update(req.params.id, req.body || {});
  if (!todo) return res.status(404).json({ error: 'todo not found' });
  res.json(todo);
});

app.delete('/todos/:id', (req, res) => {
  if (!store.remove(req.params.id)) return res.status(404).json({ error: 'todo not found' });
  res.status(204).end();
});

app.get('/stats', (req, res) => {
  res.json(store.stats());
});

app.use(errorHandler);

app.listen(config.port, config.host, () => {
  console.log(`todo-api listening on http://${config.host}:${config.port}`);
});
