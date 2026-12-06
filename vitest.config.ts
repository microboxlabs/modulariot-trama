import { configDefaults, defineConfig, mergeConfig } from "vitest/config";
import vite from "./vite.config.ts";

/** The view kinds' tests hold timing budgets: they run one file at a time once the other tests are done. */
const KINDS = "src/board/kinds/*.test.ts";

export default defineConfig((env) =>
  mergeConfig(vite(env), {
    test: {
      // src/theme.ts reads the shared design tokens as text.
      css: { include: [/tokens\.css/] },
      projects: [
        { extends: true, test: { name: "unit", exclude: [...configDefaults.exclude, KINDS] } },
        { extends: true, test: { name: "kinds", include: [KINDS], fileParallelism: false, sequence: { groupOrder: 1 } } },
      ],
    },
  }),
);
