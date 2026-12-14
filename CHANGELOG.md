# Changelog

All notable changes to this project are documented here. This project
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Dashboard arrow-key navigation mirroring stock dialog controls
  (`↑`/`↓`, `ctrl+p`/`ctrl+n`, `j`/`k`, `PgUp`/`PgDn`, `Home`/`End`)
  with a visible selection window, and `Enter` to switch the session to
  the selected endpoint (approval-gated for paid endpoints) via the new
  `pinModel` RPC.

## [0.1.0] - 2026-12-14

### Added

- Logical-model grouping across providers with canonical ID normalization
  and exact-match overrides.
- Tiered endpoint ranking (local/free → subscription allowance →
  pay-as-you-go → blocked) by price, tool capability, and context size.
- Model-picker curation: only the top approval-allowed endpoints per
  logical model remain visible; removed defaults are repointed to the
  best remaining endpoint of the same group.
- Approval gate for paid routes, toggled from the TUI dashboard or
  `/model-router-paid`, persisted in plugin storage.
- TUI integration: footer route status, dashboard session panel,
  slash/palette commands, and toasts.
- Server commands: `/model-router-routes`, `/model-router-free`,
  `/model-router-approve`.
- Optional auxiliary-agent pinning (`pinAgents`) to the best free endpoint.
