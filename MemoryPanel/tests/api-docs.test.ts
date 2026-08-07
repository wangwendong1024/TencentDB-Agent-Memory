import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { describe, expect, it } from 'vitest';
import { registerApiDocsRoutes } from '../src/panel/http/routes/api-docs.js';

function createApp(): Hono {
  const app = new Hono();
  registerApiDocsRoutes(app);
  return app;
}

describe('API documentation routes', () => {
  it('serves one Swagger UI with both specifications', async () => {
    const response = await createApp().request('/api-docs');
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/html');
    expect(html).toContain('Memory Hub / Team Meta API');
    expect(html).toContain('/api-docs/specs/meta-api.openapi.yaml');
    expect(html).toContain('/api-docs/specs/knowledge-api.openapi.yaml');
    expect(html).toContain('validatorUrl: null');
    expect(html).toContain('persistAuthorization: false');
  });

  it('serves the bundled OpenAPI specifications', async () => {
    const app = createApp();
    const meta = await app.request('/api-docs/specs/meta-api.openapi.yaml');
    const knowledge = await app.request('/api-docs/specs/knowledge-api.openapi.yaml');

    expect(meta.status).toBe(200);
    expect(meta.headers.get('content-type')).toContain('application/yaml');
    expect(await meta.text()).toContain('/api/v1/meta/team/create:');
    expect(knowledge.status).toBe(200);
    expect(await knowledge.text()).toContain('/code-graph/sync:');
  });

  it('serves pinned local Swagger UI assets and rejects unknown files', async () => {
    const app = createApp();
    const css = await app.request('/api-docs/assets/swagger-ui.css');
    const missing = await app.request('/api-docs/assets/not-allowed.js');

    expect(css.status).toBe(200);
    expect(css.headers.get('content-type')).toContain('text/css');
    expect((await css.text()).length).toBeGreaterThan(100_000);
    expect(missing.status).toBe(404);
  });

  it('is reachable over a real HTTP listener', async () => {
    const app = createApp();
    let resolvePort: (port: number) => void;
    const portReady = new Promise<number>((resolve) => { resolvePort = resolve; });
    const server = serve(
      { fetch: app.fetch, hostname: '127.0.0.1', port: 0 },
      (info) => resolvePort(info.port),
    );

    try {
      const port = await portReady;
      const response = await fetch(`http://127.0.0.1:${port}/api-docs`);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain('/api-docs/assets/swagger-ui-bundle.js');
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
  });
});
