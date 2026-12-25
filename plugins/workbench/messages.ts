// The texts people read. PR-3 ships only the shell's own strings;
// PR-6 grows this catalog with the workbench UI.

export const messages = {
  en: {
    title: "Workbench",
    workspaces: "Workspaces",
    bots: "Bots",
  },
} as const;

export type MessageKey = keyof (typeof messages)["en"];
