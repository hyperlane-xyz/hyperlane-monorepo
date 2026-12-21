import type { WebSocket } from 'ws';
import { assert } from '@hyperlane-xyz/utils/validation';

type Client = { messages: Buffer[]; bytes: number; sending: boolean };

/** Independent bounded send queues. A subscriber never holds up publication. */
export class BroadcastQueue {
  private readonly clients = new Map<WebSocket, Client>();
  private bytes = 0;
  // Count shared buffers once globally, but every copy toward socket limits.
  private readonly refs = new Map<Buffer, number>();

  constructor(
    private readonly io: {
      send: (socket: WebSocket, message: Buffer) => Promise<boolean>;
      fail: (socket: WebSocket) => void;
    },
    private readonly limits: {
      messages: number;
      bytes: number;
      totalBytes: number;
    },
  ) {}

  metrics() {
    const clients = [...this.clients.values()];
    return {
      bytes: this.bytes,
      messages: clients.reduce(
        (total, client) => total + client.messages.length,
        0,
      ),
      maxBytes: Math.max(0, ...clients.map((client) => client.bytes)),
      maxMessages: Math.max(
        0,
        ...clients.map((client) => client.messages.length),
      ),
    };
  }

  busy(socket: WebSocket) {
    return this.clients.get(socket)?.sending ?? false;
  }

  enqueue(socket: WebSocket, messages: Buffer[]): boolean {
    let client = this.clients.get(socket);
    if (!client) {
      client = { messages: [], bytes: 0, sending: false };
      this.clients.set(socket, client);
    }
    const bytes = messages.reduce(
      (total, message) => total + message.length,
      0,
    );
    if (
      client.messages.length + messages.length > this.limits.messages ||
      client.bytes + bytes > this.limits.bytes
    ) {
      this.fail(socket);
      return false;
    }
    // The per-socket charge is an upper bound. Only check for sharing
    // under pressure, and recheck refs after each eviction.
    let incoming: Set<Buffer> | undefined;
    while (this.bytes + bytes > this.limits.totalBytes) {
      incoming ??= new Set(messages);
      let added = 0;
      for (const message of incoming)
        if (!this.refs.has(message)) added += message.length;
      if (this.bytes + added <= this.limits.totalBytes) break;

      let victim = socket;
      let largest = this.exclusiveBytes(client) + added;
      let largestBacklog = client.bytes + bytes;
      let backlogPeer = socket;
      for (const [peer, queued] of this.clients) {
        if (peer === socket) continue;
        const held = this.exclusiveBytes(queued);
        if (held > largest) {
          victim = peer;
          largest = held;
        }
        if (queued.bytes > largestBacklog) {
          backlogPeer = peer;
          largestBacklog = queued.bytes;
        }
      }
      // A deeper backlog can be held jointly even if no peer has enough
      // exclusive bytes to win. Its frames are reclaimed on the last release.
      if (victim === socket) victim = backlogPeer;
      this.fail(victim);
      if (victim === socket) return false;
    }
    // In-flight sends have a separate budget. Only retain waiting frames.
    const first = client.sending ? undefined : messages[0];
    for (let i = first ? 1 : 0; i < messages.length; i++) {
      const message = messages[i];
      const refs = this.refs.get(message) ?? 0;
      if (!refs) this.bytes += message.length;
      this.refs.set(message, refs + 1);
      client.messages.push(message);
      client.bytes += message.length;
    }
    if (first) void this.drain(socket, client, first);
    return true;
  }

  remove(socket: WebSocket) {
    const client = this.clients.get(socket);
    if (!client) return;
    for (const message of client.messages) this.release(message);
    client.bytes = 0;
    client.messages.length = 0;
    this.clients.delete(socket);
  }

  private fail(socket: WebSocket) {
    this.remove(socket);
    this.io.fail(socket);
  }

  private exclusiveBytes(client: Client): number {
    const copies = new Map<Buffer, number>();
    for (const message of client.messages)
      copies.set(message, (copies.get(message) ?? 0) + 1);
    let bytes = 0;
    for (const [message, count] of copies)
      if (this.refs.get(message) === count) bytes += message.length;
    return bytes;
  }

  private release(message: Buffer): void {
    const refs = this.refs.get(message) ?? 0;
    assert(refs > 0, 'Released a frame that was not queued');
    if (refs > 1) this.refs.set(message, refs - 1);
    else {
      this.refs.delete(message);
      this.bytes -= message.length;
    }
  }

  private async drain(socket: WebSocket, client: Client, message: Buffer) {
    client.sending = true;
    try {
      while (await this.io.send(socket, message)) {
        if (this.clients.get(socket) !== client) return;
        const next = client.messages.shift();
        if (!next) return;
        this.release(next);
        client.bytes -= next.length;
        message = next;
      }
      this.remove(socket);
    } finally {
      client.sending = false;
    }
  }
}

export function serialize(message: Record<string, unknown>): Buffer {
  // Explorer broadcasts share this payload; encode UTF-8 once for every recipient.
  return Buffer.from(JSON.stringify(message));
}

/**
 * Encodes each frame once. With `keepFrames`, a queued or in-flight encoding
 * also keeps its frame, and so the cached row the frame was built from,
 * reachable for the next publication to share. Only message upserts are
 * reused across publications; other frames are rebuilt every time.
 */
export function sharedEncoder(keepFrames = false) {
  const encoded = new WeakMap<object, Buffer>();
  const frames = new WeakMap<Buffer, object>();
  return (frame: Record<string, unknown>) => {
    let message = encoded.get(frame);
    if (!message) {
      message = serialize(frame);
      encoded.set(frame, message);
      if (keepFrames) frames.set(message, frame);
    }
    return message;
  };
}
