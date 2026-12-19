import {
  type RequestLane,
  type RequestTicket,
  type createRequestQueue,
} from "./requestQueue";

export type LoadStage<T> = {
  readonly lane: RequestLane;
  readonly cancelWhenUnused?: boolean;
  readonly canStart?: () => boolean;
  /** Use this origin for concurrency limits. */
  readonly url?: string;
  /** Report the actual request URL if resource timing uses a different key. */
  readonly run: (
    abortSignal: AbortSignal,
    reportUrl: (url: string) => void,
  ) => LoadResult<T> | Promise<LoadResult<T>>;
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
    const url = stage.url
      ? new URL(stage.url, globalThis.location?.href)
      : undefined;
    const origin = url?.origin;
    ticket = queue.enqueue(
      {
        lane: stage.lane,
        canStart: stage.canStart,
        cancelWhenUnused: stage.cancelWhenUnused,
        origin,
        priority,
        run: async (signal) => {
          let timingUrl = url?.href;
          const result = await stage.run(signal, (requestUrl) => {
            timingUrl = requestUrl;
          });
          if (origin && timingUrl) queue.noteProtocol(origin, timingUrl);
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
