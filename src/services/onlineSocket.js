// Native WebSocket transport for the Cloudflare online-server.
// Same event names/shapes as socket.io; used only when VITE_ONLINE_WS_URL
// is set. Unset = original socket.io + Render path (rollback switch).
export function createOnlineSocket(wsUrl) {
  const handlers = {};
  let ws = null;
  let closed = false;
  let reconnectTimer = null;

  const socket = {
    connected: false,
    on(event, fn) { handlers[event] = fn; },
    emit(event, data) {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ event, data }));
      }
    },
    disconnect() {
      closed = true;
      clearTimeout(reconnectTimer);
      if (ws) ws.close();
    },
  };

  const connect = () => {
    ws = new WebSocket(wsUrl);
    ws.onopen = () => {
      socket.connected = true;
      handlers.connect?.();
    };
    ws.onmessage = (e) => {
      try {
        const { event, data } = JSON.parse(e.data);
        handlers[event]?.(data);
      } catch {}
    };
    ws.onclose = () => {
      socket.connected = false;
      handlers.disconnect?.();
      if (!closed) reconnectTimer = setTimeout(connect, 2000);
    };
    ws.onerror = () => { try { ws.close(); } catch {} };
  };
  connect();
  return socket;
}
