import {
  type RequestLane,
  type RequestTicket,
  type createRequestQueue,
} from "./requestQueue";

export type LoadStage<T> = {
  readonly lane: RequestLane;
  readonly canStart?: () => boolean;
  readonly url?: string;
  readonly run: (signal: AbortSignal) => LoadResult<T> | Promise<LoadResult<T>>;
};

type LoadResult<T> = { readonly value: T } | { readonly next: LoadStage<T> };

export const loadStages = <T>(
  queue: ReturnType<typeof createRequestQueue>,
  first: LoadStage<T>,
  priority: () => number,
): RequestTicket<T> => {
  let ticket: ReturnType<typeof queue.enqueue<LoadResult<T>>> | undefined;
  let canceled = false;
  const run = async (stage: LoadStage<T>): Promise<T> => {
    if (canceled)
      throw new DOMException("Streaming request canceled", "AbortError");
    const lane = stage.lane;
    const url = stage.url
      ? new URL(stage.url, globalThis.location?.href)
      : undefined;
    const origin = url?.origin;
    ticket = queue.enqueue(
      {
        lane,
        canStart: stage.canStart,
        origin,
        priority,
        run: async (signal) => {
          const result = await stage.run(signal);
          if (url) queue.noteProtocol(url.href);
          return result;
        },
      },
      ticket,
    );
    const result = await ticket.result;
    return "value" in result ? result.value : run(result.next);
  };
  return {
    result: run(first),
    cancel() {
      canceled = true;
      ticket?.cancel();
    },
  };
};
