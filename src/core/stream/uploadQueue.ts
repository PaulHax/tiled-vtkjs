export type UploadJob = {
  readonly priority: () => number;
  readonly run: () => void;
  readonly onError?: (error: unknown) => void;
};

type Upload = { readonly job: UploadJob; priority: number };

export const createUploadQueue = (
  invalidate: () => void,
  now: () => number = () => performance.now(),
) => {
  const queued = new Map<UploadJob, Upload>();
  let arrivals: Upload[] | undefined;

  return {
    enqueue(job: UploadJob) {
      let upload = queued.get(job);
      if (!upload) {
        upload = { job, priority: 0 };
        queued.set(job, upload);
        arrivals?.push(upload);
      }
      invalidate();
      return () => queued.get(job) === upload && queued.delete(job);
    },
    flush(budgetMs: number) {
      const start = now();
      let jobs = 0;
      let ranked: Upload[] = [];
      let offsetBytes = 0;
      const prior = arrivals;
      arrivals = [...queued.values()];
      try {
        while (now() - start < budgetMs) {
          if (arrivals.length) {
            // Keep ties in arrival order and sample each priority only once.
            if (offsetBytes) ranked = ranked.slice(offsetBytes);
            offsetBytes = 0;
            const batch = arrivals;
            arrivals = [];
            for (const upload of batch) {
              const { job } = upload;
              if (queued.get(job) !== upload) continue;
              upload.priority = job.priority();
              if (upload.priority < 0) queued.delete(job);
              else ranked.push(upload);
            }
            ranked.sort((a, b) => b.priority - a.priority);
          }
          const upload = ranked[offsetBytes++];
          if (!upload) break;
          const { job } = upload;
          if (queued.get(job) !== upload) continue;
          queued.delete(job);
          jobs++;
          try {
            job.run();
          } catch (cause) {
            if (!job.onError) throw cause;
            job.onError(cause);
          }
        }
      } finally {
        arrivals = prior;
      }
      return { jobs, elapsedMs: now() - start, pending: queued.size };
    },
    get pending() {
      return queued.size;
    },
    clear: () => queued.clear(),
  };
};
