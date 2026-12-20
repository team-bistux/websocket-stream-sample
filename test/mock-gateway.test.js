import assert from 'node:assert/strict';
import path from 'node:path';
import { WebSocket } from 'ws';
import { loadConfig } from '../src/config.js';
import { startServer } from '../src/index.js';
import { loadStaticAudio } from '../src/audioLoader.js';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');

function openWs(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function expectUpgradeRejected(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once('open', () => {
      ws.close();
      reject(new Error(`Expected upgrade rejection for ${url}, but connection opened`));
    });
    ws.once('unexpected-response', (_req, res) => {
      resolve(res.statusCode);
    });
    ws.once('error', (err) => {
      resolve(err.message);
    });
  });
}

async function testAudioLoader() {
  const audioPath = path.join(ROOT_DIR, 'sample-audio.wav');
  const audio = await loadStaticAudio(audioPath, 160);

  assert.equal(audio.pcmuBytes % 160, 0, 'PCMU bytes must align to 160-byte frames');
  assert.ok(audio.pcmuBytes >= 72000, `Expected ~9s of 8kHz PCMU, got ${audio.pcmuBytes} bytes`);
  assert.ok(audio.durationMs >= 8900 && audio.durationMs <= 9100, `Unexpected duration ${audio.durationMs}ms`);
  assert.equal(audio.chunkCount, audio.pcmuBytes / 160);
  console.log('[TEST] audioLoader verified:', {
    sourceDescription: audio.sourceDescription,
    pcmuBytes: audio.pcmuBytes,
    durationMs: audio.durationMs,
    chunkCount: audio.chunkCount,
  });
}

