import path from 'node:path';
import dotenv from 'dotenv';

const VALID_MODES = new Set(['websocket_proxy', 'ws']);
const VALID_LOG_MODES = new Set(['summary', 'metadata', 'raw']);

function parseBoolean(value, fallback) {
  if (value === undefined || value === '') return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  throw new Error(`Invalid boolean value: "${value}"`);
}

function parsePositiveInt(value, fallback, name) {
  if (value === undefined || value === '') return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer, got "${value}"`);
  }
  return parsed;
}

function normalizePath(rawPath, fallback) {
  const value = (rawPath || fallback).trim();
  const withLeadingSlash = value.startsWith('/') ? value : `/${value}`;
  if (withLeadingSlash.length > 1 && withLeadingSlash.endsWith('/')) {
    return withLeadingSlash.slice(0, -1);
  }
  return withLeadingSlash;
}

/**
 * Loads and validates server configuration from environment variables (.env).
 */
export function loadConfig({ env = process.env, rootDir = process.cwd(), loadEnvFile = true } = {}) {
  if (loadEnvFile) {
    dotenv.config({ path: path.resolve(rootDir, '.env') });
  }

  const mode = (env.GATEWAY_MODE || 'ws').trim();
  if (!VALID_MODES.has(mode)) {
    throw new Error(
      `Invalid GATEWAY_MODE "${mode}". Expected one of: ${Array.from(VALID_MODES).join(', ')}`,
    );
  }

  const inboundLogMode = (env.INBOUND_LOG_MODE || 'summary').trim().toLowerCase();
  if (!VALID_LOG_MODES.has(inboundLogMode)) {
    throw new Error(
      `Invalid INBOUND_LOG_MODE "${inboundLogMode}". Expected one of: ${Array.from(VALID_LOG_MODES).join(', ')}`,
    );
  }

  const audioFileRaw = (env.STATIC_AUDIO_FILE || './sample-audio.wav').trim();
  const staticAudioFile = path.isAbsolute(audioFileRaw)
    ? audioFileRaw
    : path.resolve(rootDir, audioFileRaw);

  const wsPath = normalizePath(env.WS_PATH || env.WS_PROXY_PATH, '/');

  return {
    mode,
    host: (env.HOST || '0.0.0.0').trim(),
    port: parsePositiveInt(env.PORT, 8090, 'PORT'),
    wsPath,
    wsProxyPath: normalizePath(env.WS_PROXY_PATH, wsPath),
    wsAgentBasePath: normalizePath(env.WS_AGENT_BASE_PATH, '/chat/v1/call'),
    legacyPathParams: parseBoolean(env.LEGACY_PATH_PARAMS, false),
    staticAudioFile,
    chunkSizeBytes: parsePositiveInt(env.CHUNK_SIZE_BYTES, 160, 'CHUNK_SIZE_BYTES'),
    chunkIntervalMs: parsePositiveInt(env.CHUNK_INTERVAL_MS, 20, 'CHUNK_INTERVAL_MS'),
    loopAudio: parseBoolean(env.LOOP_AUDIO, false),
    sendStartAck: parseBoolean(env.SEND_START_ACK, false),
    hangupAfterPlayback: parseBoolean(env.HANGUP_AFTER_PLAYBACK, false),
    logSignalling: parseBoolean(env.LOG_SIGNALLING, true),
    inboundLogMode,
    summaryIntervalPackets: parsePositiveInt(
      env.SUMMARY_INTERVAL_PACKETS,
      50,
      'SUMMARY_INTERVAL_PACKETS',
    ),
  };
}
