import {
  mountTileset,
  type SceneContentContext,
  type TilesetOptions,
} from "./content";
import {
  googlePhotorealisticSessionState,
  GooglePhotorealisticSessionError,
  type GooglePhotorealisticSession,
} from "../tiles3d/googlePhotorealisticSession";
import {
  GOOGLE_TILESET_ROOT,
  GoogleTileSessionExpiredError,
} from "../tiles3d/googleTileTransport";
import {
  googleRequestRules,
  loadGoogleTilesetRoot,
} from "../tiles3d/googleTilesetRoot";

export type GooglePhotorealisticTilesOptions = Omit<
  TilesetOptions,
  | "url"
  | "allowedOrigins"
  | "restrictContentToRoot"
  | "requestRules"
  | "fetchTileset"
  | "fetchContent"
  | "fetchSubtree"
  | "attribution"
> & {
  readonly session: GooglePhotorealisticSession;
  readonly apiKey: string;
};

export const googlePhotorealisticTiles = ({
  apiKey,
  session,
  onError,
  ...options
}: GooglePhotorealisticTilesOptions) => ({
  async mount(context: SceneContentContext) {
    const coordinator = googlePhotorealisticSessionState(session);
    const reportError = onError ?? context.onError;
    const requestRules = googleRequestRules(apiKey);
    let current: ReturnType<typeof mountTileset> | undefined;
    let visible = true;
    let released = false;
    let errorTarget = options.maximumScreenSpaceErrorPx;
    let unsubscribe: (() => void) | undefined;

    const clear = () => {
      unsubscribe?.();
      unsubscribe = undefined;
      current?.release();
      current = undefined;
    };

    const acquire = async (): Promise<void> => {
      const lease = await coordinator.open(
        apiKey,
        ({ signal, recordDispatch }) =>
          loadGoogleTilesetRoot({
            apiKey,
            workerUrl: context.assets.tilesetWorker,
            signal,
            recordDispatch,
          }),
        context.signal,
      );
      context.signal.throwIfAborted();
      if (released) return;
      if (lease.retired.aborted) {
        if (
          lease.retired.reason instanceof GooglePhotorealisticSessionError &&
          lease.retired.reason.kind === "expired"
        )
          return acquire();
        throw lease.retired.reason;
      }
      clear();
      current = mountTileset(
        {
          ...options,
          url: GOOGLE_TILESET_ROOT,
          maximumScreenSpaceErrorPx: errorTarget,
          requestRules,
          restrictContentToRoot: true,
        },
        {
          ...context,
          onError(error) {
            if (error instanceof GoogleTileSessionExpiredError)
              coordinator.expire(lease);
            else reportError?.(error);
          },
        },
        { preparedRoot: lease.packet, requestProvider: "google-maps" },
      );
      current.setActive(visible);
      const retired = () => {
        clear();
        const reason = lease.retired.reason;
        if (
          !released &&
          !context.signal.aborted &&
          reason instanceof GooglePhotorealisticSessionError &&
          reason.kind === "expired"
        )
          void acquire().catch((error: unknown) => {
            if (!context.signal.aborted) reportError?.(error);
          });
      };
      lease.retired.addEventListener("abort", retired, { once: true });
      unsubscribe = () => lease.retired.removeEventListener("abort", retired);
    };

    await acquire();
    const value = {
      stats: () => ({
        ...session.stats(),
        tileset: current?.value.stats(),
      }),
      sceneBounds: () => current?.value.sceneBounds(),
      pick: (
        ...args: Parameters<NonNullable<typeof current>["value"]["pick"]>
      ) => current?.value.pick(...args),
      occlusionDepth: (
        ...args: Parameters<
          NonNullable<typeof current>["value"]["occlusionDepth"]
        >
      ) => current?.value.occlusionDepth(...args),
      setScreenSpaceErrorPx(value: number) {
        if (!Number.isFinite(value) || value <= 0)
          throw new RangeError("Tile screen-space error must be positive");
        errorTarget = value;
        current?.value.setScreenSpaceErrorPx(value);
      },
    };
    return {
      value,
      get engine() {
        return current?.engine;
      },
      setActive(next: boolean) {
        visible = next;
        current?.setActive(next);
      },
      release() {
        released = true;
        clear();
      },
      ignoredExtensions: () => current?.ignoredExtensions() ?? [],
      googleCredits: () => current?.googleCredits(),
    };
  },
});
