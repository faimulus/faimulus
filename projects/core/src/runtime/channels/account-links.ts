import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ChannelMessageIdentity } from "@faimulus/driver-sdk";
import { FaimulusError } from "../../errors";
import { silentRuntimeLogger, type RuntimeLogger } from "../logging";
import type { ChannelStore } from "./store";

// Provider hints are not authority. Only these reviewed read operations may
// use personal credentials. The expected credential kind is part of the rule.
export const personalMcpToolKinds = new Map([
  ["google_calendar/list_calendars", "oauth2"],
  ["google_calendar/list_events", "oauth2"],
  ["youtube/list_watches", "bearer"],
] as const);

export type PersonalMcpTool = Parameters<typeof personalMcpToolKinds.get>[0];

export function isPersonalMcpTool(tool: string): tool is PersonalMcpTool {
  return (personalMcpToolKinds as ReadonlyMap<string, string>).has(tool);
}

/** Private run metadata, never a workflow input or an authorization principal. */
export interface ChannelAccountBinding {
  linkId: string;
  senderKey: string;
}

interface LinkRow {
  id: string;
  principal_id: string;
  tools_json: string;
}

interface PairingRow {
  principal_id: string;
}

export class ChannelAccountLinkStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly key: Buffer,
  ) {}

  senderKey(
    instanceId: string,
    identity?: ChannelMessageIdentity,
  ): string | undefined {
    if (
      identity?.conversationType !== "private" ||
      typeof identity.senderId !== "string" ||
      !identity.senderId.trim() ||
      identity.senderId.length > 256
    )
      return undefined;
    return createHmac("sha256", this.key)
      .update(
        JSON.stringify([
          "whatsapp-account-link",
          instanceId,
          identity.senderId,
        ]),
      )
      .digest("hex");
  }

  start(instanceId: string, principalId: string) {
    const now = Date.now();
    const expiresAt = now + 5 * 60_000;
    const code = randomBytes(16).toString("base64url");
    this.db
      .prepare("DELETE FROM whatsapp_pairings WHERE expires_at <= ?")
      .run(now);
    this.db
      .prepare(
        `INSERT INTO whatsapp_pairings (instance_id, principal_id, code_hash, expires_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(instance_id, principal_id) DO UPDATE SET
         code_hash = excluded.code_hash, expires_at = excluded.expires_at`,
      )
      .run(instanceId, principalId, codeHash(code), expiresAt);
    return { code, expiresAt: new Date(expiresAt).toISOString() };
  }

  confirm(instanceId: string, senderKey: string, code: string) {
    // Taking the challenge and inserting the link are one write transaction;
    // collisions consume the challenge but never replace an existing link.
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const pairing = this.db
        .prepare(
          `DELETE FROM whatsapp_pairings
         WHERE instance_id = ? AND code_hash = ? AND expires_at > ?
         RETURNING principal_id`,
        )
        .get(instanceId, codeHash(code), Date.now()) as PairingRow | undefined;
      const linked =
        pairing &&
        this.db
          .prepare(
            `INSERT INTO whatsapp_account_links (id, instance_id, principal_id, sender_key)
         VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`,
          )
          .run(randomUUID(), instanceId, pairing.principal_id, senderKey)
          .changes;
      this.db.exec("COMMIT");
      if (!pairing) return "code_rejected";
      return linked ? "linked" : "already_linked";
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  status(instanceId: string, principalId: string) {
    const link = this.db
      .prepare(
        "SELECT tools_json FROM whatsapp_account_links WHERE instance_id = ? AND principal_id = ?",
      )
      .get(instanceId, principalId) as Pick<LinkRow, "tools_json"> | undefined;
    const pending = this.db
      .prepare(
        "SELECT expires_at FROM whatsapp_pairings WHERE instance_id = ? AND principal_id = ? AND expires_at > ?",
      )
      .get(instanceId, principalId, Date.now()) as
      { expires_at: number } | undefined;
    return {
      linked: !!link,
      allowedTools: link ? readTools(link) : [],
      ...(pending
        ? { pairingExpiresAt: new Date(pending.expires_at).toISOString() }
        : {}),
    };
  }

  setTools(
    instanceId: string,
    principalId: string,
    tools: readonly PersonalMcpTool[],
  ) {
    return Boolean(
      this.db
        .prepare(
          "UPDATE whatsapp_account_links SET tools_json = ? WHERE instance_id = ? AND principal_id = ?",
        )
        .run(JSON.stringify(tools), instanceId, principalId).changes,
    );
  }

  disconnect(instanceId: string, principalId: string): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          "DELETE FROM whatsapp_pairings WHERE instance_id = ? AND principal_id = ?",
        )
        .run(instanceId, principalId);
      this.db
        .prepare(
          "DELETE FROM whatsapp_account_links WHERE instance_id = ? AND principal_id = ?",
        )
        .run(instanceId, principalId);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  binding(
    instanceId: string,
    senderKey: string,
  ): ChannelAccountBinding | undefined {
    const row = this.db
      .prepare(
        "SELECT id FROM whatsapp_account_links WHERE instance_id = ? AND sender_key = ?",
      )
      .get(instanceId, senderKey) as Pick<LinkRow, "id"> | undefined;
    return row && { linkId: row.id, senderKey };
  }

  permission(
    instanceId: string,
    binding: ChannelAccountBinding,
    tools: readonly PersonalMcpTool[],
    denied: (tool: PersonalMcpTool, reason: string) => void,
  ) {
    if (!tools.length) return undefined;
    const row = this.db
      .prepare(
        `SELECT principal_id, tools_json FROM whatsapp_account_links
       JOIN channel_instances ON channel_instances.id = instance_id
       WHERE whatsapp_account_links.id = ? AND instance_id = ? AND sender_key = ?
         AND driver_type = 'whatsapp' AND enabled = 1`,
      )
      .get(binding.linkId, instanceId, binding.senderKey) as
      LinkRow | undefined;
    if (!row) {
      for (const tool of tools) denied(tool, "link_unavailable");
      return undefined;
    }
    const consented = readTools(row);
    for (const tool of tools)
      if (!consented.includes(tool)) denied(tool, "consent_missing");
    return consented.some((tool) => tools.includes(tool))
      ? { principalId: row.principal_id }
      : undefined;
  }
}

