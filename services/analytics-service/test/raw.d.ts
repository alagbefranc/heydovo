// Vite's `?raw` import: a file's text, used to check this Worker against files outside it.
declare module "*?raw" {
  const content: string;
  export default content;
}
