interface EventClient {
  alive:boolean;
  on(name:string,listener:()=>void):void;
  terminate():void;
  close(code:number,reason:string):void;
  send(text:string):void;
}
import wsModule from './websocket.cjs';
const { WebSocketServer } = wsModule;
function liveUpdates(server:import('node:http').Server, address:()=>string, getStatus:()=>object) {
  const hub = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false });
  server.on('upgrade', (request, socket, head) => {
    if (
      request.url !== '/api/events' ||
      request.headers.host !== address() ||
      (request.headers.origin && request.headers.origin !== 'http://' + address()) ||
      hub.clients.size >= 64
    ) {
      socket.destroy();
      return;
    }
    hub.handleUpgrade(request, socket, head, (client:EventClient) => {
      client.on('error', () => client.terminate());
      client.alive = true;
      client.on('pong', () => {
        client.alive = true;
      });
      client.on('message', () => client.close(1008, 'Read-only event stream'));
      client.send(JSON.stringify({ type: 'ready', ...getStatus() }));
    });
  });
  const heartbeat = setInterval(() => {
    for (const client of hub.clients) {
      if (!client.alive || client.bufferedAmount > 262144) client.terminate();
      else {
        client.alive = false;
        client.ping();
      }
    }
  }, 15000).unref();
  return {
    publish(type:string, block?:import("./http.mjs").SlimBlock) {
      if (!hub.clients.size) return;
      const msg = JSON.stringify({
        type,
        ...getStatus(),
        ...(block ? { transactions: block.txs.map((t) => t.id), votes: block.votes } : {}),
      });
      for (const client of hub.clients)
        if (client.readyState === 1) {
          if (client.bufferedAmount > 262144) client.terminate();
          else client.send(msg);
        }
    },
    close() {
      clearInterval(heartbeat);
      for (const client of hub.clients) client.terminate();
      hub.close();
    },
  };
}
export { liveUpdates };
