// A small Fastify plugin that labels every response with the service name.
export default async function headersPlugin(app) {
  app.addHook('onSend', async (request, reply) => {
    reply.header('x-served-by', 'notes-app');
  });
}
