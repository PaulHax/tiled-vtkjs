export const harnessRequested = (): boolean => {
  const query = new URLSearchParams(window.location.search);
  const asked = (name: string): boolean => {
    const value = query.get(name);
    return value !== null && value !== "0" && value !== "false";
  };
  return asked("record") || asked("telemetry") || asked("harness");
};
