import type pino from "pino";

export interface PushPayload {
  title: string;
  body: string;
  data?: Record<string, unknown>;
}

interface ExpoPushMessage {
  to: string;
  title: string;
  body: string;
  data?: Record<string, unknown>;
  sound?: "default";
  priority?: "default" | "normal" | "high";
}

interface ExpoPushTicket {
  status: "ok" | "error";
  id?: string;
  message?: string;
  details?: { error?: string };
}

const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";

/**
 * Service for sending Expo push notifications.
 * Handles delivery and invalid token removal.
 */
export class PushService {
  private readonly logger: pino.Logger;
  private readonly revokeToken: (token: string) => void;
  private readonly sendRequest: typeof fetch;

  constructor(options: {
    logger: pino.Logger;
    revokeToken: (token: string) => void;
    sendRequest?: typeof fetch;
  }) {
    this.logger = options.logger.child({ component: "push-service" });
    this.revokeToken = options.revokeToken;
    this.sendRequest = options.sendRequest ?? fetch;
  }

  async sendPush(tokens: string[], payload: PushPayload): Promise<void> {
    if (tokens.length === 0) {
      return;
    }

    // Expo defaults to "normal" priority on Android, which FCM holds back while
    // the device dozes, so notifications arrive minutes late. iOS already
    // defaults to "high".
    const messages: ExpoPushMessage[] = tokens.map((token) => ({
      to: token,
      title: payload.title,
      body: payload.body,
      data: payload.data,
      sound: "default",
      priority: "high",
    }));

    // One request per phone. Expo rejects a whole request that mixes phones from different Expo
    // projects, and a token does not say which project it belongs to.
    await Promise.all(messages.map((message) => this.sendMessage(message)));
  }

  private async sendMessage(message: ExpoPushMessage): Promise<void> {
    try {
      const response = await this.sendRequest(EXPO_PUSH_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify([message]),
      });

      if (!response.ok) {
        this.logger.error(
          { status: response.status, statusText: response.statusText },
          "Expo push API error",
        );
        return;
      }

      const result = (await response.json()) as { data: ExpoPushTicket[] };
      const [ticket] = result.data;
      if (ticket) {
        this.handleTicket(message, ticket);
      }
    } catch (error) {
      this.logger.error({ err: error }, "Failed to send push notification");
    }
  }

  private handleTicket(message: ExpoPushMessage, ticket: ExpoPushTicket): void {
    if (ticket.status === "error") {
      this.logger.error(
        { token: message.to, message: ticket.message, details: ticket.details },
        "Push failed for token",
      );

      // Remove invalid tokens
      if (
        ticket.details?.error === "DeviceNotRegistered" ||
        ticket.details?.error === "InvalidCredentials"
      ) {
        this.revokeToken(message.to);
      }
    }
  }
}
