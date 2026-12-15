declare module "gltf-validator" {
  type ValidationReport = {
    issues: {
      numErrors: number;
      numWarnings: number;
      numInfos: number;
      numHints: number;
      messages: unknown[];
    };
  };
  type ValidationOptions = { uri?: string; writeTimestamp?: boolean };

  const checkFixture: {
    validateBytes(
      testData: Uint8Array,
      config?: ValidationOptions,
    ): Promise<ValidationReport>;
  };
  export default checkFixture;
}
