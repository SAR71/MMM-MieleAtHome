# Changelog

All notable changes to this project are documented in this file.

## [Unreleased]

### Added

- `package.json`, MIT license, changelog, code of conduct and Dependabot configuration
- ESLint configuration and a GitHub Actions workflow that runs it

### Changed

- README: updated links and naming, and configuration examples that can be pasted directly into `config.js`
- `node_helper.js`: Node.js built-ins are imported with the `node:` prefix

### Removed

- Unused files in `utilities/`, which relied on the deprecated `request` package
