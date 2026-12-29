---
title: "First year of Paseo, and what's next"
description: "A look back at Paseo's first year in the open, and what I'm focusing on in 2027."
date: "2026-12-29"
draft: "false"
---

I started working on Paseo in September 2025, back then it was just a mobile app I was building for myself so I could talk to my agents while going for walks. I had no plans to build a desktop app, no plans to build an "ADE", and no intention of shipping it for other people.

At some point around New Year's, after seeing most apps were either closed source or not flexible enough, I figured it was worth sharing, so I open-sourced it.

Today Paseo has over 29,000 GitHub stars, over 360 contributors, and more than 1,200 community plugins. The hosted relay holds ~38,000 concurrent daemons, and mobile is at ~35,000 monthly active users across Android and iOS. The releases on GitHub have ~2 million downloads and `@getpaseo/cli` has over 700,000 downloads on npm.

It's been a wild year. A big community has grown around Paseo, and thanks to sponsors I get to work on it full time.

I want to take this chance to talk more about where I see Paseo going in 2027.

## Keeping core small

If you've been following Paseo's development, you probably know I'm pretty hesitant (sometimes stubbornly so) about adding new features to core, even ones that seem obvious.

Right now, bots are a good example of this, everyone seems to be building one version or another, and people ask for them in Paseo often.

I do not dislike the pattern, in fact, I have "bots at home" with a few custom plugins, and it's how I do most of my development at the moment.

But I deeply believe the longer term bet is to focus on doing the fundamentals really well, and letting people build on them.

Yesterday, we wanted chats with diffs on the side, today we want bots that orchestrate agents, tomorrow we will want something else.

I believe anyone can vibe-code something like Paseo for themselves in a weekend, and some totally should. But what takes real work is all the boring stuff: remote connectivity, end-to-end encryption, clients across many platforms and screen sizes, multi-harness support, and keeping all of it working as models and harnesses change.

**I want those fundamentals to be so solid and composable that it's easier to build a plugin on Paseo than to vibe-code your own app or maintain a fork.**

