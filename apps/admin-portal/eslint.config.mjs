import config from "@heydovo/config/eslint";

/** The repo config, plus the build output this app writes (Next.js and OpenNext). */
export default [
  {
    ignores: [
      ".next/**",
      ".open-next/**",
      "next-env.d.ts",
      "playwright-report/**",
      "test-results/**",
    ],
  },
  ...config,
];
