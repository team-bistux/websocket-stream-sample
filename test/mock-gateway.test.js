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

async function testWebsocketProxyMode() {
  const config = loadConfig({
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
  config.port = 0;

  const receivedInbound = [];
  const server = await startServer({
    config,
    onInboundAudio: (frame) => receivedInbound.push(frame),
  });

  try {
    const rejectedStatus = await expectUpgradeRejected(
      `ws://127.0.0.1:${server.port}/unexpected/path`,
    );
    assert.equal(rejectedStatus, 404);

    const ws = await openWs(`ws://127.0.0.1:${server.port}/`);
    const outboundMessages = [];
    ws.on('message', (data) => {
      outboundMessages.push(JSON.parse(data.toString('utf8')));
    });

    const callSid = 'proxy-call-1';
    const streamSid = `${callSid}_1765797932`;

    ws.send(
      JSON.stringify({
        event: 'start',
        streamSid,
        callSid,
        start: {
          callSid,
          streamSid,
          customParameters: {
            session: {
              agentId: '781efc4d-6745-4eaf-9b78-fc99b1ca7100',
              lead_name: 'Rahul Sharma',
            },
          },
        },
      }),
    );

    // Stream 10 inbound PCMU frames (5 silence, 5 active)
    const silenceB64 = Buffer.alloc(160, 0xff).toString('base64');
    const activeB64 = Buffer.alloc(160, 0x2a).toString('base64');
    for (let i = 0; i < 10; i += 1) {
      ws.send(
        JSON.stringify({
          event: 'media',
          media: {
            payload: i < 5 ? silenceB64 : activeB64,
            timestamp: (i + 1) * 160,
            track: 'inbound',
          },
          callSid,
          streamSid,
        }),
      );
    }

    // Wait for entire sample-audio.wav to finish streaming + mark to be sent
    await new Promise((resolve, reject) => {
      const deadline = Date.now() + 5000;
      const timer = setInterval(() => {
        const markMsg = outboundMessages.find((m) => m.event === 'mark');
        if (markMsg) {
          clearInterval(timer);
          resolve();
        } else if (Date.now() > deadline) {
          clearInterval(timer);
          reject(new Error('Timed out waiting for outbound mark in websocket_proxy test'));
        }
      }, 20);
    });

    // Acknowledge the mark back from mock gateway
    const sentMark = outboundMessages.find((m) => m.event === 'mark');
    ws.send(
      JSON.stringify({
        event: 'mark',
        mark: { name: sentMark.mark.name, ack: true },
        callSid,
        streamSid,
      }),
    );

    // Send gateway stop and close
    ws.send(JSON.stringify({ event: 'stop', callSid, streamSid }));
    await new Promise((resolve) => {
      ws.once('close', resolve);
      ws.close(1000, 'Normal Closure');
    });

    const startAck = outboundMessages.find((m) => m.event === 'start');
    const outboundMedia = outboundMessages.filter((m) => m.event === 'media');
    const totalOutboundBytes = outboundMedia.reduce(
      (sum, m) => sum + Buffer.from(m.media.payload, 'base64').length,
      0,
    );

    assert.ok(startAck, 'Expected start ack when SEND_START_ACK=true');
    assert.equal(totalOutboundBytes, server.audio.pcmuBytes);
    assert.equal(receivedInbound.length, 10);
    console.log('[TEST] websocket_proxy mode verified');
  } finally {
    await server.close();
  }
}

async function testWsDialPlanMode() {
  const config = loadConfig({
    loadEnvFile: false,
    rootDir: ROOT_DIR,
    env: {
      GATEWAY_MODE: 'ws',
      HOST: '127.0.0.1',
      PORT: '1',
      WS_AGENT_BASE_PATH: '/chat/v1/call',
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

  let capturedRouteParams = null;
  const server = await startServer({
    config,
    onInboundAudio: (frame) => {
      capturedRouteParams = frame.routeParams;
    },
  });

  try {
    const rejectedMissingSegments = await expectUpgradeRejected(
      `ws://127.0.0.1:${server.port}/chat/v1/call/42`,
    );
    assert.equal(rejectedMissingSegments, 404);

    const ws = await openWs(
      `ws://127.0.0.1:${server.port}/chat/v1/call/%2B14155550199/%2B919876543210/Rahul%20Sharma`,
    );

    const outboundMessages = [];
    ws.on('message', (data) => {
      outboundMessages.push(JSON.parse(data.toString('utf8')));
    });

    const callSid = 'ws-call-1';
    const streamSid = `${callSid}_1765797933`;

    ws.send(JSON.stringify({ event: 'start', streamSid, callSid }));
    ws.send(
      JSON.stringify({
        event: 'media',
        media: {
          payload: Buffer.alloc(160, 0x33).toString('base64'),
          timestamp: 160,
          track: 'inbound',
        },
        callSid,
        streamSid,
      }),
    );

    // Wait for mark, send ack:true, and wait for agent-initiated stop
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
                callSid,
                streamSid,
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
          reject(new Error('Timed out waiting for outbound stop in ws dial-plan test'));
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
    console.log('[TEST] ws dial-plan mode verified');
  } finally {
    await server.close();
  }
}

await testAudioLoader();
await testWebsocketProxyMode();
await testWsDialPlanMode();
console.log('[TEST] All mock gateway tests passed.');
