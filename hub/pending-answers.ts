// hub/pending-answers.ts
// Lets a waiting AskUserQuestion receive its answer from a plain @mention message.

export class PendingAnswers {
  private readonly waiters = new Map<string, (text: string) => void>();

  wait(channelId: string): { promise: Promise<string>; cancel: () => void } {
    let resolveFn!: (text: string) => void;
    const promise = new Promise<string>((resolve) => {
      resolveFn = resolve;
    });
    this.waiters.set(channelId, resolveFn);
    const cancel = () => {
      if (this.waiters.get(channelId) === resolveFn) this.waiters.delete(channelId);
    };
    return { promise, cancel };
  }

  offer(channelId: string, text: string): boolean {
    const resolve = this.waiters.get(channelId);
    if (!resolve) return false;
    this.waiters.delete(channelId);
    resolve(text);
    return true;
  }

  /** Drop the channel's waiter (its job ended); the waiting side must stop on its own signal. */
  clear(channelId: string): void {
    this.waiters.delete(channelId);
  }

  has(channelId: string): boolean {
    return this.waiters.has(channelId);
  }
}
