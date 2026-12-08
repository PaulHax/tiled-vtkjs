export type Attribution = {
  readonly text: string;
  readonly url?: string;
  readonly provider?: "google-maps";
  readonly sources?: readonly string[];
};
