# Extension release candidate 0.4.7

2026-12-14 · Prepare the Chrome Web Store package.

- Update the manifest, npm metadata and publishing guide to 0.4.7.
- Package the current checkout, including the floating Apply button change.

The mandatory live regression gate is pending on both surfaces. Platform CI reported an extension lock mismatch. Verify the production API supports the new extension endpoints before release.

## Release review (2026-12-14)

- `npm run check` passes: agent rules, 795/795 tests, typecheck, packaging.
- README now says the Apply button starts filling (it said it opens the sidebar).
- Production (applyshortly.com) returns 404 for the 14 extension endpoints this version adds
  (`/api/extension/form-check`, `/jobs/check`, `/agent/submit-check`, tailoring, …). The platform
  commit that adds them (d01765f on develop) must reach production before the store upload.
- `extension.lock.json` matches extension commit dfe9f27; refresh it once the 0.4.7 changes are committed.
- Still to run: platform `make ci`, then the live regression gate in auto mode on both surfaces.

## Rebuild and store submission attempt (2026-12-14)

- Rebuilt the production and source archives from the latest working tree and verified ZIP integrity.
- `npm run check` passed all 798 unit tests, both type checks and five packaging tests.
- Platform backend CI still stops at the integration lock mismatch. Production still returns HTTP 404 for `form-check`, `jobs/check` and `agent/submit-check` under `/api/extension/`.
- Started the required live runs in auto mode on both surfaces, plus the synthetic browser run. Store submission remains blocked.
