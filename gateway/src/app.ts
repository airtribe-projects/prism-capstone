import { existsSync } from 'node:fs';
import { join } from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { adminRouter, type AdminDeps } from './http/admin.js';
import { ChatHandler, type ChatDeps } from './http/chat.js';
import { Errors, GatewayError } from './http/errors.js';

export interface AppDeps {
  chat: ChatDeps;
  admin: AdminDeps;
  consoleDir: string;
}

/** Express app factory: no listening, no I/O at import time, so tests can mount it on an ephemeral port. */
export function createApp(deps: AppDeps): express.Express {
  const app = express();
  app.disable('x-powered-by');

  const chat = new ChatHandler(deps.chat);

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', service: 'prism-gateway' });
  });

  // The body is read as raw text and parsed inside the handler so that malformed JSON can be rejected
  // with a logged, attributable 400 (the key is known by then) instead of dying in middleware.
  app.post('/v1/chat/completions', express.text({ type: () => true, limit: '1mb' }), (req, res, next) => {
    chat.handle(req, res).catch(next);
  });

  app.get('/v1/models', (req, res) => {
    const auth = deps.chat.keys.authenticate(req.header('authorization'));
    if (!auth.ok) throw auth.reason === 'missing' ? Errors.missingKey() : auth.reason === 'disabled' ? Errors.disabledKey() : Errors.invalidKey();
    res.json({
      object: 'list',
      data: auth.key.allowlist.map((id) => ({ id, object: 'model', owned_by: 'prism' })),
    });
  });

  app.use('/admin', adminRouter(deps.admin));

  /* ---------------------------- ops console --------------------------- */
  const index = join(deps.consoleDir, 'index.html');
  if (existsSync(index)) {
    app.use('/console', express.static(deps.consoleDir));
    app.get(/^\/console(\/.*)?$/, (_req, res) => res.sendFile(index));
    app.get('/', (_req, res) => res.redirect('/console/'));
  } else {
    app.get(/^\/console(\/.*)?$/, (_req, res) => {
      res
        .status(200)
        .type('html')
        .send('<h1>Prism console not built</h1><p>Run <code>npm run console:install &amp;&amp; npm run console:build</code>, then reload.</p>');
    });
  }

  app.use((_req, res) => {
    res.status(404).json({ error: { message: 'Route not found.', type: 'not_found_error', code: 'route_not_found' } });
  });

  app.use((err: any, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    if (err instanceof GatewayError) {
      for (const [k, v] of Object.entries(err.headers)) res.setHeader(k, v);
      return void res.status(err.status).json(err.toBody());
    }
    if (err?.type === 'entity.too.large') {
      return void res.status(413).json({ error: { message: 'Request body too large (limit 1 MB).', type: 'invalid_request_error', code: 'request_too_large' } });
    }
    if (err?.status && err.status < 500) {
      return void res.status(err.status).json({ error: { message: err.message ?? 'Bad request.', type: 'invalid_request_error', code: 'invalid_request' } });
    }
    console.error('unhandled error:', err);
    res.status(500).json({ error: { message: 'Internal gateway error.', type: 'server_error', code: 'internal_error' } });
  });

  return app;
}