Since I launched plugins for Paseo, more than 1,200 plugins have been added to the [registry](https://paseo.sh/plugins), and lots more are privately built by teams internally. If you want bots today, there are multiple bot plugins in the gallery with thousands of installs. People have built custom sidebars, review queues, providers, themes, and internal company tools, and you can do all of that by talking to an agent inside Paseo itself.

I will be doubling down on plugins, so whatever workflows we settle on next, you can build them on Paseo and have them run across desktop, web, and mobile without bloating core.

## Going Native

No, I'm not rewriting in Rust (not yet, at least).

But a big focus for next year is making Paseo feel noticeably faster and lighter, both the clients and the daemon, especially when you start getting close to a hundred agents running at once.

Paseo is a React Native application, the native mobile app and the desktop app are the same thing, compiled to different targets, this has been a blessing in some cases, and a nightmare in others! But one advantage is that Paseo isn't locked into web technologies, [Electron was a convenient shortcut](/blog/i-was-wrong-about-electron), if React Native had a good cross platform story to ship across macOS, Linux and Windows, I would've done that instead.

With the current models, it becomes a lot more feasible to swap the engine underneath while still delivering a strong product roadmap.

I started experimenting with **a native GPUI + V8 client** which you can already download, macOS and Linux builds are up in the nightlies on the [GitHub releases page](https://github.com/getpaseo/paseo/releases). It's lighter, starts up way faster and uses less memory (this is a trust me bro benchmark, will publish real numbers soon).

Your plugins will work unmodified, as long as they don't use DOM APIs.

The mobile app has gotten a lot of love lately too, with proper iPhone Duo support and native iOS glass polish, it is almost unrecognizable from the Paseo of two months ago.

On the daemon side, expect a compiled version of the daemon via [Bun AOT](https://bun.com/docs/compiler/aot), which has been pretty magical and gives the daemon a big boost in performance while reducing memory usage.

## The daemon as infrastructure

Paseo never really had a "remote control" feature, remote just worked because it was client and server from day one, along with a CLI, an orchestration MCP, and an SDK. Almost everything you can do in the UI, you can do via the CLI and the SDK.

I like to say the daemon will outlive the client. You can use the Paseo daemon to power a software factory, build your own clients and never even open the official desktop or mobile app.

People have built all kinds of clients for the daemon: a [terminal UI](https://github.com/emielvangoor/paseo-tui), a standalone [Apple Watch app](https://github.com/DeppWang/paseo-watch), a [Stream Deck](https://x.com/tqbf/status/2133773070825668732) controller, [Neovim](https://github.com/milindmadhukar/paseo.nvim), a [desk hardware screen](https://github.com/gtoxlili/farol), and several native [Rust](https://github.com/chicagobuss/crusteo) and [Swift](https://github.com/gavinguo521/paseo-native) clients.

The daemon is also pretty flexible, many companies ship it inside their internal dev environments (devcontainers, Kubernetes, cloud VMs), and I want to make that even easier.

I want self-hosters and teams to have full control over how they run Paseo: provisioning plugins, accounts, and workflows programmatically, so the daemon works like infrastructure instead of just an app server to talk to agents.

## Multiplayer

A lot of folks use Paseo inside a team, often sharing a daemon on a cloud machine. The connectivity is there, what's missing is a sane way to share agents with other people.

[Paseo 0.23](https://github.com/getpaseo/paseo/releases/tag/v0.23.0) just shipped with the first experimental piece: local, invite-only access control with per-device keys (no cloud accounts required), basic permissions, and message attribution so you can see who sent what when talking to an agent together.

There's a lot more coming here soon, including presence, finer-grained permissions, and smoothing out the team workflow across desktop and mobile.

And if you just want to use Paseo by yourself, none of this will get in your way.

## Security and isolation

Access control and permissions only go so far if an agent or terminal still runs as your host's OS user. Whether you're sharing a machine with teammates or letting agents run freely on your own laptop, real boundaries have to happen at the process and filesystem level.

Next year I'm putting a lot more focus into security and isolation across the daemon. That means tightening the core boundaries, supporting OS-level sandboxes like bubblewrap so each user or workspace can run with its own credentials and environment without seeing host files or daemon secrets, and adding container and VM runtimes when you need stronger isolation.

Plugins already have hooks for custom auth (like SSO) and command wrapping, so teams can plug in their own security and sandboxing rules without fighting Paseo.

## Paseo ~~Hub~~ Cloud

Paseo Hub started out as a separate service for connecting daemons and triggering agents from Slack, Discord, GitHub, and schedules, with plans to add access control and managed daemons later. I kept it separate because I wanted Paseo itself to stay local-first, private, and able to run completely air-gapped on your own infrastructure.

After dogfooding Hub to run my own software factory, and watching how teams actually use it, I realized anything that doesn't genuinely need the cloud shouldn't require a separate service at all. Workflows and access control belong straight on your own Paseo daemon, so you can self-host a team setup or a full software factory on one daemon, sovereign and zero-telemetry, without deploying anything else.

Like every other major feature in Paseo, you can expect these to be built with care: everything stays opt-in, and if you don't need it, it stays invisible.

That leaves Paseo Cloud strictly optional, focused only on the things that actually need hosted infrastructure: relaying, tunneling, cloud VMs, org-level permissions, and auditing for teams that don't want to manage servers themselves.

If you're a Paseo Hub customer, there won't be any interruptions to your service.

## Sustainability

My goal is still to keep Paseo independent and build it at my own pace, free of outside pressure to monetize at the expense of the product.

For now, Paseo is still just me (with a lot of help from agents and many contributors), and I'm genuinely proud of how far it's come with a fraction of the resources behind most tools in this space.

I have no concrete plans to build a team yet, though it's definitely an option for 2027, especially if I decide to expand Paseo Cloud into hosted infrastructure.

Sponsorships from both individuals and companies let me work on Paseo full time, and I'm really grateful for that. Between sponsorships and Paseo Cloud subscriptions, I'm confident Paseo can stay sustainable on its own and keep getting better from here.

## Thanks

A huge thank you to everyone supporting Paseo as an individual sponsor on [GitHub Sponsors](https://github.com/sponsors/boudra), [Open Collective](https://opencollective.com/paseo-ai), and [Buy Me a Coffee](https://buymeacoffee.com/paseo).

And a big shout-out to the corporate sponsors supporting Paseo right now:

- [Hoplite](https://hoplite.sh/?utm_source=paseo&utm_medium=blog&utm_campaign=sponsor): runs swarms of coding agents in the cloud.
- [Encore](https://encore.dev/?utm_source=paseo&utm_medium=blog&utm_campaign=sponsor): lets AI agents ship to production safely, at scale, in your own cloud.
- [Logits](https://logits.com/?utm_source=paseo&utm_medium=blog&utm_campaign=sponsor): trains custom models and offers optimized inference for enterprises.
- [my.host](https://my.host/?utm_source=paseo&utm_medium=blog&utm_campaign=sponsor): fast, affordable VPS servers, ready for your AI agents via MCP.
- [Coreload](https://coreload.com/?utm_source=paseo&utm_medium=blog&utm_campaign=sponsor): agent-scale CI runners, 2x faster and 14x cheaper than GitHub Actions.

Thanks to everyone who used Paseo this year, filed bug reports, opened pull requests, built plugins, and helped answer questions in Discord.

And thanks to my wife for her immense patience :)

Looking forward to building a lot more in 2027.
