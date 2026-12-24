import type { OtpChannelConfigResponse } from "@/lib/auth-api";

/** Where a customer's code arrives: the phone when the store uses any phone channel, else the email address. */
export function customerCodeChannel(config: OtpChannelConfigResponse): OtpChannelConfigResponse["channel"] {
  return config.availableChannels.find((channel) => channel !== "email") ?? config.channel;
}
