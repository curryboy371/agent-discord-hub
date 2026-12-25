// backends/codex/rpc.ts
// Line-delimited JSON-RPC over two byte streams (the app-server's stdout and stdin). One JSON object
// per line. Codex 0.180.0 sends no "jsonrpc" member and accepts messages without one, so none is sent.

export type RequestId = string | number;

/** An error reply from the other side. */
export class RpcError extends Error {
  override name = "RpcError";
  constructor(readonly code: number, message: string) {
    super(message);
  }
}

/** The connection ended before the reply came. */
export class RpcClosedError extends Error {
  override name = "RpcClosedError";
}

export interface RpcHandlers {
  onNotification(method: string, params: unknown): void;
  /** A request from the server. The resolved value is the result; a throw becomes an error reply. */
  onRequest(method: string, params: unknown, id: RequestId): Promise<unknown>;
  /** A line that is not a JSON-RPC message. It is skipped either way. */
  onInvalidLine?(line: string): void;
  /**
   * A notification or invalid-line handler threw. The message is skipped and the connection goes on.
   * Defaults to console.error.
   */
  onHandlerError?(err: unknown, handler: "onNotification" | "onInvalidLine"): void;
}

interface Pending {
  resolve(value: unknown): void;
  reject(err: Error): void;
}

/** JSON-RPC error code for an internal error, used when a request handler throws a plain Error. */
const INTERNAL_ERROR = -32603;

/** Resolves when `promise` settles or after `ms`, whichever comes first. Never rejects. */
export async function within(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    promise.catch(() => {}),
    new Promise<void>((resolve) => (timer = setTimeout(resolve, ms))),
  ]);
  clearTimeout(timer);
}

export class RpcConnection {
  private nextId = 1;
  private readonly pending = new Map<RequestId, Pending>();
  private readonly writer: WritableStreamDefaultWriter<Uint8Array>;
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly encoder = new TextEncoder();
  private writeChain: Promise<void> = Promise.resolve();
  private outputClosed = false;
  private inputEnded = false;
  /** Resolves once the server's output has ended. Pending requests are rejected by then. */
  readonly closed: Promise<void>;

  constructor(
    input: ReadableStream<Uint8Array>,
    output: WritableStream<Uint8Array>,
    private readonly handlers: RpcHandlers,
  ) {
    this.writer = output.getWriter();
    this.reader = input.getReader();
    this.closed = this.readLoop();
  }

  request<T = unknown>(method: string, params?: unknown): Promise<T> {
    if (this.inputEnded) return Promise.reject(new RpcClosedError(`connection closed before ${method}`));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      this.send(params === undefined ? { id, method } : { id, method, params }).catch((err) => {
        this.pending.delete(id);
        reject(err instanceof RpcClosedError ? err : new RpcClosedError(`could not send ${method}: ${String(err)}`));
      });
    });
  }

  notify(method: string, params?: unknown): Promise<void> {
    return this.send(params === undefined ? { method } : { method, params });
  }

  /** Closes the output stream (the app-server's stdin). Safe to call more than once. */
  async close(): Promise<void> {
    if (this.outputClosed) return;
    this.outputClosed = true;
    await this.writeChain;
    try {
      await this.writer.close();
    } catch {
      // the other side is already gone
    }
  }

  /**
   * Stops reading the server's output although it has not ended (e.g. a grandchild of the exited
   * app-server still holds the pipe): the read loop ends, pending requests are rejected and `closed`
   * resolves. Safe to call more than once.
   */
  abortInput(): void {
    if (this.inputEnded) return;
    this.reader.cancel().catch(() => {});
  }

  private send(message: Record<string, unknown>): Promise<void> {
    if (this.outputClosed) return Promise.reject(new RpcClosedError("connection is closed"));
    const bytes = this.encoder.encode(`${JSON.stringify(message)}\n`);
    const next = this.writeChain.then(() => this.writer.write(bytes));
    this.writeChain = next.catch(() => {});
    return next;
  }

  private async readLoop(): Promise<void> {
    const reader = this.reader;
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newline: number;
        while ((newline = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (line) this.dispatch(line);
        }
      }
      const rest = (buffer + decoder.decode()).trim();
      if (rest) this.dispatch(rest);
    } catch {
      // a stream error ends the connection like a close
    } finally {
      reader.releaseLock();
      this.inputEnded = true;
      const err = new RpcClosedError("app-server closed the connection");
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
    }
  }

  /** Runs a handler so that its throw is reported instead of ending the read loop. */
  private guarded(handler: "onNotification" | "onInvalidLine", call: () => void): void {
    try {
      call();
    } catch (err) {
      try {
        if (this.handlers.onHandlerError) this.handlers.onHandlerError(err, handler);
        else console.error(`[codex] the JSON-RPC ${handler} handler threw:`, err);
      } catch {
        // the reporter itself failed; the connection still goes on
      }
    }
  }

  private invalidLine(line: string): void {
    this.guarded("onInvalidLine", () => this.handlers.onInvalidLine?.(line));
  }

  private dispatch(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      this.invalidLine(line);
      return;
    }
    if (typeof message !== "object" || message === null || Array.isArray(message)) {
      this.invalidLine(line);
      return;
    }
    const m = message as { id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: unknown };
    const id = typeof m.id === "string" || typeof m.id === "number" ? m.id : undefined;
    if (typeof m.method === "string") {
      if (id === undefined) {
        const method = m.method;
        this.guarded("onNotification", () => this.handlers.onNotification(method, m.params));
      } else this.answer(id, m.method, m.params);
      return;
    }
    if (id === undefined) {
      this.invalidLine(line);
      return;
    }
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    if (m.error !== undefined && m.error !== null) {
      const e = m.error as { code?: unknown; message?: unknown };
      pending.reject(new RpcError(typeof e.code === "number" ? e.code : INTERNAL_ERROR, String(e.message ?? "unknown error")));
    } else {
      pending.resolve(m.result);
    }
  }

  private answer(id: RequestId, method: string, params: unknown): void {
    let result: Promise<unknown>;
    try {
      result = this.handlers.onRequest(method, params, id);
    } catch (err) {
      result = Promise.reject(err);
    }
    result
      .then(
        (value) => this.send({ id, result: value ?? {} }),
        (err) =>
          this.send({
            id,
            error: {
              code: err instanceof RpcError ? err.code : INTERNAL_ERROR,
              message: err instanceof Error ? err.message : String(err),
            },
          }),
      )
      .catch(() => {
        // the connection closed before the answer could be sent
      });
  }
}
