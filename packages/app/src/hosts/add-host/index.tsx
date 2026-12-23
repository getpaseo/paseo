import { createContext, useCallback, useContext, useState, useMemo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { AddHostMethodModal } from "./internal/add-host-method-modal";
import { AddHostModal } from "./internal/add-host-modal";
import { AddRemoteSshHostModal } from "./internal/add-remote-ssh-host-modal";
import { PairLinkModal } from "./internal/pair-link-modal";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { PairScanContent } from "./internal/scan";
import {
  createAddHostFlow,
  type AddHostEntry,
  type AddHostOptions,
  type AddHostSession,
} from "./internal/model";

const Context = createContext<ReturnType<typeof createAddHostFlow> | null>(null);

/** Owns the flow outside screen and appearance lifetimes. Callers own success navigation. */
export function AddHostProvider({ children }: { children: ReactNode }) {
  const [flow] = useState(createAddHostFlow);
  return <Context.Provider value={flow}>{children}</Context.Provider>;
}

export function AddHostFlowHost() {
  const flow = useContext(Context);
  if (!flow) throw new Error("AddHostFlowHost requires AddHostProvider");
  const session = useStore(flow.store, (state) => state.session);
  return session ? <AddHostSessionView key={session.id} session={session} /> : null;
}

/** A button that opens an untargeted flow. Use `useOpenAddHost` for a link or one host. */
export function useAddHost({ method, onAdded, onDismiss }: AddHostEntry = {}) {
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

export function useCloseAddHost() {
  const flow = useContext(Context);
  if (!flow) throw new Error("useCloseAddHost requires AddHostProvider");
  return flow.close;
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
  const leave = session.isTargeted ? session.close : back;
  const header = useMemo(
    () => ({ title: t("pairing.scan.title"), back: { onPress: leave } }),
    [t, leave],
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
      />
      <AddRemoteSshHostModal
        visible={method === "ssh"}
        onClose={session.close}
        onCancel={back}
        onSaved={session.complete}
      />
      <PairLinkModal
        visible={method === "link"}
        resume={session.resume}
        scope={session.scope}
        onClose={session.close}
        onCancel={leave}
        onSaved={session.complete}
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
          <PairScanContent scope={session.scope} onConnected={scanned} onClose={leave} />
        </AdaptiveModalSheet>
      ) : null}
    </>
  );
}
const SCAN_SNAP_POINTS = ["90%"];
