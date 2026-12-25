// The maker of the plugin's names: each is `lihui.workbench.<short>`
// (Pi Roam 1.11.0 plugin convention). Its own module, importing nothing
// of the plugin's, so every file declaring a name imports it cycle-free.

/** The plugin's maker: its name, and `id(short)` for every name it declares. */
export const workbenchPlugin = {
  name: "lihui.workbench",
  id: (short: string): string => `lihui.workbench.${short}`,
} as const;
