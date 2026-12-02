import { createBridge, loadSettings } from './bridge.mjs';

try {
  const settings = loadSettings(process.env);
  const app = createBridge(settings);
  const server = app.listen(settings.port, '127.0.0.1', () => {
    console.log(`WinMCP OAuth ping test listening on 127.0.0.1:${settings.port}`);
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.on('error', (error) => {
    console.error(`Could not start OAuth test listener (${error.code ?? 'unknown error'})`);
    process.exitCode = 1;
  });
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