async function testTwilioWsExactPathMode() {
  const config = loadConfig({
    loadEnvFile: false,
    rootDir: ROOT_DIR,
    env: {
      GATEWAY_MODE: 'ws',
      HOST: '127.0.0.1',
      PORT: '1',
      WS_PATH: '/provider-stream',
      STATIC_AUDIO_FILE: './sample-audio.wav',
      CHUNK_SIZE_BYTES: '3200',
      CHUNK_INTERVAL_MS: '5',
      LOOP_AUDIO: 'false',
      SEND_START_ACK: 'false',
      HANGUP_AFTER_PLAYBACK: 'true',
      LOG_SIGNALLING: 'true',
      INBOUND_LOG_MODE: 'summary',
      SUMMARY_INTERVAL_PACKETS: '5',
    },
  });
  config.port = 0;

  const receivedInbound = [];
  const server = await startServer({
    config,
    onInboundAudio: (frame) => {
      receivedInbound.push(frame);
    },
  });

  try {
    const rejectedStatus = await expectUpgradeRejected(
      `ws://127.0.0.1:${server.port}/provider-stream/%2B1415/%2B9198/Caller`,
    );
    assert.equal(rejectedStatus, 404);

    const ws = await openWs(`ws://127.0.0.1:${server.port}/provider-stream`);
    const outboundMessages = [];
    ws.on('message', (data) => {
      outboundMessages.push(JSON.parse(data.toString('utf8')));
    });

    const callSid = 'CA1234567890abcdef';
    const accountSid = 'AC1234567890abcdef';
    const streamSid = 'MZ1234567890abcdef';

    ws.send(
      JSON.stringify({
        event: 'connected',
        protocol: 'Call',
        version: '1.0.0',
      }),
    );

    ws.send(
      JSON.stringify({
        event: 'start',
        sequenceNumber: '1',
        streamSid,
        start: {
          streamSid,
          accountSid,
          callSid,
          tracks: ['inbound'],
          mediaFormat: {
            encoding: 'audio/x-mulaw',
            sampleRate: 8000,
            channels: 1,
          },
          customParameters: {
            from: '+918281700001',
            to: '+918031490002',
            callerId: '+918031490002',
            direction: 'outbound-api',
            tag: 'connect_agent',
            lead_name: 'Jhon',
            lead_email: 'johon@example.com',
            lead_source: 'Meta Ads',
            phone_number: '+918281700001',
          },
        },
      }),
    );

    // Stream 10 inbound PCMU frames using Twilio string sequenceNumber/chunk/timestamp
    const silenceB64 = Buffer.alloc(160, 0xff).toString('base64');
    const activeB64 = Buffer.alloc(160, 0x2a).toString('base64');
    for (let i = 0; i < 10; i += 1) {
      ws.send(
        JSON.stringify({
          event: 'media',
          sequenceNumber: String(i + 2),
          streamSid,
          media: {
            track: 'inbound',
            chunk: String(i + 1),
            timestamp: String((i + 1) * 20),
            payload: i < 5 ? silenceB64 : activeB64,
          },
        }),
      );
    }

    // Wait for mark, reply with Twilio-standard mark (NO ack:true), and wait for outbound stop
    await new Promise((resolve, reject) => {
      let repliedMark = false;
      const deadline = Date.now() + 5000;
      const timer = setInterval(() => {
        if (!repliedMark) {
          const markMsg = outboundMessages.find((m) => m.event === 'mark');
          if (markMsg) {
            repliedMark = true;
            ws.send(
              JSON.stringify({
                event: 'mark',
                sequenceNumber: '12',
                streamSid,
                mark: { name: markMsg.mark.name },
              }),
            );
          }
        }
        const stopMsg = outboundMessages.find((m) => m.event === 'stop');
        if (stopMsg) {
          clearInterval(timer);
          resolve();
        } else if (Date.now() > deadline) {
          clearInterval(timer);
          reject(new Error('Timed out waiting for outbound stop in Twilio exact-path test'));
        }
      }, 20);
    });

    await new Promise((resolve) => {
      ws.once('close', resolve);
      ws.close(1000, 'Normal Closure');
    });

    const outboundMedia = outboundMessages.filter((m) => m.event === 'media');
    const totalOutboundBytes = outboundMedia.reduce(
      (sum, m) => sum + Buffer.from(m.media.payload, 'base64').length,
      0,
    );
    assert.equal(totalOutboundBytes, server.audio.pcmuBytes);
    assert.equal(outboundMedia[0].streamSid, streamSid);
    assert.equal(outboundMedia[0].callSid, undefined);
    assert.equal(outboundMedia[0].media.timestamp, undefined);
    assert.equal(outboundMedia[0].media.track, undefined);

    const sentStop = outboundMessages.find((m) => m.event === 'stop');
    assert.deepEqual(sentStop, { event: 'stop', streamSid });

    assert.equal(receivedInbound.length, 10);
    assert.equal(receivedInbound[0].accountSid, accountSid);
    assert.equal(receivedInbound[0].callMetadata.from, '+918281700001');
    assert.equal(receivedInbound[0].callMetadata.to, '+918031490002');
    assert.equal(receivedInbound[0].callMetadata.callerId, '+918031490002');
    assert.equal(receivedInbound[0].callMetadata.direction, 'outbound-api');
    assert.equal(receivedInbound[0].customParameters.lead_name, 'Jhon');
    console.log('[TEST] ws Twilio exact-path mode verified');
  } finally {
    await server.close();
  }
}

