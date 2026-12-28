import { discordAlertAdapter } from "./discord.ts";
import { slackAlertAdapter } from "./slack.ts";
import type { AlertAdapter } from "./types.ts";
import { webhookAlertAdapter } from "./webhook.ts";

const ADAPTERS: ReadonlyMap<string, AlertAdapter> = new Map([
  [webhookAlertAdapter.name, webhookAlertAdapter],
  [slackAlertAdapter.name, slackAlertAdapter],
  [discordAlertAdapter.name, discordAlertAdapter],
]);

export function getAlertAdapter(name: string): AlertAdapter | undefined {
  return ADAPTERS.get(name);
}

export function listAlertAdapterTypes(): readonly string[] {
  return [...ADAPTERS.keys()];
}
