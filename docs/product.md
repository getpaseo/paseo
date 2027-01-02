# Product

Paseo is a lean, opinionated core for running, monitoring, and interacting with coding agents across desktop, mobile, web, and the CLI.

## The core workflow

The central workflow is giving an agent a task, understanding what it is doing, providing direction, and reviewing the result across providers and devices. Files, terminals, and diffs support that loop.

A feature from another tool earns a place in Paseo only by improving that workflow. Familiarity alone does not justify adding it.

## Low floor and high ceiling

- **Easy to start:** The default experience works without running a server, configuring a VPN, or learning plugins. Desktop manages its local daemon, and pairing through the optional encrypted relay takes a QR scan.
- **Independent core:** The daemon runs without the desktop app, and multiple clients connect locally or remotely through the same protocol. Users choose where work runs and how they connect without adopting extra pieces.

## Ownership and privacy

- **Self-hosted:** Agents run on the user's machines with their own files, environment, and credentials.
- **Provider choice:** Supported providers and provider plugins share one workflow.
- **Privacy:** No Paseo telemetry, tracking, or forced account. The relay is optional and end-to-end encrypted.
- **Open source:** Apache-2.0 licensed.

## Feature admission filter

Every addition carries permanent cost: UI surface, mental-model weight, cross-platform QA, and maintenance. A feature can work as intended and still be the wrong addition.

Prefer fewer composable primitives or plugin extension points over specialized core workflows. Built-in capabilities may move to plugins when that move preserves coherent defaults and existing users.

Extension interfaces follow concrete workflows and receive the same design care as the core. The plugin API and SDK exist so extensions evolve independently of maintainer review bandwidth.

## How Paseo develops

Product, design, and architecture decisions stay with the maintainer.

Ship the smallest useful change, then observe real use before locking in durable interfaces:

- Can people discover and understand it?
- What friction appears with repeated use?
- Does the next step strengthen the shared core or belong in a plugin?

See [CONTRIBUTING.md](../CONTRIBUTING.md) for how to participate and [architecture.md](architecture.md) for system invariants.
