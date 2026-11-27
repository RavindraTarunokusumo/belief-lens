// Server-sent events helpers (downstream to the extension).

export function sseHeaders(extra = {}) {
  return {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    ...extra,
  };
}

/** Writes one event. Returns false if the connection is already gone. */
export function writeEvent(res, name, data) {
  if (res.writableEnded || res.destroyed) return false;
  if (name === 'done' || name === 'error') {
    if (res.terminalSent) return false; // exactly one terminal event per stream
    res.terminalSent = true;
  }
  res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
  return true;
}
