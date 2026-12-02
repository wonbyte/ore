// Two stream shapes the proxy needs when it rewrites the head of a push
// body and forwards the rest untouched.

// Drops the first `count` bytes of a stream and passes the rest through,
// chunk boundaries preserved after the cut.
export function skipBytes(
  count: number,
): TransformStream<Uint8Array, Uint8Array> {
  let remaining = count;
  return new TransformStream({
    transform(chunk, controller) {
      if (remaining === 0) {
        controller.enqueue(chunk);
      } else if (chunk.byteLength <= remaining) {
        remaining -= chunk.byteLength;
      } else {
        controller.enqueue(chunk.subarray(remaining));
        remaining = 0;
      }
    },
  });
}

// A stream that yields `head` first, then everything from `rest`, pulling
// from `rest` only as the consumer reads (so the tail keeps backpressure).
export function prepend(
  head: Uint8Array,
  rest: ReadableStream<Uint8Array>,
): ReadableStream<Uint8Array> {
  const reader = rest.getReader();
  let sentHead = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!sentHead) {
        sentHead = true;
        controller.enqueue(head);
        return;
      }
      const { value, done } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    async cancel(reason) {
      await reader.cancel(reason);
    },
  });
}
