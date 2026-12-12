import { loadEnv } from './config.js';
import { createRuntime } from './runtime.js';

// optional .env file (Node 20.12+); real environment variables always win
try {
  process.loadEnvFile('.env');
} catch {
  /* no .env: defaults and the process environment are used */
}

const env = loadEnv();
const runtime = await createRuntime(env);
const server = await runtime.listen(env.port);
// keep-alive/headers timeouts must exceed the slowest upstream so streams are not cut by Node itself
server.keepAliveTimeout = 65_000;

console.log(`Prism gateway listening on http://localhost:${env.port}`);
console.log(`  data plane   POST /v1/chat/completions`);
console.log(`  admin API    /admin/*   (token: ${env.adminToken === 'prism-admin-demo' ? 'default demo token, set ADMIN_TOKEN' : 'from ADMIN_TOKEN'})`);
console.log(`  console      http://localhost:${env.port}/console/`);
console.log(`  database     ${env.databaseUrl.startsWith('pglite') ? 'embedded PGlite (' + env.databaseUrl + ')' : 'PostgreSQL'}`);
console.log(`  embedder     ${runtime.cache.embedder.name}`);

let closing = false;
const shutdown = async (signal: string) => {
  if (closing) return;
  closing = true;
  console.log(`\n${signal} received, shutting down…`);
  setTimeout(() => process.exit(1), 5000).unref();
  await runtime.close();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
