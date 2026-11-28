# OxygenChallenge CSS Color 4 embed hotfix

Requested: 2026-11-29

- [x] Reproduce the Nothing Platform sign-in `/embed` HTTP 400.
- [x] Confirm the widget sent `lab(2.75381 0 0)` as `embed.backgroundColor`.
- [x] Normalize CSS Color 4 values to opaque `rgb(...)` before creating the iframe.
- [x] Preserve translucent-layer compositing instead of falling back to white.
- [x] Run typecheck, 51 unit/API tests, build, and a targeted real-browser probe.
- [x] Deploy `v26.0.10` to HK with the previous `dist` retained.
- [x] Deploy the Nginx cache-control correction and verify the production
      Nothing Platform login iframe leaves HTTP 400.
- [ ] Publish the private/public hotfix release.

<!-- GitHub@OxygenAILab | OxygenAILab@StarsailsClover -->
