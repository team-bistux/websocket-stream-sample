import { WebSocket } from 'ws';

/**
 * Manages one bidirectional sip-media-go call WebSocket session.
 * Logs every inbound and outbound signalling payload in full to console,
 * streams preloaded static PCMU audio outbound, and logs inbound audio stream.
 */
export class CallSession {
  constructor({ ws, route, config, audio, logger, onInboundAudio }) {
    this.ws = ws;
    this.route = route;
    this.config = config;
    this.audio = audio;
    this.logger = logger;
    this.onInboundAudio = onInboundAudio;

    this.callSid = null;
    this.streamSid = null;
    this.accountSid = null;
    this.protocol = null;
    this.protocolVersion = null;
    this.mediaFormat = null;
    this.tracks = null;
    this.customParameters = null;
    this.callMetadata = null;

    this.closed = false;
    this.streamingTimer = null;
    this.frameIndex = 0;
    this.utteranceIndex = 0;
    this.lastSentMarkName = null;

    this.stats = {
      callSid: null,
      streamSid: null,
      inboundPackets: 0,
      inboundBytes: 0,
      inboundSilencePackets: 0,
      inboundActivePackets: 0,
      outboundPackets: 0,
      outboundBytes: 0,
      startedAt: new Date().toISOString(),
    };

    this.bindSocketEvents();
  }

  bindSocketEvents() {
    this.ws.on('message', (rawData) => {
      this.handleRawMessage(rawData);
    });

    this.ws.on('close', (code, reasonBuffer) => {
      this.stopStreaming();
      this.closed = true;
      this.logger.connectionClose({
        callSid: this.callSid,
        streamSid: this.streamSid,
        code,
        reason: reasonBuffer?.toString('utf8') || '',
        stats: {
          ...this.stats,
          endedAt: new Date().toISOString(),
        },
      });
    });

    this.ws.on('error', (err) => {
      this.logger.error(
        `WebSocket error on callSid=${this.callSid || 'n/a'} streamSid=${this.streamSid || 'n/a'}`,
        err,
      );
    });
  }

  handleRawMessage(rawData) {
    const rawText = Buffer.isBuffer(rawData) ? rawData.toString('utf8') : String(rawData);

    let msg;
    try {
      msg = JSON.parse(rawText);
    } catch (err) {
      this.logger.warn('Received non-JSON WebSocket payload', { rawText, error: err.message });
      return;
    }

    const eventName = msg?.event;
    switch (eventName) {
      case 'connected':
        this.handleConnected(msg);
        break;
      case 'start':
        this.handleStart(msg);
        break;
      case 'media':
        this.handleInboundMedia(msg);
        break;
      case 'mark':
        this.handleMark(msg);
        break;
      case 'stop':
        this.handleStop(msg);
        break;
      default:
        this.logger.signalling('in', eventName || 'unknown', msg);
        break;
    }
  }

  handleConnected(msg) {
    this.logger.signalling('in', 'connected', msg);
    this.protocol = msg.protocol || null;
    this.protocolVersion = msg.version || null;
  }

  handleStart(msg) {
    this.logger.signalling('in', 'start', msg);

    this.callSid = msg.start?.callSid || msg.callSid || null;
    this.streamSid = msg.streamSid || msg.start?.streamSid || null;
    this.accountSid = msg.start?.accountSid || null;
    this.tracks = msg.start?.tracks || null;
    this.mediaFormat = msg.start?.mediaFormat || null;
    this.customParameters = msg.start?.customParameters || {};

    this.callMetadata = {
      from:
        this.customParameters.from ||
        this.customParameters.phone_number ||
        msg.start?.fromNumber ||
        this.route.params?.fromNumber ||
        null,
      to:
        this.customParameters.to ||
        msg.start?.destination ||
        this.route.params?.destination ||
        null,
      callerId:
        this.customParameters.callerId ||
        msg.start?.callerID ||
        this.route.params?.callerID ||
        null,
      direction: this.customParameters.direction || null,
      tag: this.customParameters.tag || null,
      accountSid: this.accountSid,
      customParameters: this.customParameters,
    };

    this.stats.callSid = this.callSid;
    this.stats.streamSid = this.streamSid;
    this.stats.accountSid = this.accountSid;

    if (this.config.sendStartAck) {
      this.sendSignalling('start', {
        event: 'start',
        streamSid: this.streamSid,
      });
    }

    this.startStreaming();
  }

