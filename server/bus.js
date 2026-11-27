// Шина событий реального времени поверх Server-Sent Events.
const clients = new Set();

export function subscribe(req, res, { channel = 'all', attendeeId = null } = {}) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(`retry: 3000\n\n`);
  const client = { res, channel, attendeeId };
  clients.add(client);
  const ping = setInterval(() => res.write(`: ping\n\n`), 25_000);
  req.on('close', () => {
    clearInterval(ping);
    clients.delete(client);
  });
}

/** Разослать событие. to — id участника (личное уведомление) или undefined (всем). */
export function publish(type, data = {}, { to } = {}) {
  const payload = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const c of clients) {
    if (to && c.attendeeId !== to) continue;
    c.res.write(payload);
  }
}

export const onlineCount = () => clients.size;
