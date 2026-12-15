const TRANSITION_MS = 120;

/** Reveal new detail quickly, then taper to full opacity. */
export const cutFadeProgress = (startedAt: number, timestamp: number) => {
  const fraction = Math.min(
    1,
    Math.max(0, (timestamp - startedAt) / TRANSITION_MS),
  );
  return 1 - (1 - fraction) ** 2;
};
