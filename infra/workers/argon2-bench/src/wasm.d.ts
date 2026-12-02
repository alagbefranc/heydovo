// Wrangler bundles a `.wasm` import as a compiled WebAssembly.Module (no run-time compile, which
// Workers forbid).
declare module "*.wasm" {
  const module: WebAssembly.Module;
  export default module;
}
