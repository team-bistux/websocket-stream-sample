import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { loadConfig } from './config.js';
import { loadStaticAudio } from './audioLoader.js';
import { createLogger } from './logger.js';
import { resolveUpgradeRoute } from './routing.js';
import { CallSession } from './session.js';

/**
 * Starts the HTTP + WebSocket server for sip-media-go.
 * AI agent developers can pass `onInboundAudio` to receive decoded 8 kHz mono PCMU frames.
 */
export async function startServer({ config: customConfig, onInboundAudio } = {}) {
  const config = customConfig || loadConfig();
  const logger = createLogger(config);
  const audio = await loadStaticAudio(config.staticAudioFile, config.chunkSizeBytes);

  const activeSessions = new Set();
  const wss = new WebSocketServer({ noServer: true });

  const httpServer = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'ok',
          mode: config.mode,
          activeSessions: activeSessions.size,
          audioFile: audio.filePath,
          audioDurationMs: audio.durationMs,
        }),
      );
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('WebSocket endpoint only');
  });

  httpServer.on('upgrade', (req, socket, head) => {
    const route = resolveUpgradeRoute(req.url, config);
    const remoteAddress = req.socket?.remoteAddress || 'unknown';

    if (!route.matched) {
      logger.connectionRejected({
        mode: config.mode,
        rawUrl: req.url,
        remoteAddress,
        reason: route.reason,
      });
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      logger.connectionOpen({
        mode: route.mode,
        rawUrl: req.url,
        remoteAddress,
        params: route.params,
      });

      const session = new CallSession({
        ws,
        route,
        config,
        audio,
        logger,
        onInboundAudio,
      });

      activeSessions.add(session);
      ws.on('close', () => {
        activeSessions.delete(session);
      });
    });
  });

  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(config.port, config.host, () => {
      httpServer.removeListener('error', reject);
      resolve();
    });
  });

  const address = httpServer.address();
  const boundPort = typeof address === 'object' && address ? address.port : config.port;
  const expectedPath =
    config.mode === 'websocket_proxy'
      ? config.wsProxyPath
      : `${config.wsAgentBasePath === '/' ? '' : config.wsAgentBasePath}/:destination/:fromNumber/:callerID`;

  logger.info('WebSocket server listening', {
    mode: config.mode,
    listenUrl: `ws://${config.host}:${boundPort}${expectedPath}`,
    staticAudio: {
      file: audio.filePath,
      source: audio.sourceDescription,
      pcmuBytes: audio.pcmuBytes,
      durationMs: audio.durationMs,
      chunks: audio.chunkCount,
      chunkSizeBytes: config.chunkSizeBytes,
      chunkIntervalMs: config.chunkIntervalMs,
    },
    logging: {
      logSignalling: config.logSignalling,
      inboundLogMode: config.inboundLogMode,
    },
  });

  async function close() {
    for (const session of activeSessions) {
      session.stopStreaming();
      session.ws.close(1001, 'Server shutting down');
    }
    await new Promise((resolve) => wss.close(() => resolve()));
    await new Promise((resolve) => httpServer.close(() => resolve()));
  }

  return { httpServer, wss, port: boundPort, config, audio, close };
}

const isMainModule =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainModule) {
  let server;
  try {
    server = await startServer();
  } catch (err) {
    console.error('[FATAL] Failed to start server:', err);
    process.exit(1);
  }

  const shutdown = async (signal) => {
    console.log(`\nReceived ${signal}, shutting down...`);
    await server.close();
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}
