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
 * Resolves an incoming WebSocket HTTP upgrade request against the configured path.
 *
 * - Default (both `ws` and `websocket_proxy`): matches exact `config.wsPath` verbatim
 *   (e.g. `/` or `/provider-stream`) with all call metadata delivered in `start.customParameters`.
 * - Opt-in legacy (`config.legacyPathParams === true`): matches `<wsAgentBasePath>/:destination/:fromNumber/:callerID`.
 */
export function resolveUpgradeRoute(rawUrl, config) {
  const pathname = normalizePathname(rawUrl);

  if (!config.legacyPathParams) {
    const expectedPath = config.wsPath || config.wsProxyPath || '/';
    if (pathname !== expectedPath) {
      return {
        matched: false,
        reason: `Expected WebSocket path "${expectedPath}", got "${pathname}"`,
      };
    }

    return {
      matched: true,
      mode: config.mode,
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
