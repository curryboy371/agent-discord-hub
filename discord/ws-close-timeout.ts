// discord/ws-close-timeout.ts
// Bounds how long a WebSocket close can take. Import this before discord.js: @discordjs/ws reads
// globalThis.WebSocket once, when it loads.
//
// After a network change the gateway connection can stay "established" while nothing arrives.
// @discordjs/ws notices the missing heartbeat ack and closes the socket, then waits for its "close"
// event before it reconnects. On a dead connection Deno never fires that event (the closing
// handshake gets no answer), so the wait never ends and the bot stays offline. Here a "close"
// event is fired after CLOSE_TIMEOUT_MS when the real one has not come.
const CLOSE_TIMEOUT_MS = 5000;

const NativeWebSocket = globalThis.WebSocket;

class BoundedCloseWebSocket extends NativeWebSocket {
  override close(code?: number, reason?: string): void {
    super.close(code, reason);
    if (this.readyState === NativeWebSocket.CLOSED) return;
    const timer = setTimeout(() => {
      // 1006: closed without a closing handshake
      this.dispatchEvent(new CloseEvent("close", { code: 1006, reason: "close timed out" }));
    }, CLOSE_TIMEOUT_MS);
    this.addEventListener("close", () => clearTimeout(timer), { once: true });
  }
}

globalThis.WebSocket = BoundedCloseWebSocket;
