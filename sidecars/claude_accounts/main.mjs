import { createRequire } from 'node:module';
import { SidecarApp, Response } from 'sidecar_sdk';

const require = createRequire(import.meta.url);
const { Controller } = require('../../out/controller.js');
const { createSidecarRoutes, startIpcServer } = require('../../out/sidecar.js');
const { startOpenAiBridge } = require('../../out/bridge.js');

const controller = new Controller();
await controller.init({ daemon: true });
const ipc = await startIpcServer(controller);
const bridgePort = controller.configStore.get().bridgePort;
let bridge = null;
if (bridgePort > 0) {
  try {
    bridge = await startOpenAiBridge(controller, bridgePort);
  } catch (err) {
    controller.log.warn(`TailSwap OpenAI bridge skipped on port ${bridgePort}: ${err && err.message ? err.message : String(err)}`);
  }
}
const routes = createSidecarRoutes(controller);

const app = new SidecarApp();
const toRes = (r) =>
  new Response(JSON.stringify(r.body), { status: r.status, contentType: r.contentType || 'application/json; charset=utf-8' });

app.page('/', () => new Response(routes.getUiHtml(), { status: 200, contentType: 'text/html; charset=utf-8' }));
for (const asset of ['view.css', 'view.js', 'logo.svg']) {
  app.api(`/media/${asset}`, () => {
    const r = routes.getMediaAsset(asset);
    return new Response(r.body, { status: r.status, contentType: r.contentType });
  }, 'GET');
}
app.api('/api/state', (q) => routes.handleApi('GET', '/api/state', q).then(toRes), 'GET');
app.api('/api/logs', (q) => routes.handleApi('GET', '/api/logs', q).then(toRes), 'GET');
for (const apiPath of ['/api/message', '/api/config', '/api/prompt']) {
  app.api(apiPath, (body) => routes.handleApi('POST', apiPath, {}, body).then(toRes), 'POST');
}

await app.run();

const shutdown = async () => {
  await bridge?.stop().catch(() => undefined);
  await ipc.stop().catch(() => undefined);
  controller.dispose();
  await app.close().catch(() => undefined);
  process.exit(0);
};
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
