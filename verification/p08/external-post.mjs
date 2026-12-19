import { request } from 'node:http';
import { randomUUID } from 'node:crypto';

// New connection and transport identity on every delivery, including retries.
export function post(port, job) {
  return new Promise((resolve, reject) => {
    const headers = { 'X-Transport-ID': randomUUID(), 'X-Reference': job.reference };
    if (job.policy === 'keyed') headers['Idempotency-Key'] = job.reference;
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path: '/' + job.kind,
        method: 'POST',
        agent: false,
        headers,
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('error', reject);
        res.on('end', () => resolve({ status: res.statusCode, body }));
      },
    );
    req.setTimeout(15000, () => req.destroy(new Error('External request timed out')));
    req.on('error', reject);
    req.end(JSON.stringify(job.payload));
  });
}

// This isolated sender has no database connection. The parent records a
// completion only if the process returns a successful provider response.
if (process.send && process.argv[2] === '--deliver-once') {
  process.once('message', async ({ port, job }) => {
    const reply = await post(port, job);
    process.send(reply);
    process.disconnect();
  });
}
