import {
  createSelectionEngine,
  type ContentState,
  type StreamTree,
} from "../../core/stream/selectionEngine";

type Source = {
  readonly state: (key: string) => ContentState;
  tree?: StreamTree;
};

export const createTilesetSelection = () => {
  const sources = new Map<string, Source>();
  let next = 0;
  const engine = createSelectionEngine({
    trees: [],
    errorTargetPx: 16,
    progressive: true,
    contentState({ key }) {
      return (
        sources.get(key.slice(0, key.indexOf("\x00")))?.state(key) ?? "unloaded"
      );
    },
  });
  const rebuild = () =>
    engine.setTrees(
      [...sources.values()].flatMap(({ tree }) => (tree ? [tree] : [])),
    );
  return {
    engine,
    register(state: Source["state"]) {
      const id = String(next++);
      const source: Source = { state };
      sources.set(id, source);
      return {
        prefix: id + "\x00",
        setTree(tree: StreamTree | undefined) {
          source.tree = tree;
          rebuild();
        },
        release() {
          sources.delete(id);
          rebuild();
        },
      };
    },
  };
};

export type TilesetSelection = ReturnType<typeof createTilesetSelection>;
