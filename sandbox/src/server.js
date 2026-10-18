import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { calculateTotal } from './pricing.js';

const PORT = Number(process.env.PORT ?? 3000);

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

export const server = createServer(async (req, res) => {
  const send = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  try {
    if (req.method === 'GET' && req.url === '/health') return send(200, { status: 'ok' });

    if (req.method === 'POST' && req.url === '/checkout') {
      const { items = [], coupon } = await readJson(req);
      return send(200, { total: calculateTotal(items, coupon) });
    }

    send(404, { error: 'Not found' });
  } catch (err) {
    send(500, { error: err.message });
  }
});

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  server.listen(PORT, () => console.log(`sandbox service listening on :${PORT}`));
}
