# Impossible / recurring failures

Issues that already broke CI and should not be rediscovered.

## Inlined `Function.prototype.toString()` breaks in the browser: `__name is not defined`

- **Symptom:** Browser smoke CI (`npm run e2e`) fails on `/add` with status text `__name is not defined`; typecheck and unit tests still pass.
- **Cause:** Wrangler bundles the Worker with esbuild `keepNames`. esbuild rewrites named and assigned functions to `__name(fn, "name")`. When a page inlines a bundled function via `${fn.toString()}`, the emitted function body contains `__name(...)` calls, but that helper only exists in the Worker bundle, not in the browser page.
- **Rule:** Do not inline bundled functions into page scripts with `.toString()` unless they are self-contained in the browser. If an embedded function is wrapped by esbuild `keepNames`, define a local shim in the page script before it:

  ```js
  const __name = (fn) => fn;
  const qrMatrix = ${qrMatrix.toString()};
  ```

  (Or keep the client-only source as a plain string that esbuild does not rewrite.)
- **Checked by:** Browser smoke test (`npm run e2e`). Unit tests and `tsc` cannot catch this because they do not run the transformed browser script.
