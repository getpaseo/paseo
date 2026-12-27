import type { ProviderEvent, ProviderRegistration } from "@getpaseo/plugin/server/provider";

export interface CatalogConnectionOptions {
  /** The one model the connection's catalogue offers. */
  model?: string;
  /** Called each time the connection is asked for its catalogue. */
  onCatalog?: () => void;
  /** Called when the connection closes. */
  onClose?: () => void;
}

/** A plugin connection that answers catalogue requests with one model and nothing else. */
export function catalogConnection(
  options: CatalogConnectionOptions = {},
): ProviderRegistration["connect"] {
  const model = options.model ?? "m";
  return async () => {
    let listener: ((event: ProviderEvent) => void) | undefined;
    return {
      version: 1,
      capabilities: [],
      async send(input) {
        if (input.type !== "catalog") return;
        options.onCatalog?.();
        listener?.({
          type: "catalog",
          requestId: input.requestId,
          catalog: { models: [{ id: model, label: model }], modes: [] },
        });
      },
      onEvent(next) {
        listener = next;
        return () => {
          listener = undefined;
        };
      },
      async close() {
        options.onClose?.();
      },
    };
  };
}