  handleInboundMedia(msg) {
    const payloadB64 = msg.media?.payload || '';
    const timestamp = msg.media?.timestamp ?? 0;
    const track = msg.media?.track || 'inbound';

    const pcmuBuffer = Buffer.from(payloadB64, 'base64');
    const isSilence = pcmuBuffer.length > 0 && pcmuBuffer.every((byte) => byte === 0xff);

    this.stats.inboundPackets += 1;
    this.stats.inboundBytes += pcmuBuffer.length;
    if (isSilence) {
      this.stats.inboundSilencePackets += 1;
    } else {
      this.stats.inboundActivePackets += 1;
    }

    this.logger.inboundMedia(
      msg,
      {
        track,
        timestamp,
        byteLength: pcmuBuffer.length,
        isSilence,
        payloadPreview: payloadB64.slice(0, 24),
      },
      this.stats,
    );

    if (this.onInboundAudio) {
      this.onInboundAudio({
        buffer: pcmuBuffer,
        timestamp,
        track,
        isSilence,
        callSid: this.callSid,
        streamSid: this.streamSid,
        accountSid: this.accountSid,
        callMetadata: this.callMetadata,
        customParameters: this.customParameters,
        routeParams: this.route.params,
      });
    }
  }

  handleMark(msg) {
    this.logger.signalling('in', 'mark', msg);

    // Twilio Media Streams signals completion by returning mark with matching name (without ack:true).
    // Also tolerate legacy gateways that send ack:true, while ignoring explicit ack:false.
    if (
      this.config.hangupAfterPlayback &&
      msg.mark?.ack !== false &&
      msg.mark?.name &&
      msg.mark.name === this.lastSentMarkName
    ) {
      this.sendStop();
    }
  }

  handleStop(msg) {
    this.logger.signalling('in', 'stop', msg);
    this.stopStreaming();
  }

  startStreaming() {
    if (this.streamingTimer || this.closed || !this.audio.frames.length) {
      return;
    }

    this.frameIndex = 0;
    let nextSendAt = performance.now();

    const tick = () => {
      if (this.closed || this.ws.readyState !== WebSocket.OPEN) {
        this.stopStreaming();
        return;
      }

      // Skip sending if socket buffer is backed up; retry on next interval
      if (this.ws.bufferedAmount < 65536) {
        const frame = this.audio.frames[this.frameIndex];
        const outboundMsg = {
          event: 'media',
          streamSid: this.streamSid,
          media: {
            payload: frame.base64,
          },
        };

        this.ws.send(JSON.stringify(outboundMsg));
        this.stats.outboundPackets += 1;
        this.stats.outboundBytes += frame.byteLength;
        this.logger.outboundMedia(outboundMsg, frame.byteLength, this.stats);

        this.frameIndex += 1;

        if (this.frameIndex >= this.audio.frames.length) {
          this.utteranceIndex += 1;
          this.sendMark(`static-audio-${this.utteranceIndex}`);

          if (this.config.loopAudio) {
            this.frameIndex = 0;
          } else {
            this.streamingTimer = null;
            return;
          }
        }
      }

      nextSendAt += this.config.chunkIntervalMs;
      const now = performance.now();
      if (now - nextSendAt > this.config.chunkIntervalMs * 2) {
        // Prevent burst catch-up after event loop stalls
        nextSendAt = now + this.config.chunkIntervalMs;
      }

      const delay = Math.max(0, nextSendAt - now);
      this.streamingTimer = setTimeout(tick, delay);
    };

    this.streamingTimer = setTimeout(tick, 0);
  }

  stopStreaming() {
    if (this.streamingTimer) {
      clearTimeout(this.streamingTimer);
      this.streamingTimer = null;
    }
  }

  sendSignalling(eventName, payload) {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    this.logger.signalling('out', eventName, payload);
    this.ws.send(JSON.stringify(payload));
    return true;
  }

  /**
   * Sends a Twilio-compatible mark checkpoint; sip-media-go emits a matching mark event
   * once all preceding outbound audio finishes playing.
   */
  sendMark(name) {
    this.lastSentMarkName = name;
    return this.sendSignalling('mark', {
      event: 'mark',
      streamSid: this.streamSid,
      mark: { name },
    });
  }

  /**
   * Sends a clear event for immediate barge-in buffer interruption.
   */
  sendClear() {
    return this.sendSignalling('clear', {
      event: 'clear',
      streamSid: this.streamSid,
    });
  }

  /**
   * Initiates agent-side hangup; sip-media-go drains buffered audio (up to 500 ms) then sends SIP BYE.
   */
  sendStop() {
    this.stopStreaming();
    return this.sendSignalling('stop', {
      event: 'stop',
      streamSid: this.streamSid,
    });
  }
}
