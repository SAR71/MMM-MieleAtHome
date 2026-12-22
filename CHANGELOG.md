# Changelog

All notable changes to this project are documented in this file.

## [Unreleased]

### Added

- `package.json`, MIT license, changelog, code of conduct and Dependabot configuration
- ESLint configuration and a GitHub Actions workflow that runs it

- Cooktop zones and timers, temperatures per zone, and further details as badges on the appliance card
- Highlighted cards for errors and finished programs, and a pulsing badge for open doors
- Raw status code and API payload in the debug output

### Changed

- README: updated links and naming, and configuration examples that can be pasted directly into `config.js`
- `node_helper.js`: Node.js built-ins are imported with the `node:` prefix

### Fixed

- The debug log no longer contains the user name, password, client id, client secret or authorization code
- Paused appliances are no longer treated as switched off, and running appliances get the "running" color in every language
- A rejected refresh token leads to a new login instead of a permanent error, and temporary errors at startup are retried
- An access token that Miele rejects early is renewed instead of being sent again
- Requests to Miele time out after 30 seconds

- Placeholder temperatures and texts such as "undefined" are hidden
- Idle appliances are treated as switched off

### Removed

- Unused files in `utilities/`, which relied on the deprecated `request` package
