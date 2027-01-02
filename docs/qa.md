# QA

QA is the main bottleneck of Paseo's product development. Every pull request needs evidence for the four questions below. Pull requests without evidence get closed.

1. Does it work well?
2. Does it regress anything else?
3. Was it tested on every platform it affects?
4. Is there automated coverage, and is that coverage real?

For plugin changes, verify the [SDK import boundaries](plugins.md#sdk-import-boundaries) before exercising contributions. Include the boundary tests and both runtime loaders in the evidence.

## Evidence

Submit raw evidence another reader can inspect: pasted commands with output, test results, before/after screenshots, interaction video, or logs. Redact secrets only. Do not substitute an agent summary for raw output.

## UI quality and regressions

The two UI failures that recur most often are **layout shift** (watch slow connections and first load, not only warm state) and **alignment** (align to glyphs, not touch targets). See [design.md](design.md).

Check neighboring surfaces that share state with your change. What feels instant on desktop dev can be visibly slow on a phone, so submit before/after numbers for hot paths (terminal, message list, git polling). See [terminal.md](terminal.md) and [development.md](development.md).

## Platform matrix

State what you actually tested across the app's targets (daemon also runs on Docker):

| Platform        | Tested | Notes |
| --------------- | ------ | ----- |
| iOS             |        |       |
| Android         |        |       |
| Web             |        |       |
| Desktop macOS   |        |       |
| Desktop Windows |        |       |
| Desktop Linux   |        |       |

Check bidirectional app/daemon version drift against [protocol-compatibility.md](protocol-compatibility.md). Platform-specific traps live in [hover.md](hover.md), [unistyles.md](unistyles.md), [floating-panels.md](floating-panels.md), [mobile-panels.md](mobile-panels.md), and [expo-router.md](expo-router.md).

## Automated coverage

- Bug fixes need a regression test that fails on the old code for the reported reason.
- Features need tests through the caller-facing interface, and web flows need a real Playwright run.
- Agent provider work requires manual verification against the real provider; fixtures prove parsing only.

See [testing.md](testing.md), [mobile-testing.md](mobile-testing.md), and [browser-capture-harness.md](browser-capture-harness.md).
