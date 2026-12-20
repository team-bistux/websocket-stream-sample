# Node.js WebSocket Agent Boilerplate for Ainvox Connect

Starter WebSocket server for AI voice agent developers integrating with Ainvox Connect. It uses the **Ainvox Connect bidirectional media streaming** JSON protocol, accepts exact-path WebSocket connections, streams a static audio file from the root directory (`sample-audio.wav`), logs inbound caller audio, and prints **all bidirectional signalling JSON payloads** (`connected`, `start`, `mark`, `clear`, `stop`) to the console.

## Features

- **Exact-path WebSocket routing (`WS_PATH`)**: Connects to your configured URL verbatim (e.g., `ws://localhost:8090/` or `wss://example.com/provider-stream`). Both `GATEWAY_MODE=ws` and `GATEWAY_MODE=websocket_proxy` use this exact-path bidirectional streaming protocol (`LEGACY_PATH_PARAMS=true` is available as an opt-in fallback).
- **Structured call metadata extraction**: Reads `from`, `to`, `callerId`, `direction`, `tag`, and `sessionData` fields directly from `start.customParameters` (and `accountSid` / `callSid` / `streamSid` from `start`).
- **Automatic static audio conversion**: Reads `.wav` (PCM or μ-law, any sample rate/channel count) or raw `.ulaw`/`.pcmu` from the root directory, resamples/encodes to **8 kHz mono G.711 μ-law (PCMU)**, and pads to 160-byte frames with `0xFF` silence.
- **Full signalling visibility**: Logs every inbound (`<- GW`) and outbound (`-> GW`) signalling JSON payload in full, plus configurable inbound audio stream logging (`summary`, `metadata`, or `raw`).

## Setup & Usage

1. Install dependencies:
   ```bash
   npm install
   ```

2. Configure `.env` (already created from `.env.example`):
   - Set `GATEWAY_MODE=ws` (recommended; `websocket_proxy` is also supported as an alias) and `WS_PATH=/` (or e.g. `WS_PATH=/provider-stream` to match your `url` / `x-wsurl` verbatim).
   - Keep `LEGACY_PATH_PARAMS=false` (default). Only set `LEGACY_PATH_PARAMS=true` if you need the legacy `<WS_AGENT_BASE_PATH>/:destination/:fromNumber/:callerID` path routing.

3. Run the server:
   ```bash
   npm start
   ```

4. Run the mock Ainvox Connect verification test:
   ```bash
   npm run test:mock
   ```

## Signalling & Media Protocol

### WebSocket Connection URL

Ainvox Connect connects to the exact `url` / `x-wsurl` configured (preserving path and query parameters verbatim):

```text
WS_PATH=/                -> ws://localhost:8090/
WS_PATH=/provider-stream -> wss://example.com/provider-stream
```

### Signalling Events (JSON)

All signalling and media messages are JSON text frames.

1. **`connected`** (`Ainvox Connect -> Agent`): Sent immediately after the WebSocket handshake succeeds:
   ```json
   {
     "event": "connected",
     "protocol": "Call",
     "version": "1.0.0"
   }
   ```

2. **`start`** (`Ainvox Connect -> Agent`): Sent immediately after `connected` with call routing and `sessionData` metadata in `start.customParameters`:
   ```json
   {
     "event": "start",
     "sequenceNumber": "1",
     "streamSid": "MZxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
     "start": {
       "streamSid": "MZxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
       "accountSid": "ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
       "callSid": "CAxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
       "tracks": ["inbound"],
       "mediaFormat": {
         "encoding": "audio/x-mulaw",
         "sampleRate": 8000,
         "channels": 1
       },
       "customParameters": {
         "from": "+9182817xxxxx",
         "to": "+91803149xxxx",
         "callerId": "+91803149xxxx",
         "direction": "outbound-api",
         "tag": "connect_agent",
         "lead_name": "Jhon",
         "lead_email": "johon@example.com",
         "lead_source": "Meta Ads",
         "phone_number": "+9182817xxxxx"
       }
     }
   }
   ```
   *(If `SEND_START_ACK=true`, the server replies with `{ "event": "start", "streamSid": "..." }`.)*

3. **`mark`** (Bidirectional playback checkpoint):
   - **Agent -> Ainvox Connect**: Sent after queuing audio (e.g., end of an utterance):
     ```json
     {
       "event": "mark",
       "streamSid": "MZxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
       "mark": { "name": "static-audio-1" }
     }
     ```
   - **Ainvox Connect -> Agent**: Gateway emits a matching `mark` once all preceding audio has played out:
     ```json
     {
       "event": "mark",
       "sequenceNumber": "142",
       "streamSid": "MZxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
       "mark": { "name": "static-audio-1" }
     }
     ```
     *(If `HANGUP_AFTER_PLAYBACK=true`, receiving the matching `mark.name` triggers `sendStop()`.)*

4. **`clear`** (`Agent -> Ainvox Connect`): Clears queued outbound audio immediately for barge-in interruption:
   ```json
   {
     "event": "clear",
     "streamSid": "MZxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
   }
   ```

5. **`stop`** (Bidirectional call end):
   - **Ainvox Connect -> Agent**: Notifies the agent that the stream has stopped:
     ```json
     {
       "event": "stop",
       "sequenceNumber": "500",
       "streamSid": "MZxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
       "stop": {
         "accountSid": "ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
         "callSid": "CAxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
       }
     }
     ```
   - **Agent -> Ainvox Connect**: `{ "event": "stop", "streamSid": "..." }` initiates agent-side hangup; the gateway drains buffered audio (up to 500 ms) before hanging up.

### Media Streaming (`media`)

- **Codec & Framing**: Base64-encoded **8 kHz mono G.711 μ-law (PCMU)**. This boilerplate streams **160-byte chunks every 20 ms** (`CHUNK_SIZE_BYTES=160`, `CHUNK_INTERVAL_MS=20`), with `0xFF` bytes representing silence. Ainvox Connect also accepts arbitrary outbound TTS chunk sizes and frames them into 160-byte / 20 ms RTP packets.
- **Inbound (`Ainvox Connect -> Agent`)**:
  ```json
  {
    "event": "media",
    "sequenceNumber": "2",
    "streamSid": "MZxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
    "media": {
      "track": "inbound",
      "chunk": "1",
      "timestamp": "20",
      "payload": "<base64-pcmu-160-bytes>"
    }
  }
  ```
- **Outbound (`Agent -> Ainvox Connect`)**:
  ```json
  {
    "event": "media",
    "streamSid": "MZxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
    "media": {
      "payload": "<base64-pcmu-160-bytes>"
    }
  }
  ```

## Integrating Your AI Agent

Pass an `onInboundAudio` callback to `startServer({ onInboundAudio })` in `src/index.js` (or extend `CallSession` in `src/session.js`) to forward incoming 8 kHz mono PCMU buffers (along with `callMetadata` and `customParameters`) to your STT/LLM pipeline, and call `session.sendClear()` for barge-in or `session.sendStop()` to end the call.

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