export class ChannelAccountLinks {
  private readonly profiles = new Map<string, PersonalMcpTool[]>();

  constructor(
    configuration: string,
    private readonly channels: ChannelStore,
    private readonly store: ChannelAccountLinkStore,
    private readonly log: RuntimeLogger = silentRuntimeLogger,
  ) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(configuration);
    } catch {
      // The parser's error message can include part of the environment value.
      throw new SyntaxError(
        "WHATSAPP_PERSONAL_MCP_PROFILES is not valid JSON.",
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw new Error("WHATSAPP_PERSONAL_MCP_PROFILES must be a JSON object.");
    for (const [instanceId, tools] of Object.entries(parsed)) {
      if (
        !/^[a-z][a-z0-9-]{0,62}$/.test(instanceId) ||
        !Array.isArray(tools) ||
        !tools.every(
          (tool: unknown) =>
            typeof tool === "string" && isPersonalMcpTool(tool),
        )
      )
        throw new Error(
          "Invalid instance or tool in WHATSAPP_PERSONAL_MCP_PROFILES.",
        );
      this.profiles.set(instanceId, [...new Set(tools as PersonalMcpTool[])]);
    }
  }

  profileSummary() {
    return [...this.profiles].map(([instanceId, tools]) => ({
      instanceId,
      toolCount: tools.length,
    }));
  }

  start(instanceId: string, principalId: string, requestId?: string) {
    const reason = this.profileUnavailableReason(instanceId);
    if (reason) {
      this.logPairing(instanceId, "start", "rejected", reason, requestId);
      throw new FaimulusError(
        "WHATSAPP_PAIRING_UNAVAILABLE",
        "Personal WhatsApp access is not enabled for this instance.",
        "not-found",
      );
    }
    if (this.store.status(instanceId, principalId).linked) {
      this.logPairing(
        instanceId,
        "start",
        "rejected",
        "already_linked",
        requestId,
      );
      throw new FaimulusError(
        "WHATSAPP_ALREADY_LINKED",
        "Disconnect the existing WhatsApp link before pairing again.",
        "conflict",
      );
    }
    const pairing = this.store.start(instanceId, principalId);
    this.logPairing(instanceId, "start", "started", "code_issued", requestId);
    return pairing;
  }

  status(instanceId: string, principalId: string) {
    return {
      ...this.store.status(instanceId, principalId),
      availableTools: this.profile(instanceId),
    };
  }

  setTools(instanceId: string, principalId: string, tools: readonly string[]) {
    const profile = this.profile(instanceId);
    const selected = tools.filter(
      (tool): tool is PersonalMcpTool =>
        isPersonalMcpTool(tool) && profile.includes(tool),
    );
    if (selected.length !== tools.length)
      throw new FaimulusError(
        "WHATSAPP_TOOL_NOT_ALLOWED",
        "Only exact read tools in the channel profile may be enabled.",
        "invalid-input",
      );
    if (!this.store.setTools(instanceId, principalId, [...new Set(selected)]))
      throw new FaimulusError(
        "WHATSAPP_LINK_NOT_FOUND",
        "WhatsApp is not linked for this account.",
        "not-found",
      );
    return this.status(instanceId, principalId);
  }

  disconnect(instanceId: string, principalId: string) {
    this.store.disconnect(instanceId, principalId);
  }

  senderKey(instanceId: string, identity?: ChannelMessageIdentity) {
    return this.store.senderKey(instanceId, identity);
  }

  binding(
    instanceId: string,
    senderKey: string,
    unavailable?: (reason: string) => void,
  ) {
    const reason = this.profileUnavailableReason(instanceId);
    if (reason) {
      unavailable?.(reason);
      return undefined;
    }
    const binding = this.store.binding(instanceId, senderKey);
    if (!binding) unavailable?.("link_missing");
    return binding;
  }

  confirm(
    instanceId: string,
    text: string,
    identity?: ChannelMessageIdentity,
  ): "not-pairing" | "linked" | "rejected" {
    if (!/^\/faimy-link(?:\s|$)/i.test(text.trim())) return "not-pairing";
    const code = /^\/faimy-link\s+([A-Za-z0-9_-]{22})$/i.exec(text.trim())?.[1];
    const senderKey = this.senderKey(instanceId, identity);
    const reason = !code
      ? "invalid_command"
      : !senderKey
        ? "private_identity_missing"
        : (this.profileUnavailableReason(instanceId) ??
          this.store.confirm(instanceId, senderKey, code));
    const result = reason === "linked" ? "linked" : "rejected";
    this.logPairing(instanceId, "confirm", result, reason);
    return result;
  }

  permission(
    instanceId: string,
    binding: ChannelAccountBinding,
    tools: readonly PersonalMcpTool[],
    denied: (tool: PersonalMcpTool, reason: string) => void,
  ) {
    const profile = this.profiles.get(instanceId);
    const inProfile = tools.filter((tool) => {
      if (profile?.includes(tool)) return true;
      denied(tool, "tool_outside_instance_profile");
      return false;
    });
    return this.store.permission(instanceId, binding, inProfile, denied);
  }

  private logPairing(
    instanceId: string,
    operation: "start" | "confirm",
    result: "started" | "linked" | "rejected",
    reason: string,
    requestId?: string,
  ) {
    this.log.info(
      { instanceId, operation, result, reason, requestId },
      "WhatsApp personal MCP pairing",
    );
  }

  private profileUnavailableReason(instanceId: string) {
    const instance = this.channels.instance(instanceId);
    if (!instance) return "instance_not_found";
    if (instance.type !== "whatsapp") return "wrong_channel_type";
    if (!instance.enabled) return "instance_disabled";
    const profile = this.profiles.get(instanceId);
    if (!profile) return "profile_missing";
    if (!profile.length) return "profile_empty";
    return undefined;
  }

  private profile(instanceId: string): PersonalMcpTool[] {
    const instance = this.channels.instance(instanceId);
    return instance?.type === "whatsapp" && instance.enabled
      ? (this.profiles.get(instanceId) ?? [])
      : [];
  }
}

function codeHash(code: string): string {
  return createHash("sha256").update(code).digest("hex");
}

function readTools(row: Pick<LinkRow, "tools_json">): PersonalMcpTool[] {
  return JSON.parse(row.tools_json) as PersonalMcpTool[];
}
