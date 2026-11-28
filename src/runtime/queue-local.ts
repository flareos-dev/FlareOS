import type { DeployQueueMessage, QueueLike } from '../worker/types';

export type QueueConsumerFn = (messages: DeployQueueMessage[]) => Promise<void>;

export class LocalQueue implements QueueLike<DeployQueueMessage> {
  private consumer: QueueConsumerFn | null = null;
  private readonly pendingTimers = new Set<NodeJS.Timeout>();
  public readonly deadLetterMessages: DeployQueueMessage[] = [];

  setConsumer(fn: QueueConsumerFn): void {
    this.consumer = fn;
  }

  async send(message: DeployQueueMessage, options?: { delaySeconds?: number }): Promise<void> {
    const delayMs = Math.max(0, (options?.delaySeconds ?? 0) * 1000);
    const timer = setTimeout(async () => {
      this.pendingTimers.delete(timer);
      if (!this.consumer) return;
      try {
        await this.consumer([message]);
      } catch {
        this.deadLetterMessages.push(message);
      }
    }, delayMs);
    this.pendingTimers.add(timer);
  }

  async sendBatch(messages: Array<{ body: DeployQueueMessage; delaySeconds?: number }>): Promise<void> {
    for (const item of messages) {
      await this.send(item.body, { delaySeconds: item.delaySeconds });
    }
  }

  shutdown(): void {
    for (const t of this.pendingTimers) {
      clearTimeout(t);
    }
    this.pendingTimers.clear();
  }
}
