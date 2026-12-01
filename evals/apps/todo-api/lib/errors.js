'use strict';

// Express error-handling middleware: it must be registered last and takes four arguments.
// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, next) {
  const status = Number.isInteger(err.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
  if (status >= 500) console.error(err.stack || String(err));
  res.status(status).json({ error: status >= 500 ? 'internal error' : err.message });
}

module.exports = { errorHandler };
