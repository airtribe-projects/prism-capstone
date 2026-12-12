/**
 * Starts the two pack mock providers (alpha :19001, beta :9002) in one terminal.
 *   npm run mocks
 * Ctrl+C stops both. Failure injection: POST http://localhost:19001/admin/config {"mode":"down"} etc.
 */
import { killTree, spawnPython, waitForHttp } from './lib.js';

const alpha = spawnPython('scripts/mock_provider.py', ['--port', '19001', '--name', 'alpha']);
const beta = spawnPython('scripts/mock_provider.py', ['--port', '9002', '--name', 'beta']);

const stop = () => {
  killTree(alpha);
  killTree(beta);
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
for (const [name, child] of [['alpha', alpha], ['beta', beta]] as const) {
  child.on('exit', (code) => {
    if (code) console.error(`mock ${name} exited with code ${code}`);
  });
}

await Promise.all([waitForHttp('http://localhost:19001/health'), waitForHttp('http://localhost:9002/health')]);
console.log('mock providers ready: alpha http://localhost:19001, beta http://localhost:9002 (Ctrl+C to stop)');
