function safeDecodeSegment(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function normalizePathname(rawUrl) {
  const parsed = new URL(rawUrl || '/', 'http://localhost');
  let pathname = parsed.pathname || '/';
  if (pathname.length > 1 && pathname.endsWith('/')) {
    pathname = pathname.slice(0, -1);
  }
  return pathname;
}

/**
 * Resolves an incoming WebSocket HTTP upgrade request against the active GATEWAY_MODE.
 *
 * - websocket_proxy: matches config.wsProxyPath verbatim (no extra path segments).
 * - ws: matches <config.wsAgentBasePath>/:destination/:fromNumber/:callerID.
 */
export function resolveUpgradeRoute(rawUrl, config) {
  const pathname = normalizePathname(rawUrl);

  if (config.mode === 'websocket_proxy') {
    if (pathname !== config.wsProxyPath) {
      return {
        matched: false,
        reason: `Expected proxy path "${config.wsProxyPath}", got "${pathname}"`,
      };
    }

    return {
      matched: true,
      mode: 'websocket_proxy',
      pathname,
      params: null,
    };
  }

  const basePath = config.wsAgentBasePath;
  let remainder = '';

  if (basePath === '/') {
    remainder = pathname.slice(1);
  } else {
    const prefix = `${basePath}/`;
    if (!pathname.startsWith(prefix)) {
      return {
        matched: false,
        reason: `Expected path starting with "${prefix}", got "${pathname}"`,
      };
    }
    remainder = pathname.slice(prefix.length);
  }

  const segments = remainder.split('/').filter((seg) => seg.length > 0);
  if (segments.length !== 3) {
    return {
      matched: false,
      reason: `Expected 3 trailing path segments (:destination/:fromNumber/:callerID) after "${basePath}", got ${segments.length} in "${pathname}"`,
    };
  }

  const [rawDestination, rawFromNumber, rawCallerID] = segments;

  return {
    matched: true,
    mode: 'ws',
    pathname,
    params: {
      destination: safeDecodeSegment(rawDestination),
      fromNumber: safeDecodeSegment(rawFromNumber),
      callerID: safeDecodeSegment(rawCallerID),
    },
  };
}
