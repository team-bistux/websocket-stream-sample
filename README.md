# Node.js WebSocket Agent Boilerplate for Ainvox Connect

Starter WebSocket server for AI voice agent developers integrating with Ainvox Connect. It accepts bidirectional media streams, streams a static audio file from the root directory (`sample-audio.wav`), logs inbound caller audio, and prints **all bidirectional signalling JSON payloads** (`start`, `mark`, `clear`, `stop`) to the console.

## Features

- **Env-switchable gateway modes** via `GATEWAY_MODE` in `.env`:
  - `ws` **(Recommended)** — Ainvox Connect WebSocket mode (`<WS_AGENT_BASE_PATH>/:destination/:fromNumber/:callerID`). Use this mode for integrations.
  - `websocket_proxy` **(Beta)** — Proxy mode (currently in beta; exact path, metadata via `start`).
- **Automatic static audio conversion**: Reads `.wav` (PCM or μ-law, any sample rate/channel count) or raw `.ulaw`/`.pcmu` from the root directory, resamples/encodes to **8 kHz mono G.711 μ-law (PCMU)**, and pads to 160-byte frames with `0xFF` silence.
- **Full signalling visibility**: Logs every inbound (`<- GW`) and outbound (`-> GW`) signalling JSON payload in full, plus configurable inbound audio stream logging (`summary`, `metadata`, or `raw`).

## Setup & Usage

1. Install dependencies:
   ```bash
   npm install
   ```

2. Configure `.env` (already created from `.env.example`):
   - **Use `ws` mode (Recommended):** Set `GATEWAY_MODE=ws` and `WS_AGENT_BASE_PATH=/chat/v1/call` (e.g., `ws://localhost:8090/chat/v1/call/1/`).
   - **Proxy mode (Beta):** `GATEWAY_MODE=websocket_proxy` is currently in **beta** (e.g., `ws://localhost:8090`).

3. Run the server:
   ```bash
   npm start
   ```

4. Run the mock Ainvox Connect verification test (tests both modes + `sample-audio.wav`):
   ```bash
   npm run test:mock
   ```

## Signalling & Media Protocol (`ws` Mode)

### WebSocket Connection URL

In `ws` mode, Ainvox Connect opens a WebSocket connection to:

```text
<WS_AGENT_BASE_PATH>/:destination/:fromNumber/:callerID
```

- Default `WS_AGENT_BASE_PATH` is `/chat/v1/call`.
- The 3 URL-encoded trailing path segments are decoded into `route.params` (`destination`, `fromNumber`, `callerID`). Requests missing these 3 segments are rejected with `404`.

### Signalling Events (JSON)

All signalling and media messages are JSON text frames.

1. **`start`** (`Ainvox Connect -> Agent`): Sent once the WebSocket connects to initialize the call session and trigger outbound streaming.
   ```json
   {
     "event": "start",
     "streamSid": "ws-call-1_1765797933",
     "callSid": "ws-call-1"
   }
   ```
   *(If `SEND_START_ACK=true`, the server replies with a matching `start` payload containing `streamSid` and `callSid`.)*

2. **`mark`** (Bidirectional playback checkpoint):
   - **Agent -> Ainvox Connect**: Sent after queuing audio (e.g., end of an utterance):
     ```json
     {
       "event": "mark",
       "mark": { "name": "static-audio-1" },
       "callSid": "ws-call-1",
       "streamSid": "ws-call-1_1765797933"
     }
     ```
   - **Ainvox Connect -> Agent**: Gateway replies once preceding audio has played out:
     ```json
     {
       "event": "mark",
       "mark": { "name": "static-audio-1", "ack": true },
       "callSid": "ws-call-1",
       "streamSid": "ws-call-1_1765797933"
     }
     ```
     *(If `HANGUP_AFTER_PLAYBACK=true`, receiving the matching `ack: true` triggers `sendStop()`.)*

3. **`clear`** (`Agent -> Ainvox Connect`): Clears queued outbound audio for barge-in interruption.
   ```json
   {
     "event": "clear",
     "streamSid": "ws-call-1_1765797933"
   }
   ```
   *(Note: the gateway skips `clear` if fewer than 3 packets are queued or within 500 ms of a prior `clear`.)*

4. **`stop`** (Bidirectional call end):
   - **Ainvox Connect -> Agent**: Notifies the agent that the stream has stopped (`{ "event": "stop", "callSid": "...", "streamSid": "..." }`).
   - **Agent -> Ainvox Connect**: Initiates agent-side hangup; the gateway drains buffered audio (up to 500 ms) before hanging up.

### Media Streaming (`media`)

- **Codec & Framing**: Base64-encoded **8 kHz mono G.711 μ-law (PCMU)**, sent in **160-byte chunks every 20 ms** (`CHUNK_SIZE_BYTES=160`, `CHUNK_INTERVAL_MS=20`). `0xFF` bytes represent silence.
- **Inbound (`Ainvox Connect -> Agent`)**:
  ```json
  {
    "event": "media",
    "media": {
      "payload": "<base64-pcmu-160-bytes>",
      "timestamp": 160,
      "track": "inbound"
    },
    "callSid": "ws-call-1",
    "streamSid": "ws-call-1_1765797933"
  }
  ```
- **Outbound (`Agent -> Ainvox Connect`)**:
  ```json
  {
    "event": "media",
    "media": {
      "payload": "<base64-pcmu-160-bytes>",
      "timestamp": 0,
      "track": "outbound"
    },
    "callSid": "ws-call-1",
    "streamSid": "ws-call-1_1765797933"
  }
  ```

## Integrating Your AI Agent

Pass an `onInboundAudio` callback to `startServer({ onInboundAudio })` in `src/index.js` (or extend `CallSession` in `src/session.js`) to forward incoming 8 kHz mono PCMU buffers to your STT/LLM pipeline, and call `session.sendClear()` for barge-in or `session.sendStop()` to end the call.

## Testing Calls with Ainvox Connect API

### 1. Create a Call (`POST /api/calls`)

```bash
curl --location 'https://app.ainvox.com/api/calls' \
--header 'Content-Type: application/json' \
--header 'Authorization: Basic Wkxxxxx.....' \
--data '{
    "phoneNumber": "+9182817xxxxx",
    "callerId": "+91803149xxxx",
    "flowUrl": "https://samaple.com/flow.json",
    "callStatusUrl": "https://example.com/call-events"
}'
```

### 2. Expected `flowUrl` Response (`POST`)

Sample content expected from your `flowUrl` (`POST`) endpoint:

```json
{
  "tag": "connect_agent",
  "url": "wss://example.com/provider-stream",
  "type": "ws",
  "action": "Connect",
  "flowUrl": "https://example.com/next-step/hangup",
  "sessionData": {
    "lead_name": "Jhon",
    "lead_email": "johon@example.com",
    "lead_source": "Meta Ads",
    "phone_number": "+9182817xxxxx"
  }
}
```
