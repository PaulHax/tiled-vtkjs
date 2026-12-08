export type FeatureProperty =
  | null
  | boolean
  | number
  | string
  | readonly FeatureProperty[]
  | { readonly [key: string]: FeatureProperty };

export type PickedFeature = {
  readonly id: number;
  readonly properties: Readonly<Record<string, FeatureProperty>>;
};
