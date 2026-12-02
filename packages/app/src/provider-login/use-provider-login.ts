import { useCallback, useEffect, useRef, useState } from "react";
import type { ProviderLogin } from "@getpaseo/protocol/messages";
import { useHostRuntimeClient } from "@/runtime/host-runtime";

/** Exchanging a pasted code takes seconds; the deadline only bounds a host that went quiet. */
const PASTE_COMPLETE_TIMEOUT_MS = 120_000;
const DEVICE_COMPLETE_GRACE_MS = 15_000;

export type ProviderLoginPhase =
  | { kind: "idle" }
  | { kind: "starting" }
  /** Waiting for the user: a code to paste, or a device-code sign-in to finish in the browser. */
  | { kind: "ready"; login: ProviderLogin }
  | { kind: "completing"; login: ProviderLogin }
  | { kind: "succeeded" }
  | { kind: "failed"; message: string };

export interface ProviderLoginController {
  phase: ProviderLoginPhase;
  /** Sends the code from the sign-in page. */
  submit: (code: string) => void;
  /** Starts a new login after a failure. */
  retry: () => void;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Runs a provider login on the host while `active`. The host's login belongs to this connection;
 * turning `active` off, or unmounting, cancels it on the host.
 */
export function useProviderLogin(input: {
  serverId: string;
  provider: string;
  active: boolean;
}): ProviderLoginController {
  const { serverId, provider, active } = input;
  const client = useHostRuntimeClient(serverId);
  const [phase, setPhase] = useState<ProviderLoginPhase>({ kind: "idle" });
  // Each start gets a new attempt; answers for an older attempt are dropped.
  const attempt = useRef(0);
  const running = useRef<ProviderLogin | null>(null);

  const cancelRunning = useCallback(() => {
    attempt.current += 1;
    const login = running.current;
    running.current = null;
    if (login && client) void client.cancelProviderLogin(login.id).catch(() => undefined);
  }, [client]);

  const complete = useCallback(
    async (login: ProviderLogin, code: string | undefined, current: number) => {
      if (!client) return;
      setPhase({ kind: "completing", login });
      const timeout =
        login.flow === "paste_code"
          ? PASTE_COMPLETE_TIMEOUT_MS
          : Math.max(Date.parse(login.expiresAt) - Date.now(), 0) + DEVICE_COMPLETE_GRACE_MS;
      try {
        const result = await client.completeProviderLogin(login.id, {
          ...(code !== undefined ? { code } : {}),
          timeout,
        });
        if (attempt.current !== current) return;
        running.current = null;
        setPhase(
          result.loggedIn ? { kind: "succeeded" } : { kind: "failed", message: result.error ?? "" },
        );
      } catch (error) {
        if (attempt.current !== current) return;
        running.current = null;
        setPhase({ kind: "failed", message: messageOf(error) });
      }
    },
    [client],
  );

  const start = useCallback(async () => {
    cancelRunning();
    const current = attempt.current;
    if (!client) {
      setPhase({ kind: "failed", message: "" });
      return;
    }
    setPhase({ kind: "starting" });
    try {
      const result = await client.startProviderLogin(provider);
      const login = result.login;
      if (attempt.current !== current) {
        if (login) void client.cancelProviderLogin(login.id).catch(() => undefined);
        return;
      }
      if (!login) {
        setPhase({ kind: "failed", message: result.error ?? "" });
        return;
      }
      running.current = login;
      if (login.flow === "paste_code") setPhase({ kind: "ready", login });
      // A device-code login finishes in the browser; wait for it straight away.
      else void complete(login, undefined, current);
    } catch (error) {
      if (attempt.current !== current) return;
      setPhase({ kind: "failed", message: messageOf(error) });
    }
  }, [cancelRunning, client, complete, provider]);

  useEffect(() => {
    if (!active) {
      setPhase({ kind: "idle" });
      return undefined;
    }
    void start();
    return cancelRunning;
  }, [active, cancelRunning, start]);

  const submit = useCallback(
    (code: string) => {
      if (phase.kind !== "ready") return;
      const trimmed = code.trim();
      if (!trimmed) return;
      void complete(phase.login, trimmed, attempt.current);
    },
    [complete, phase],
  );

  const retry = useCallback(() => {
    void start();
  }, [start]);

  return { phase, submit, retry };
}

/** The sign-in link opens only over https. */
export function isHttpsUrl(url: string): boolean {
  try {
    return new URL(url).protocol === "https:";
  } catch {
    return false;
  }
}
