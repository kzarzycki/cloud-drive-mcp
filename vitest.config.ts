import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // apm_modules/ is the engineering pack's install cache (gitignored): its own tests are not this project's
    exclude: [...configDefaults.exclude, "apm_modules/**"],
    coverage: {
      provider: "v8",
      reporter: ["text", "json"],
      include: ["src/**"],
    },
  },
});
