import type { SceneContent } from "tiled-vtkjs/scene";
import type { tileset3d } from "tiled-vtkjs/scene";

export type MemberOf<Content> =
  Content extends SceneContent<infer Value> ? Value : never;

export type TilesetMember = MemberOf<ReturnType<typeof tileset3d>>;
