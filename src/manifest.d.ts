// Preparation writes this module before Wrangler bundles the Worker.
declare module "*/.generated/manifest.mjs" {
  const manifest: import("./worker.ts").WorkerManifest;
  export default manifest;
}
