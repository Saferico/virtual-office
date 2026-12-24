// One WebSocket to the office, with reconnect and a small outbound queue so a
// message sent during a blip is not silently dropped.

export function createSocket({ onMessage, onOpen, onClose }) {
  let socket = null;
  let token = null;
  let retry = 0;
  let timer = null;
  let closed = false;
  const queue = [];

  function url() {
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${protocol}//${location.host}/ws?token=${encodeURIComponent(token)}`;
  }

  function open(newToken) {
    if (newToken) token = newToken;
    closed = false;
    if (!token) return;
    socket = new WebSocket(url());

    socket.addEventListener('open', () => {
      retry = 0;
      while (queue.length > 0) socket.send(JSON.stringify(queue.shift()));
      onOpen?.();
    });

    socket.addEventListener('message', (event) => {
      let payload;
      try {
        payload = JSON.parse(event.data);
      } catch {
        return;
      }
      onMessage?.(payload);
    });

    socket.addEventListener('close', (event) => {
      onClose?.(event);
      if (closed) return;
      if (event.code === 4401 || event.code === 4403) {
        // The session is gone (expired, or the owner removed this person);
        // let the app decide what to show.
        closed = true;
        return;
      }
      retry = Math.min(retry + 1, 6);
      timer = setTimeout(() => open(), 400 * retry);
    });
  }

  function send(payload) {
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(payload));
      return true;
    }
    if (queue.length < 40) queue.push(payload);
    return false;
  }

  function close() {
    closed = true;
    clearTimeout(timer);
    socket?.close();
    socket = null;
  }

  return { open, send, close, get connected() { return socket?.readyState === WebSocket.OPEN; } };
}
