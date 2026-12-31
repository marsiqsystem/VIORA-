import { defineConfig } from "vitest/config";
import tsconfigPaths from "vite-tsconfig-paths";

// Tests run in Node (these are pure business-logic / money-flow checks — no DOM).
// tsconfigPaths makes the "@/..." alias resolve the same way Next does.
export default defineConfig({
  plugins: [tsconfigPaths()],
  test: {
    environment: "node",
    include: ["src/**/*.{test,spec}.{ts,tsx,js}"],
  },
});
