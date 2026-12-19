import type { AuthenticationService } from "../index.js";
import type { SessionDelivery } from "../../session/owned-subscriptions/index.js";
import type { SessionInboundMessage, SessionOutboundMessage } from "../../messages.js";

type Request = Extract<SessionInboundMessage, { type: `authentication.${string}.request` }>;
export function isAuthenticationRequest(message: SessionInboundMessage): message is Request {
  return message.type.startsWith("authentication.");
}
export class AuthenticationSession {
  private readonly service: AuthenticationService | undefined;
  private readonly owner: string;
  private readonly delivery: SessionDelivery;
  private readonly emit: (message: SessionOutboundMessage) => void;
  private readonly isSourceLocalClient: (source?: object) => boolean;
  constructor({
    service,
    owner,
    delivery,
    emit,
    isSourceLocalClient = () => false,
  }: {
    service: AuthenticationService | undefined;
    owner: string;
    delivery: SessionDelivery;
    emit: (message: SessionOutboundMessage) => void;
    isSourceLocalClient?: (source?: object) => boolean;
  }) {
    this.service = service;
    this.owner = owner;
    this.delivery = delivery;
    this.emit = emit;
    this.isSourceLocalClient = isSourceLocalClient;
  }
  async handle(message: Request, source?: object): Promise<void> {
    const host = this.service;
    if (!host) throw new Error("Authentication unavailable");
    const requestId = message.requestId;
    switch (message.type) {
      case "authentication.list_sources.request": {
        let subscriptionId: string | undefined;
        if (message.subscribe) {
          let unsubscribe = () => {};
          const subscription = this.delivery.begin("authentication.sources", undefined, () =>
            unsubscribe(),
          );
          subscriptionId = subscription.id;
          unsubscribe = host.subscribe(() =>
            subscription.emit({
              type: "authentication.sources.update",
              payload: { subscriptionId: subscription.id, sources: host.list() },
            }),
          );
        }
        this.emit({
          type: "authentication.list_sources.response",
          payload: { requestId, sources: host.list(), subscriptionId },
        });
        return;
      }
      case "authentication.start.request": {
        const isLocalClient = this.isSourceLocalClient(source) && message.isLocalClient !== false;
        this.emit({
          type: "authentication.start.response",
          payload: {
            requestId,
            attempt: host.start({
              owner: this.owner,
              sourceId: message.sourceId,
              methodId: message.methodId,
              isLocalClient,
            }),
          },
        });
        return;
      }
      case "authentication.observe_attempt.request": {
        const attempt = host.get({ owner: this.owner, id: message.attemptId });
        let unsubscribe = () => {};
        const subscription = this.delivery.begin("authentication.attempt", undefined, () =>
          unsubscribe(),
        );
        unsubscribe = host.observe({
          owner: this.owner,
          id: message.attemptId,
          listener: (next) =>
            subscription.emit({
              type: "authentication.attempt.update",
              payload: { subscriptionId: subscription.id, attempt: next },
            }),
        });
        this.emit({
          type: "authentication.observe_attempt.response",
          payload: { requestId, subscriptionId: subscription.id, attempt },
        });
        return;
      }
      case "authentication.input.request":
        this.emit({
          type: "authentication.input.response",
          payload: {
            requestId,
            attempt: host.input({
              owner: this.owner,
              id: message.attemptId,
              promptId: message.promptId,
              value: message.value,
            }),
          },
        });
        return;
      case "authentication.cancel.request":
        this.emit({
          type: "authentication.cancel.response",
          payload: { requestId, ...host.cancel({ owner: this.owner, id: message.attemptId }) },
        });
        return;
      case "authentication.disconnect.request":
        await host.disconnect({ owner: this.owner, sourceId: message.sourceId, revoke: false });
        this.emit({ type: "authentication.disconnect.response", payload: { requestId } });
        return;
      case "authentication.revoke.request":
        await host.disconnect({ owner: this.owner, sourceId: message.sourceId, revoke: true });
        this.emit({ type: "authentication.revoke.response", payload: { requestId } });
        return;
    }
  }
}

export function createAuthenticationSession(options: {
  runtime?: { authentication?: AuthenticationService };
  principalId?: string;
  clientId: string;
  delivery: SessionDelivery;
  emit(message: SessionOutboundMessage): void;
  isSourceLocalClient?: (source?: object) => boolean;
}): AuthenticationSession {
  return new AuthenticationSession({
    service: options.runtime?.authentication,
    owner: JSON.stringify([options.principalId ?? "owner", options.clientId]),
    delivery: options.delivery,
    emit: options.emit,
    isSourceLocalClient: options.isSourceLocalClient,
  });
}
