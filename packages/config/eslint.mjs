import js from "@eslint/js";
import prettier from "eslint-config-prettier";
import globals from "globals";
import tseslint from "typescript-eslint";

/**
 * Shared ESLint config (flat config) for the whole repo.
 * Changing a rule here affects every app and service: run the full CI locally first.
 */
export default tseslint.config(
  {
    ignores: [
      "**/node_modules/**",
      "**/dist/**",
      "**/coverage/**",
      "**/.turbo/**",
      "**/.wrangler/**",
      "**/worker-configuration.d.ts",
    ],
  },
  js.configs.recommended,
  {
    files: ["**/*.ts", "**/*.tsx"],
    extends: [...tseslint.configs.strictTypeChecked, ...tseslint.configs.stylisticTypeChecked],
    languageOptions: {
      parserOptions: {
        projectService: true,
      },
    },
    rules: {
      // Logs go through the structured logger so they carry a correlationId and are redacted.
      "no-console": "error",
      eqeqeq: ["error", "always"],
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/restrict-template-expressions": ["error", { allowNumber: true }],
    },
  },
  {
    // Fakes and fixtures are for tests only and must never reach a deployed Worker (packages/sdk
    // CLAUDE.md; D-048). Test files and the sdk's own testing module are the only places they go.
    files: ["**/*.ts", "**/*.tsx"],
    ignores: [
      "**/test/**",
      "**/tests/**",
      "**/e2e/**",
      "**/*.test.ts",
      "**/*.test.tsx",
      "**/*.spec.ts",
      "**/vitest.config.ts",
      "packages/sdk/src/testing/**",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "@heydovo/sdk/testing",
              message: "Fakes are for tests only; deployed code uses the real clients.",
            },
            {
              name: "@heydovo/contracts/fixtures",
              message: "Contract fixtures are test data; deployed code never imports them.",
            },
          ],
          patterns: [
            {
              group: ["**/testing", "**/testing/**", "**/test/fixtures", "**/test/fixtures/**"],
              message: "Test helpers and fixtures never reach deployed code.",
            },
          ],
        },
      ],
      "no-restricted-syntax": [
        "error",
        {
          // `import("../testing/fake")`, `import("@heydovo/sdk/testing")`: \x2F is "/" (esquery
          // regexes cannot contain a slash).
          selector:
            "ImportExpression[source.value=/(^|\\x2F)testing(\\x2F|$)|\\x2Ftest\\x2Ffixtures/]",
          message:
            "Test helpers and fakes are for tests only; deployed code uses the real clients.",
        },
        {
          selector: "ImportExpression[source.value='@heydovo/contracts/fixtures']",
          message: "Contract fixtures are test data; deployed code never imports them.",
        },
      ],
    },
  },
  {
    files: ["**/*.mjs", "**/*.js"],
    languageOptions: {
      globals: globals.node,
    },
  },
  prettier,
);
