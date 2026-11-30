import eslint from "@eslint/js";
import tseslint from "typescript-eslint";

/**
 * Configures linting for TypeScript sources.
 *
 * Empty `catch` blocks are allowed because cleanup code ignores its own failures on purpose, so that a failing
 * cleanup never replaces the primary result. The reason is documented in the JSDoc of each function that does it.
 */
export default tseslint.config(
  {
    ignores: ["dist/**", "node_modules/**"],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.ts"],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "no-empty": ["error", { allowEmptyCatch: true }],
      "@typescript-eslint/consistent-type-imports": ["error", { prefer: "type-imports" }],
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" }],
    },
  },
);
