import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { AddHostMethodModal } from "./internal/add-host-method-modal";
import { AddHostModal } from "./internal/add-host-modal";
import { AddRemoteSshHostModal } from "./internal/add-remote-ssh-host-modal";
import { PairLinkModal } from "./internal/pair-link-modal";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { PairScanContent } from "./internal/scan";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { createAddHostFlow, type AddHostOptions, type AddHostSession } from "./internal/model";

const Context = createContext<ReturnType<typeof createAddHostFlow> | null>(null);

/** Owns the flow outside screen and appearance lifetimes. Callers own success navigation. */
export function AddHostProvider({ children }: { children: ReactNode }) {
  const [flow] = useState(() =>
    createAddHostFlow({ beginLinkPairing: () => getHostRuntimeStore().beginLinkPairing() }),
  );
  // A browser fragment navigation remounts the app, and an attempt must not outlive its sheet.
  useEffect(() => flow.dispose, [flow]);
  return <Context.Provider value={flow}>{children}</Context.Provider>;
}

export function AddHostFlowHost() {
  const flow = useContext(Context);
  if (!flow) throw new Error("AddHostFlowHost requires AddHostProvider");
  const session = useStore(flow.store, (state) => state.session);
  return session ? <AddHostSessionView key={session.id} session={session} /> : null;
}

export function useAddHost({
  method,
  onAdded,
  onDismiss,
}: Omit<AddHostOptions, "openedLink"> = {}) {
  const flow = useContext(Context);
  if (!flow) throw new Error("useAddHost requires AddHostProvider");
  return useCallback(
    () => flow.open({ method, onAdded, onDismiss }),
    [flow, method, onAdded, onDismiss],
  );
}

export function useOpenAddHost() {
  const flow = useContext(Context);
  if (!flow) throw new Error("useOpenAddHost requires AddHostProvider");
  return useCallback((options: AddHostOptions = {}) => flow.open(options), [flow]);
}

function AddHostSessionView({ session }: { session: AddHostSession }) {
  const { t } = useTranslation();
  const method = useStore(session.step, (state) => state.method);
  const back = useCallback(() => session.choose(null), [session]);
  const direct = useCallback(() => session.choose("direct"), [session]);
  const ssh = useCallback(() => session.choose("ssh"), [session]);
  const link = useCallback(() => session.choose("link"), [session]);
  const scan = useCallback(() => session.choose("scan"), [session]);
  const scanned = useCallback((serverId: string) => session.complete({ serverId }), [session]);
  const header = useMemo(
    () => ({ title: t("pairing.scan.title"), back: { onPress: back } }),
    [t, back],
  );
  return (
    <>
      <AddHostMethodModal
        visible={method === null}
        onClose={session.close}
        onDirectConnection={direct}
        onRemoteSsh={ssh}
        onPasteLink={link}
        onScanQr={scan}
      />
      <AddHostModal
        visible={method === "direct"}
        onClose={session.close}
        onCancel={back}
        onSaved={session.complete}
        attempt={session.attempt}
      />
      <AddRemoteSshHostModal
        visible={method === "ssh"}
        onClose={session.close}
        onCancel={back}
        onSaved={session.complete}
      />
      <PairLinkModal
        visible={method === "link"}
        opened={session.opened ?? undefined}
        onClose={session.close}
        // An opened link never went through the method list, so there is nothing to go back to.
        onCancel={session.opened ? session.close : back}
        onSaved={session.complete}
        attempt={session.attempt}
      />
      {method === "scan" ? (
        <AdaptiveModalSheet
          header={header}
          visible
          onClose={session.close}
          scrollable={false}
          snapPoints={SCAN_SNAP_POINTS}
          desktopHeight="85%"
        >
          <PairScanContent onConnected={scanned} onClose={back} />
        </AdaptiveModalSheet>
      ) : null}
    </>
  );
}
const SCAN_SNAP_POINTS = ["90%"];
