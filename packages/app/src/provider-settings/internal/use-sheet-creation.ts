import { useCallback, useRef } from "react";
import type { AcpProviderCatalogItem } from "@/hooks/use-acp-provider-catalog";
import type { AddCustomCommand } from "./custom-command-form-model";
import type { AddInstance } from "./instance-form-model";
import { useProviderConfigActions } from "./provider-config";

export interface SheetCreation {
  /** A provider is being added. Until it lands, every other addition is refused. */
  creating: boolean;
  /** The catalog provider being added. */
  addingProviderId: string | null;
  addFromCatalog: (entry: AcpProviderCatalogItem) => Promise<string | null>;
  addInstance: AddInstance;
  addCustomCommand: AddCustomCommand;
  /** The user moved on: a creation still in flight adds its provider and opens nothing. */
  leave: () => void;
  /** Leaves and closes the sheet. */
  close: () => void;
}

/**
 * Creating providers from one sheet: a creation opens its provider only if the user is still where
 * they asked for it. Call it above the sheet's openings, so one creation runs at a time across
 * steps and reopenings.
 */
export function useSheetCreation({
  serverId,
  onClose,
  onCreated,
}: {
  serverId: string;
  onClose: () => void;
  onCreated: (providerId: string) => void;
}): SheetCreation {
  const { creating, addingProviderId, addFromCatalog, addInstance, addCustomCommand } =
    useProviderConfigActions(serverId);
  const visit = useRef(0);
  const leave = useCallback(() => {
    visit.current += 1;
  }, []);
  const close = useCallback(() => {
    leave();
    onClose();
  }, [leave, onClose]);
  const openWhenCreated = useCallback(
    async (creation: Promise<string | null>) => {
      const askedIn = visit.current;
      const providerId = await creation;
      if (providerId !== null && visit.current === askedIn) onCreated(providerId);
      return providerId;
    },
    [onCreated],
  );
  const addAndOpen = useCallback(
    (entry: AcpProviderCatalogItem) => openWhenCreated(addFromCatalog(entry)),
    [addFromCatalog, openWhenCreated],
  );
  const createAndOpen = useCallback<AddInstance>(
    (instance) => openWhenCreated(addInstance(instance)),
    [addInstance, openWhenCreated],
  );
  const createCommandAndOpen = useCallback<AddCustomCommand>(
    (provider) => openWhenCreated(addCustomCommand(provider)),
    [addCustomCommand, openWhenCreated],
  );
  return {
    creating,
    addingProviderId,
    addFromCatalog: addAndOpen,
    addInstance: createAndOpen,
    addCustomCommand: createCommandAndOpen,
    leave,
    close,
  };
}
