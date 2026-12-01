'use strict';

const port = Number.parseInt(process.env.PORT, 10);

module.exports = {
  port: Number.isInteger(port) && port > 0 ? port : 3000,
  host: process.env.HOST || '127.0.0.1',
};
