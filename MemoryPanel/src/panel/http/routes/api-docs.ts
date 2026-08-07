import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Context, Hono } from 'hono';

const require = createRequire(import.meta.url);
const swaggerUiDist = require('swagger-ui-dist') as { absolutePath: () => string };
const swaggerAssetRoot = swaggerUiDist.absolutePath();
const panelRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

const specCandidates = {
  meta: [
    path.join(panelRoot, 'runtime-docs', 'meta-api.openapi.yaml'),
    path.join(panelRoot, 'docs', 'api', 'meta-api.openapi.yaml'),
  ],
  knowledge: [
    path.join(panelRoot, 'runtime-docs', 'knowledge-api.openapi.yaml'),
    path.resolve(panelRoot, '..', 'MemoryKnowledge', 'openapi.yaml'),
  ],
} as const;

const swaggerAssets: Record<string, string> = {
  'swagger-ui.css': 'text/css; charset=utf-8',
  'swagger-ui-bundle.js': 'application/javascript; charset=utf-8',
  'swagger-ui-standalone-preset.js': 'application/javascript; charset=utf-8',
  'favicon-32x32.png': 'image/png',
};

function readFirst(candidates: readonly string[]): Buffer {
  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      return readFileSync(candidate);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('API specification not found');
}

function renderSwaggerPage(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="description" content="TencentDB Agent Memory API documentation">
  <title>TencentDB Agent Memory API</title>
  <link rel="icon" type="image/png" href="/api-docs/assets/favicon-32x32.png">
  <link rel="stylesheet" href="/api-docs/assets/swagger-ui.css">
  <style>
    html { box-sizing: border-box; overflow-y: scroll; }
    *, *::before, *::after { box-sizing: inherit; }
    body { margin: 0; background: #f5f7fa; }
    .docs-note { padding: 10px 24px; color: #334155; background: #e0f2fe; border-bottom: 1px solid #bae6fd; font: 14px/1.5 system-ui, sans-serif; }
    .docs-note code { padding: 1px 5px; border-radius: 4px; background: #fff; }
  </style>
</head>
<body>
  <div class="docs-note">
    右上角可切换 <strong>Memory Hub / Team Meta API</strong> 与 <strong>Knowledge / CodeGraph API</strong>。
    真实用户密钥只应在受信任环境中临时填写，不要写入文档或截图。
  </div>
  <div id="swagger-ui"></div>
  <script src="/api-docs/assets/swagger-ui-bundle.js"></script>
  <script src="/api-docs/assets/swagger-ui-standalone-preset.js"></script>
  <script>
    window.addEventListener('load', function () {
      window.ui = SwaggerUIBundle({
        urls: [
          { name: 'Memory Hub / Team Meta API', url: '/api-docs/specs/meta-api.openapi.yaml' },
          { name: 'Knowledge / CodeGraph API', url: '/api-docs/specs/knowledge-api.openapi.yaml' }
        ],
        'urls.primaryName': 'Memory Hub / Team Meta API',
        dom_id: '#swagger-ui',
        deepLinking: true,
        displayRequestDuration: true,
        persistAuthorization: false,
        validatorUrl: null,
        presets: [SwaggerUIBundle.presets.apis, SwaggerUIStandalonePreset],
        layout: 'StandaloneLayout'
      });
    });
  </script>
</body>
</html>`;
}

export function registerApiDocsRoutes(app: Hono): void {
  const render = (c: Context) => {
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    return c.html(renderSwaggerPage());
  };

  app.get('/api-docs', render);
  app.get('/api-docs/', render);

  app.get('/api-docs/specs/meta-api.openapi.yaml', (c) => {
    const body = readFirst(specCandidates.meta);
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    return c.body(new Uint8Array(body), 200, { 'Content-Type': 'application/yaml; charset=utf-8' });
  });

  app.get('/api-docs/specs/knowledge-api.openapi.yaml', (c) => {
    const body = readFirst(specCandidates.knowledge);
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    return c.body(new Uint8Array(body), 200, { 'Content-Type': 'application/yaml; charset=utf-8' });
  });

  app.get('/api-docs/assets/:asset', (c) => {
    const asset = c.req.param('asset');
    const contentType = swaggerAssets[asset];
    if (!contentType) return c.notFound();
    const body = readFileSync(path.join(swaggerAssetRoot, asset));
    c.header('Cache-Control', 'public, max-age=31536000, immutable');
    c.header('X-Content-Type-Options', 'nosniff');
    return c.body(new Uint8Array(body), 200, { 'Content-Type': contentType });
  });
}
