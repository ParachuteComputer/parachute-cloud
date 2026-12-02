// A .woff2 file imported by the worker is a binary Data module (wrangler.toml [[rules]]): its bytes.
declare module "*.woff2" {
  const bytes: ArrayBuffer;
  export default bytes;
}