async function testWebsocketProxyRootAndLegacyPathMode() {
  const proxyConfig = loadConfig({
    loadEnvFile: false,
    rootDir: ROOT_DIR,
    env: {
      GATEWAY_MODE: 'websocket_proxy',
      HOST: '127.0.0.1',
      PORT: '1',
      WS_PROXY_PATH: '/',
      STATIC_AUDIO_FILE: './sample-audio.wav',
      CHUNK_SIZE_BYTES: '1600',
      CHUNK_INTERVAL_MS: '5',
      LOOP_AUDIO: 'false',
      SEND_START_ACK: 'true',
      HANGUP_AFTER_PLAYBACK: 'false',
      LOG_SIGNALLING: 'true',
      INBOUND_LOG_MODE: 'summary',
      SUMMARY_INTERVAL_PACKETS: '5',
    },
  });
  proxyConfig.port = 0;

  const proxyServer = await startServer({ config: proxyConfig });
  try {
    const ws = await openWs(`ws://127.0.0.1:${proxyServer.port}/`);
    const outboundMessages = [];
    ws.on('message', (data) => {
      outboundMessages.push(JSON.parse(data.toString('utf8')));
    });

    const streamSid = 'MZproxy1';
    ws.send(JSON.stringify({ event: 'connected', protocol: 'Call', version: '1.0.0' }));
    ws.send(
      JSON.stringify({
        event: 'start',
        sequenceNumber: '1',
        streamSid,
        start: {
          streamSid,
          accountSid: 'ACproxy',
          callSid: 'CAproxy',
          tracks: ['inbound'],
          mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 },
          customParameters: { from: '+911111', to: '+912222' },
        },
      }),
    );

    await new Promise((resolve, reject) => {
      const deadline = Date.now() + 5000;
      const timer = setInterval(() => {
        if (outboundMessages.find((m) => m.event === 'mark')) {
          clearInterval(timer);
          resolve();
        } else if (Date.now() > deadline) {
          clearInterval(timer);
          reject(new Error('Timed out waiting for mark in websocket_proxy test'));
        }
      }, 20);
    });

    ws.send(
      JSON.stringify({
        event: 'stop',
        sequenceNumber: '2',
        streamSid,
        stop: { accountSid: 'ACproxy', callSid: 'CAproxy' },
      }),
    );
    await new Promise((resolve) => {
      ws.once('close', resolve);
      ws.close(1000, 'Normal Closure');
    });

    const startAck = outboundMessages.find((m) => m.event === 'start');
    assert.deepEqual(startAck, { event: 'start', streamSid });
    console.log('[TEST] websocket_proxy exact-root mode verified');
  } finally {
    await proxyServer.close();
  }

  // Verify opt-in LEGACY_PATH_PARAMS=true still supports 3 trailing segments when needed
  const legacyConfig = loadConfig({
    loadEnvFile: false,
    rootDir: ROOT_DIR,
    env: {
      GATEWAY_MODE: 'ws',
      HOST: '127.0.0.1',
      PORT: '1',
      LEGACY_PATH_PARAMS: 'true',
      WS_AGENT_BASE_PATH: '/chat/v1/call',
      STATIC_AUDIO_FILE: './sample-audio.wav',
      CHUNK_SIZE_BYTES: '3200',
      CHUNK_INTERVAL_MS: '5',
      HANGUP_AFTER_PLAYBACK: 'true',
    },
  });
  legacyConfig.port = 0;

  let capturedRouteParams = null;
  const legacyServer = await startServer({
    config: legacyConfig,
    onInboundAudio: (frame) => {
      capturedRouteParams = frame.routeParams;
    },
  });

  try {
    const ws = await openWs(
      `ws://127.0.0.1:${legacyServer.port}/chat/v1/call/%2B14155550199/%2B919876543210/Rahul%20Sharma`,
    );
    const outboundMessages = [];
    ws.on('message', (data) => {
      outboundMessages.push(JSON.parse(data.toString('utf8')));
    });

    ws.send(JSON.stringify({ event: 'start', streamSid: 'legacy-s1', callSid: 'legacy-c1' }));
    ws.send(
      JSON.stringify({
        event: 'media',
        media: { payload: Buffer.alloc(160, 0x33).toString('base64'), timestamp: 160, track: 'inbound' },
        callSid: 'legacy-c1',
        streamSid: 'legacy-s1',
      }),
    );

    await new Promise((resolve, reject) => {
      let acked = false;
      const deadline = Date.now() + 5000;
      const timer = setInterval(() => {
        if (!acked) {
          const markMsg = outboundMessages.find((m) => m.event === 'mark');
          if (markMsg) {
            acked = true;
            ws.send(
              JSON.stringify({
                event: 'mark',
                mark: { name: markMsg.mark.name, ack: true },
                callSid: 'legacy-c1',
                streamSid: 'legacy-s1',
              }),
            );
          }
        }
        if (outboundMessages.find((m) => m.event === 'stop')) {
          clearInterval(timer);
          resolve();
        } else if (Date.now() > deadline) {
          clearInterval(timer);
          reject(new Error('Timed out waiting for stop in legacy path test'));
        }
      }, 20);
    });

    await new Promise((resolve) => {
      ws.once('close', resolve);
      ws.close(1000, 'Normal Closure');
    });

    assert.deepEqual(capturedRouteParams, {
      destination: '+14155550199',
      fromNumber: '+919876543210',
      callerID: 'Rahul Sharma',
    });
    console.log('[TEST] opt-in legacy path mode verified');
  } finally {
    await legacyServer.close();
  }
}

await testAudioLoader();
await testTwilioWsExactPathMode();
await testWebsocketProxyRootAndLegacyPathMode();
console.log('[TEST] All mock gateway tests passed.');
