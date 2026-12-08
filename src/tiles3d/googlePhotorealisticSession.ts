import { retryTileStatus, TileTransportError } from "../core/tileResponse";
import type { PackedTileset } from "./packedTileset";
import { TilesetRequestError } from "./requestPolicy";

type SessionState = "idle" | "opening" | "ready" | "failed" | "disposed";

export type GooglePhotorealisticSession = {
  stats(): { readonly state: SessionState; readonly rootRequests: number };
  dispose(): void;
};

export type GooglePhotorealisticRootPacket = Omit<PackedTileset, "placed"> & {
  readonly placed?: never;
};

export type GooglePhotorealisticRootLease = {
  readonly generation: number;
  readonly packet: GooglePhotorealisticRootPacket;
  readonly retired: AbortSignal;
};

type LoadRoot = (options: {
  readonly signal: AbortSignal;
  recordDispatch(): void;
}) => Promise<GooglePhotorealisticRootPacket>;

type SessionInternals = {
  open(
    apiKey: string,
    loadRoot: LoadRoot,
    signal?: AbortSignal,
  ): Promise<GooglePhotorealisticRootLease>;
  expire(root: GooglePhotorealisticRootLease): boolean;
};

type SessionErrorKind = "credentials" | "disposed" | "expired";

export class GooglePhotorealisticSessionError extends Error {
  constructor(
    readonly kind: SessionErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "GooglePhotorealisticSessionError";
  }
}

export class GooglePhotorealisticRootError extends Error {
  readonly status?: number;

  constructor(status?: number) {
    const valid =
      typeof status === "number" &&
      Number.isInteger(status) &&
      status >= 400 &&
      status <= 599;
    super(
      valid
        ? "Google Photorealistic 3D Tiles root returned HTTP " + status
        : "Google Photorealistic 3D Tiles root could not be opened",
    );
    this.name = "GooglePhotorealisticRootError";
    if (valid) this.status = status;
  }
}

type RootState =
  | { readonly kind: "idle" }
  | {
      readonly kind: "opening";
      readonly result: Promise<GooglePhotorealisticRootLease>;
    }
  | { readonly kind: "ready"; readonly lease: GooglePhotorealisticRootLease }
  | {
      readonly kind: "failed";
      readonly error: GooglePhotorealisticRootError;
      readonly retryable: boolean;
    };

type Generation = {
  readonly id: number;
  readonly lifetime: AbortController;
  root: RootState;
};

const generation = (id: number): Generation => ({
  id,
  lifetime: new AbortController(),
  root: { kind: "idle" },
});

const stopped = () =>
  new DOMException(
    "Google Photorealistic 3D Tiles wait canceled",
    "AbortError",
  );

const disposed = () =>
  new GooglePhotorealisticSessionError(
    "disposed",
    "Google Photorealistic 3D Tiles session is disposed",
  );

const expired = () =>
  new GooglePhotorealisticSessionError(
    "expired",
    "Google Photorealistic 3D Tiles session expired",
  );

const waitFor = <Value>(
  result: Promise<Value>,
  signal?: AbortSignal,
): Promise<Value> => {
  if (!signal) return result;
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener("abort", abort);
      reject(stopped());
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    void result.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
};

const fingerprint = async (key: string): Promise<string> => {
  const bytes = new TextEncoder().encode(key);
  try {
    const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
  } catch {
    throw new GooglePhotorealisticSessionError(
      "credentials",
      "Google Photorealistic 3D Tiles could not establish the credential scope",
    );
  } finally {
    bytes.fill(0);
  }
};

const internals = new WeakMap<GooglePhotorealisticSession, SessionInternals>();

export const googlePhotorealisticSessionState = (
  session: GooglePhotorealisticSession,
): SessionInternals => {
  const owned = internals.get(session);
  if (!owned)
    throw new TypeError("Expected a Google Photorealistic 3D Tiles session");
  return owned;
};

export const createGooglePhotorealisticSession =
  (): GooglePhotorealisticSession => {
    let current: Generation | undefined = generation(1);
    let credential: Promise<string> | undefined;
    let rootRequests = 0;

    const startRoot = (target: Generation, loadRoot: LoadRoot) => {
      const signal = target.lifetime.signal;
      let dispatched = false;
      const preparation = Promise.resolve().then(() => {
        if (signal.aborted) throw stopped();
        return loadRoot({
          signal,
          recordDispatch() {
            if (signal.aborted) throw stopped();
            if (dispatched) throw new GooglePhotorealisticRootError();
            dispatched = true;
            rootRequests += 1;
          },
        });
      });
      const result = waitFor(preparation, signal)
        .then((packet) => {
          if (current !== target) throw stopped();
          if (!dispatched || packet.placed !== undefined)
            throw new GooglePhotorealisticRootError();
          const lease = Object.freeze({
            generation: target.id,
            packet,
            retired: signal,
          });
          target.root = { kind: "ready", lease };
          return lease;
        })
        .catch((error: unknown) => {
          if (current !== target) throw stopped();
          const failure =
            error instanceof GooglePhotorealisticRootError
              ? new GooglePhotorealisticRootError(error.status)
              : new GooglePhotorealisticRootError();
          const retryable =
            (failure.status !== undefined && retryTileStatus(failure.status)) ||
            error instanceof TileTransportError ||
            (error instanceof TilesetRequestError && error.kind === "network");
          target.root = { kind: "failed", error: failure, retryable };
          throw failure;
        });
      target.root = { kind: "opening", result };
      return result;
    };

    const session = Object.freeze<GooglePhotorealisticSession>({
      stats: () => ({ state: current?.root.kind ?? "disposed", rootRequests }),
      dispose() {
        const closing = current;
        if (!closing) return;
        current = undefined;
        credential = undefined;
        closing.root = { kind: "idle" };
        closing.lifetime.abort(disposed());
      },
    });
    internals.set(session, {
      async open(key, loadRoot, signal) {
        if (!current) throw disposed();
        if (signal?.aborted) throw stopped();
        if (typeof key !== "string" || !key.trim()) {
          throw new GooglePhotorealisticSessionError(
            "credentials",
            "Google Photorealistic 3D Tiles requires an API key",
          );
        }
        const fingerprintForMount = fingerprint(key);
        credential ??= fingerprintForMount;
        const [provided, owned] = await waitFor(
          Promise.all([fingerprintForMount, credential]),
          signal,
        );
        if (!current) throw disposed();
        if (signal?.aborted) throw stopped();
        if (provided !== owned) {
          throw new GooglePhotorealisticSessionError(
            "credentials",
            "Use a separate Google Photorealistic 3D Tiles session for a different API key",
          );
        }
        const root = current.root;
        if (root.kind === "ready") return root.lease;
        if (root.kind === "failed" && !root.retryable) throw root.error;
        return waitFor(
          root.kind === "opening" ? root.result : startRoot(current, loadRoot),
          signal,
        );
      },
      expire(lease) {
        const target = current;
        if (target?.root.kind !== "ready" || target.root.lease !== lease)
          return false;
        current = generation(target.id + 1);
        target.root = { kind: "idle" };
        target.lifetime.abort(expired());
        return true;
      },
    });
    return session;
  };
