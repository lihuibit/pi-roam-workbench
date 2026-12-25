// Registers the peer-stub resolution hooks (see hooks.mjs). Loaded by the
// root `test` script via `--import`; a no-op pass-through when the real
// `@earendil-works/pi-roam` peer (and react) are installed.
import { register } from "node:module";

register("./hooks.mjs", import.meta.url);
