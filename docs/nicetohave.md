# Nice to have (deferred)

1. **Esc closes the whole window** (`client/src/ui/mod.rs`, `CloseWindow` handler). An accidental Esc drops a staged video and any result card; during an upload or wizard run Esc silently does nothing. Close only overlays/popovers on Esc and leave window close to the title-bar button.
2. **No test for the stored-`size` range shortcut** (`worker/src/routes/public.ts`, `/m/:id`). Add one test: range past the end returns 416 using `row.size`, and a null `size` falls back to the R2 `head`.
