import { DurableObject } from "cloudflare:workers";

export class ProductAvailability extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS unavailable (id TEXT PRIMARY KEY)");
  }

  unavailable() {
    return this.sql.exec("SELECT id FROM unavailable ORDER BY id").toArray().map(row => row.id);
  }

  setAvailable(id, available) {
    this.setAvailability([{ id, available }]);
  }

  setAvailability(changes) {
    this.ctx.storage.transactionSync(() => {
      for (const { id, available } of changes) {
        if (available) this.sql.exec("DELETE FROM unavailable WHERE id = ?", id);
        else this.sql.exec("INSERT OR IGNORE INTO unavailable (id) VALUES (?)", id);
      }
    });
    const update = JSON.stringify(this.unavailable());
    for (const socket of this.ctx.getWebSockets()) {
      try { socket.send(update); } catch { /* The client reconnects with a fresh snapshot. */ }
    }
  }

  fetch() {
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.send(JSON.stringify(this.unavailable()));
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(socket) {
    socket.close(1008, "Somente leitura.");
  }

  webSocketClose(socket) {
    socket.close();
  }
}
