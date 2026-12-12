/**
 * Minimal assistant event stream for offline tests. Its constructor requires
 * the marker argument, so a forwarder that copies the inner constructor
 * instead of using the injected factory cannot build the outer stream.
 */
import type { AssistantMessage, AssistantMessageEvent, AssistantMessageEventStream } from "@oh-my-pi/pi-ai";

export class TestAssistantStream {
  done = false;
  #queue: AssistantMessageEvent[] = [];
  #waiting: Array<PromiseWithResolvers<IteratorResult<AssistantMessageEvent>>> = [];
  #final = Promise.withResolvers<AssistantMessage>();
  #failure: unknown;
  #failed = false;

  constructor(readonly marker: string) {
    if (!marker) throw new Error("the stream factory must pass its argument");
    this.#final.promise.catch(() => {});
  }

  push(event: AssistantMessageEvent): void {
    if (this.done) return;
    if (event.type === "done" || event.type === "error") {
      this.done = true;
      this.#final.resolve(event.type === "done" ? event.message : event.error);
    }
    const waiter = this.#waiting.shift();
    if (waiter) waiter.resolve({ value: event, done: false });
    else this.#queue.push(event);
  }

  end(result?: AssistantMessage): void {
    this.done = true;
    if (result !== undefined) this.#final.resolve(result);
    for (const waiter of this.#waiting.splice(0)) waiter.resolve({ value: undefined, done: true });
  }

  fail(error: unknown): void {
    if (this.done) return;
    this.done = true;
    this.#failed = true;
    this.#failure = error;
    this.#final.reject(error);
    for (const waiter of this.#waiting.splice(0)) waiter.reject(error);
  }

  result(): Promise<AssistantMessage> {
    return this.#final.promise;
  }

  async *[Symbol.asyncIterator](): AsyncIterator<AssistantMessageEvent> {
    while (true) {
      const event = this.#queue.shift();
      if (event) {
        yield event;
      } else if (this.#failed) {
        throw this.#failure;
      } else if (this.done) {
        return;
      } else {
        const pending = Promise.withResolvers<IteratorResult<AssistantMessageEvent>>();
        this.#waiting.push(pending);
        const result = await pending.promise;
        if (result.done) return;
        yield result.value;
      }
    }
  }
}

export function testStream(): AssistantMessageEventStream {
  return new TestAssistantStream("assistant") as unknown as AssistantMessageEventStream;
}
