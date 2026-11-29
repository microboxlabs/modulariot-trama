<h1><img src="design/icon/trama-mark-d1.svg" alt="" width="72" height="72" align="middle"> ModularIoT Trama</h1>

[![Quality Gate](https://sonarcloud.io/api/project_badges/measure?project=microboxlabs_modulariot-trama&metric=alert_status)](https://sonarcloud.io/summary/overall?id=microboxlabs_modulariot-trama) [![Security Rating](https://sonarcloud.io/api/project_badges/measure?project=microboxlabs_modulariot-trama&metric=security_rating)](https://sonarcloud.io/summary/overall?id=microboxlabs_modulariot-trama) [![Reliability Rating](https://sonarcloud.io/api/project_badges/measure?project=microboxlabs_modulariot-trama&metric=reliability_rating)](https://sonarcloud.io/summary/overall?id=microboxlabs_modulariot-trama) [![Maintainability Rating](https://sonarcloud.io/api/project_badges/measure?project=microboxlabs_modulariot-trama&metric=sqale_rating)](https://sonarcloud.io/summary/overall?id=microboxlabs_modulariot-trama) [![Vulnerabilities](https://sonarcloud.io/api/project_badges/measure?project=microboxlabs_modulariot-trama&metric=vulnerabilities)](https://sonarcloud.io/summary/overall?id=microboxlabs_modulariot-trama) [![Bugs](https://sonarcloud.io/api/project_badges/measure?project=microboxlabs_modulariot-trama&metric=bugs)](https://sonarcloud.io/summary/overall?id=microboxlabs_modulariot-trama) [![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

Trama is a desktop whiteboard for organizing notes and working with AI tools. Boards are stored in local project folders. AI tools can read and edit boards through Trama's MCP server.

## Development

Install Node.js, pnpm, Rust, and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/).

```sh
pnpm install --frozen-lockfile
pnpm tauri dev
```

Run `pnpm test` for TypeScript tests and `cargo test --manifest-path src-tauri/Cargo.toml --lib` for Rust tests.

See [RELEASING.md](RELEASING.md) to build and publish a macOS release.

## License

Copyright 2026 MicroboxLabs. Trama is licensed under the [Apache License 2.0](LICENSE). See [third-party notices](THIRD_PARTY_NOTICES.md) for app logos and their terms.
