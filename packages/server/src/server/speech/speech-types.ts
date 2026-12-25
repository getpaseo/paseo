import { z } from "zod";
import { PluginIdSchema } from "@getpaseo/protocol/plugin-config";

export const SpeechProviderIdSchema = z.enum(["openai", "local"]);
export type SpeechProviderId = z.infer<typeof SpeechProviderIdSchema>;
export const PluginSttIdSchema = z.templateLiteral([
  "plugin:",
  PluginIdSchema,
  "/",
  PluginIdSchema,
]);
export const SttProviderIdSchema = z.union([SpeechProviderIdSchema, PluginSttIdSchema]);

export const RequestedSpeechProviderSchema = z.object({
  provider: SpeechProviderIdSchema,
  explicit: z.boolean(),
  enabled: z.boolean().optional(),
});
export type RequestedSpeechProvider = z.infer<typeof RequestedSpeechProviderSchema>;
export type RequestedSttProvider = Omit<RequestedSpeechProvider, "provider"> & {
  provider: z.infer<typeof SttProviderIdSchema>;
};

export interface RequestedSpeechProviders {
  dictationStt: RequestedSttProvider;
  voiceTurnDetection: RequestedSpeechProvider;
  voiceStt: RequestedSttProvider;
  voiceTts: RequestedSpeechProvider;
}
