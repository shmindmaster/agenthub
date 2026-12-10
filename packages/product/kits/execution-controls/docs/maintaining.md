# Maintaining approval-capsule

Notes for people who vendor the kit into a product or change it in this repository.

## Vendoring instead of installing

Products that must not depend on a registry copy one language's files in:

1. Vendor from an AgentHub checkout:

   ```bash
   node packages/product/scripts/vendor-execution-controls.mjs --lang python --dest <repo>/apps/api/services/execution_controls
   node packages/product/scripts/vendor-execution-controls.mjs --lang ts --dest <repo>/server/lib/execution-controls --import-ext js
   ```

   This writes the files plus `KIT_MANIFEST.json`. Add
   `vendor-execution-controls.mjs --check --dest <dir>` (or an equivalent
   hash check in the product's own test runner) so an edited copy fails.

2. Wire the approval route as [spec §5](../spec/approval-capsule.md#5-applying)
   says: tenant-scoped lookup, row lock, `decide`, then apply plus record plus
   audit row in one transaction, or the audit row alone.

3. Run the adversarial suite against the real route.

4. Emit a receipt for each model call, rule check and decision, and send it
   through the product's tracer with `emitReceiptSpan` / `emit_receipt_span`.

5. Show it: the approval card renders the payload, revision, evidence and the
   hash prefix; a refusal is a product state with a way forward; the engine
   badge says `rules` when no model ran.

## Changing the kit

Change the spec, both implementations and the vectors together, bump
`KIT_VERSION` in `ts/index.ts` and `python/execution_controls/__init__.py` and
the version in `package.json` and `python/pyproject.toml`, run
`../../tests/validate-kits.ps1`, then re-vendor into each adopter. A breaking
change to a hashed shape is a new version string (`approval-capsule/v2`), never
an edit to v1.
