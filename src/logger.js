function ts() {
  return new Date().toISOString();
}

function formatJson(payload) {
  return JSON.stringify(payload, null, 2);
}

/**
 * Creates a logger that writes all signalling JSON payloads to console
 * and formats inbound/outbound media stream diagnostics per config.
 */
export function createLogger(config) {
  return {
    info(message, extra) {
      if (extra !== undefined) {
        console.log(`[${ts()}] [INFO] ${message}\n${formatJson(extra)}`);
      } else {
        console.log(`[${ts()}] [INFO] ${message}`);
      }
    },

    warn(message, extra) {
      if (extra !== undefined) {
        console.warn(`[${ts()}] [WARN] ${message}\n${formatJson(extra)}`);
      } else {
        console.warn(`[${ts()}] [WARN] ${message}`);
      }
    },

    error(message, err) {
      const detail = err instanceof Error ? err.stack || err.message : err;
      console.error(`[${ts()}] [ERROR] ${message}`, detail ?? '');
    },

    connectionOpen({ mode, rawUrl, remoteAddress, params }) {
      console.log(
        `[${ts()}] [WS-CONNECT] Accepted connection\n${formatJson({
          mode,
          url: rawUrl,
          remoteAddress,
          ...(params ? { routeParams: params } : {}),
        })}`,
      );
    },

    connectionRejected({ mode, rawUrl, remoteAddress, reason }) {
      console.warn(
        `[${ts()}] [WS-REJECT] 404 Not Found\n${formatJson({
          mode,
          url: rawUrl,
          remoteAddress,
          reason,
        })}`,
      );
    },

    connectionClose({ callSid, streamSid, code, reason, stats }) {
      console.log(
        `[${ts()}] [WS-CLOSE] Connection closed\n${formatJson({
          callSid: callSid || null,
          streamSid: streamSid || null,
          code,
          reason: reason || '',
          stats,
        })}`,
      );
    },

    /**
     * Always writes full signalling JSON payloads to the console (unless LOG_SIGNALLING=false).
     */
    signalling(direction, eventName, payload) {
      if (!config.logSignalling) return;
      const arrow = direction === 'in' ? '<- GW' : '-> GW';
      console.log(
        `[${ts()}] [SIGNAL ${arrow}] event="${eventName}"\n${formatJson(payload)}`,
      );
    },

    inboundMedia(message, info, stats) {
      if (config.inboundLogMode === 'raw') {
        console.log(`[${ts()}] [MEDIA <- GW] raw\n${formatJson(message)}`);
        return;
      }

      if (config.inboundLogMode === 'metadata') {
        console.log(
          `[${ts()}] [MEDIA <- GW] #${stats.inboundPackets} track=${info.track} bytes=${info.byteLength} rtpTs=${info.timestamp} silence=${info.isSilence} payloadPreview="${info.payloadPreview}"`,
        );
        return;
      }

      // summary mode: periodic snapshot so 50 Hz audio does not obscure signalling payloads
      if (stats.inboundPackets % config.summaryIntervalPackets === 0) {
        console.log(
          `[${ts()}] [MEDIA <- GW SUMMARY] callSid=${stats.callSid || 'n/a'} streamSid=${stats.streamSid || 'n/a'} packets=${stats.inboundPackets} bytes=${stats.inboundBytes} activePackets=${stats.inboundActivePackets} silencePackets=${stats.inboundSilencePackets} lastRtpTs=${info.timestamp}`,
        );
      }
    },

    outboundMedia(message, chunkBytes, stats) {
      if (config.inboundLogMode === 'raw') {
        console.log(`[${ts()}] [MEDIA -> GW] raw\n${formatJson(message)}`);
        return;
      }

      if (config.inboundLogMode === 'metadata') {
        console.log(
          `[${ts()}] [MEDIA -> GW] #${stats.outboundPackets} bytes=${chunkBytes} streamSid=${stats.streamSid}`,
        );
        return;
      }

      if (stats.outboundPackets % config.summaryIntervalPackets === 0) {
        console.log(
          `[${ts()}] [MEDIA -> GW SUMMARY] callSid=${stats.callSid || 'n/a'} streamSid=${stats.streamSid || 'n/a'} packets=${stats.outboundPackets} bytes=${stats.outboundBytes}`,
        );
      }
    },
  };
}
