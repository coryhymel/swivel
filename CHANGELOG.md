# Changelog

All notable changes to Swivel are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.3] - 2026-12-10

### Security
- Updated Electron from 45.0.0 to 45.7.0, which brings in the latest Chromium
  security fixes.

## [0.1.2] - 2026-12-08

### Fixed
- Signing in to a Google Workspace account that uses Beyond Identity no longer
  ends on an `{"error":"invalid_grant"}` page. Swivel was reloading the Beyond
  Identity sign-in page, which only works once.

## [0.1.1] - 2026-12-08

### Fixed
- Signing in to a Google Workspace account that uses Beyond Identity no longer
  fails with "Failed to Connect to Authenticator": Swivel now lets the Beyond
  Identity sign-in page launch and talk to the Beyond Identity Authenticator.

## [0.1.0] - 2026-10-27

First public release.

### Added
- Gmail, Google Calendar and Google Drive for several Google accounts in one window.
- One persistent, isolated session per account: sign in once, stay signed in.
- Account rail with colors, unread badges and the account email; rename,
  recolor and remove accounts.
- Keyboard shortcuts for switching accounts (Ctrl+1…9, Ctrl+Tab) and services (Alt+1/2/3).
- Links from Gmail and Calendar open in your default browser.
- Cookie encryption with Windows DPAPI, a strict permission allowlist and
  hardened Electron fuses.
- Windows installer (per-user, no admin rights) with automatic updates from
  GitHub Releases.

[Unreleased]: https://github.com/coryhymel/swivel/compare/v0.1.3...HEAD
[0.1.3]: https://github.com/coryhymel/swivel/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/coryhymel/swivel/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/coryhymel/swivel/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/coryhymel/swivel/releases/tag/v0.1.0
