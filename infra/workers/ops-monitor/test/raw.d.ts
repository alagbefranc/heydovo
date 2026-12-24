// Vite's `?raw` import: a file's text, used to check this Worker against files outside it.
declare module "*?raw" {
  const content: string;
  export default content;
}

// Vite's `import.meta.glob`: which files exist, by path (used for that alone, never to load them).
interface ImportMeta {
  glob(pattern: string): Record<string, unknown>;
}
