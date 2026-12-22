import { useTranslation } from "react-i18next";
import { Statement } from "./statement";

/** In the order that balances three columns. */
const QUOTES = [
  {
    name: "Cam",
    handle: "@ceeebeeebeee",
    avatar: "/social-proof/ceeebeeebeee.jpg",
    url: "https://x.com/ceeebeeebeee/status/2041008798798864537",
    text: "without a doubt the most slept on orchestrator right now. Open source, every OS, and a mobile experience that truly blew me away.",
  },
  {
    name: "RUI",
    handle: "@tietougongshiba",
    avatar: "/social-proof/tietougongshiba.jpg",
    url: "https://x.com/tietougongshiba/status/2050886374941925754",
    text: "Being able to check and manage agent progress from my phone while I'm out is so convenient.",
  },
  {
    name: "Dong",
    handle: "@dongnaebi",
    avatar: "/social-proof/dongnaebi.jpg",
    url: "https://x.com/dongnaebi/status/2043162391941398735",
    text: "Paseo is the best software I've used this year. Absolutely amazing!",
  },
  {
    name: "Erik Sherman",
    handle: "@erikksherman",
    avatar: "/social-proof/erikksherman.jpg",
    url: "https://x.com/erikksherman/status/2043011630590751008",
    text: "control agents from anywhere - mac, phone, web. one simple change transformed my health while INCREASING productivity",
  },
  {
    name: "A9",
    handle: "@aadtyn",
    avatar: "/social-proof/aadtyn.jpg",
    url: "https://x.com/aadtyn/status/2060371229773803943",
    text: "cross platform agent orchestration with inbuilt relay and tailscale / self host daemon options + the best UI ive seen in this segment",
  },
  {
    name: "Arnold Gamboa",
    handle: "@arnoldgamboa",
    avatar: "/social-proof/arnoldgamboa.jpg",
    url: "https://x.com/arnoldgamboa/status/2059832028099436921",
    text: "Paseo is a really good interface for Pi. It’s not the only thing it does, but that’s my current use case for now.",
  },
  {
    name: "boris evstratov",
    handle: "@bevstratov",
    avatar: "/social-proof/bevstratov.jpg",
    url: "https://x.com/bevstratov/status/2060733983042781550",
    text: "It’s an incredible piece of software. The last building block I needed to fully work from my phone. everything super smooth.",
  },
  {
    name: "Jason Torres",
    handle: "@jasontorres",
    avatar: "/social-proof/jasontorres.jpg",
    url: "https://x.com/jasontorres/status/2053875385515790731",
    text: "Can interchange between Codex, Claude Code, Opencode, Pi. Stable mobile and desktop apps connected through a secure relay from your VMs.",
  },
  {
    name: "Aman Kumar Jagdev",
    handle: "@amankumarjagdev",
    avatar: "/social-proof/amankumarjagdev.jpg",
    url: "https://x.com/amankumarjagdev/status/2044815258414674307",
    text: "I have tried 100s of agent orchestrator, cli and gui. the best one i have found. Please give it a try! it's really good",
  },
] as const;

/** What developers have posted about Paseo, in their own words. */
export function QuotesSection() {
  const { t } = useTranslation();
  return (
    <Statement id="quotes-heading" title={t("landing.quotes.title")}>
      <div className="mt-10 -mb-3 lg:mt-18 gap-3 sm:columns-2 lg:columns-3">
        {QUOTES.map((quote) => (
          <a
            key={quote.url}
            href={quote.url}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={t("landing.quotes.readPost", { name: quote.name })}
            className="mb-3 block break-inside-avoid rounded-[14px] bg-card p-5.5 transition-colors hover:bg-surface-active focus-visible:outline-2 focus-visible:outline-ring"
          >
            <p className="text-[15.5px] leading-[1.55] text-prose-strong">{quote.text}</p>
            <p className="mt-4.5 flex min-w-0 items-center gap-2 text-[13.5px] whitespace-nowrap">
              <img
                src={quote.avatar}
                alt=""
                width={24}
                height={24}
                loading="lazy"
                decoding="async"
                className="size-6 shrink-0 rounded-full bg-surface-active object-cover"
              />
              <span className="font-medium text-foreground">{quote.name}</span>
              <span className="truncate text-extra-muted-foreground">{quote.handle}</span>
            </p>
          </a>
        ))}
      </div>
    </Statement>
  );
}
