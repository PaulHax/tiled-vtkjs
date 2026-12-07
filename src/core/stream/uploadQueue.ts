export type UploadJob = {
  readonly priority: () => number;
  readonly run: () => void;
  readonly onError?: (error: unknown) => void;
};

export const createUploadQueue = (
  invalidate: () => void,
  now: () => number = () => performance.now(),
) => {
  const queued = new Set<UploadJob>();
  return {
    enqueue(job: UploadJob) {
      queued.add(job);
      invalidate();
      return () => queued.delete(job);
    },
    flush(budgetMs: number) {
      const start = now();
      let jobs = 0;
      for (;;) {
        if (now() - start >= budgetMs) break;
        let next: UploadJob | undefined;
        let rank = -1;
        for (const job of queued) {
          const priority = job.priority();
          if (priority < 0) queued.delete(job);
          else if (priority > rank) {
            rank = priority;
            next = job;
          }
        }
        if (!next) break;
        queued.delete(next);
        jobs += 1;
        try {
          next.run();
        } catch (error) {
          if (!next.onError) throw error;
          next.onError(error);
        }
      }
      return { jobs, elapsedMs: now() - start, pending: queued.size };
    },
    get pending() {
      return queued.size;
    },
    clear: () => queued.clear(),
  };
};
