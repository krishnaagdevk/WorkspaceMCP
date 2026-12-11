import * as vscode from "vscode";
import {
  appendTokenToMcpUrl,
  type AuthenticationManager,
  type NamedAuthTokenSummary,
  type TokenKind,
  type TokenScope,
} from "../auth/authenticationManager.js";
import {
  EXPIRY_CHOICES,
  SCOPE_LABEL,
  describeToken,
  expiryIso,
  sortTokens,
  staleTokens,
} from "../auth/tokenView.js";
import type { ConnectionService } from "../connectionService.js";
import { profileUrl } from "./wizard/wizardLogic.js";

type Profile = "lite" | "core" | "full";
const STALE_DAYS = 30;

const ICON = {
  expired: "warning",
  "never-used": "circle-outline",
  active: "pass",
} as const;

async function pickScope(placeHolder: string): Promise<TokenScope | undefined> {
  const pick = await vscode.window.showQuickPick(
    (["read", "edit", "full"] as TokenScope[]).map((s) => ({
      label: SCOPE_LABEL[s],
      description:
        s === "read"
          ? "can look at files and git, cannot change anything"
          : s === "edit"
            ? "can also edit files, cannot run commands"
            : "everything, including commands",
      scope: s,
    })),
    { placeHolder },
  );
  return pick?.scope;
}

async function pickProfile(): Promise<Profile | null | undefined> {
  const pick = await vscode.window.showQuickPick(
    [
      {
        label: "Automatic",
        description: "lite for Gemini/Grok/Kimi, core for others",
        value: null,
      },
      { label: "lite", description: "17 tools, smallest context use", value: "lite" as Profile },
      { label: "core", description: "balanced", value: "core" as Profile },
      { label: "full", description: "every tool", value: "full" as Profile },
    ],
    { placeHolder: "Which tool set should this token see?" },
  );
  return pick === undefined ? undefined : pick.value;
}

async function pickExpiry(): Promise<{ iso: string | undefined } | undefined> {
  const pick = await vscode.window.showQuickPick(
    EXPIRY_CHOICES.map((c) => ({ label: c.label, days: c.days })),
    { placeHolder: "When should this token expire?" },
  );
  return pick ? { iso: expiryIso(pick.days) } : undefined;
}

/** Token manager: list, create, edit access, copy, and revoke client tokens. */
export async function runTokenManager(
  auth: AuthenticationManager,
  conn: ConnectionService,
): Promise<void> {
  const sync = (): Promise<void> => conn.syncAuthToHub();
  const baseUrl = (): string | undefined =>
    conn.getPublicConnectorUrl() ?? conn.getLocalConnectorUrl();

  for (;;) {
    const tokens = sortTokens(await auth.listNamedTokens());
    const rows = tokens.map((t) => ({ t, row: describeToken(t) }));
    const stale = staleTokens(tokens, STALE_DAYS);

    type Item = vscode.QuickPickItem & { token?: NamedAuthTokenSummary; action?: string };
    const items: Item[] = rows.map(({ t, row }) => ({
      label: `$(${row.isOAuthGrant ? "account" : ICON[row.status]}) ${row.title}`,
      description: row.description,
      detail: row.detail,
      token: t,
    }));
    if (items.length === 0) {
      items.push({ label: "No client tokens yet", description: "create one below" });
    }
    items.push({ label: "", kind: vscode.QuickPickItemKind.Separator });
    items.push({ label: "$(add) Create client token…", action: "create" });
    if (stale.length > 0) {
      items.push({
        label: `$(trash) Revoke ${stale.length} unused for ${STALE_DAYS}+ days`,
        action: "stale",
      });
    }
    items.push({ label: "$(key) Copy primary token", action: "copyPrimary" });
    items.push({ label: "$(refresh) Regenerate primary token…", action: "regenPrimary" });

    const pick = await vscode.window.showQuickPick(items, {
      title: `Client tokens (${tokens.length})`,
      placeHolder: "Pick a token to manage",
      matchOnDescription: true,
      matchOnDetail: true,
    });
    if (!pick) {
      return;
    }

    if (pick.token) {
      await manageOne(auth, pick.token, baseUrl, sync);
    } else if (pick.action === "create") {
      await createToken(auth, baseUrl, sync);
    } else if (pick.action === "stale") {
      const ok = await vscode.window.showWarningMessage(
        `Revoke ${stale.length} token(s) not used for ${STALE_DAYS}+ days? Clients using them will be disconnected.`,
        { modal: true, detail: stale.map((t) => `• ${t.name}`).join("\n") },
        "Revoke",
      );
      if (ok === "Revoke") {
        for (const t of stale) {
          await auth.revokeNamedToken(t.id);
        }
        await sync();
        vscode.window.showInformationMessage(`Revoked ${stale.length} unused token(s).`);
      }
    } else if (pick.action === "copyPrimary") {
      await vscode.commands.executeCommand("workspacemcp.copyAuthToken");
    } else if (pick.action === "regenPrimary") {
      await vscode.commands.executeCommand("workspacemcp.regenerateAuthToken");
    }
  }
}

async function createToken(
  auth: AuthenticationManager,
  baseUrl: () => string | undefined,
  sync: () => Promise<void>,
): Promise<void> {
  const name = await vscode.window.showInputBox({
    prompt: "Client name for this token (e.g. Claude, Gemini, Grok)",
    placeHolder: "Claude",
    validateInput: (v) => (v.trim() ? undefined : "Enter a name"),
  });
  if (!name?.trim()) {
    return;
  }
  const kindPick = await vscode.window.showQuickPick(
    [
      {
        label: "Header token",
        description: "for clients that can send an Authorization header",
        tokenKind: "header" as TokenKind,
      },
      {
        label: "URL token",
        description: "for clients that only accept a server URL (Grok, Kimi, …)",
        tokenKind: "url" as TokenKind,
      },
    ],
    { placeHolder: "How will the client send it?" },
  );
  if (!kindPick) {
    return;
  }
  const scope = await pickScope("What may this client do?");
  if (!scope) {
    return;
  }
  const profile = await pickProfile();
  if (profile === undefined) {
    return;
  }
  const expiry = await pickExpiry();
  if (!expiry) {
    return;
  }

  const rec = await auth.createNamedToken(name, {
    kind: kindPick.tokenKind,
    scope,
    expiresAt: expiry.iso,
  });
  if (profile) {
    await auth.updateNamedToken(rec.id, { profile });
  }
  await sync();

  const base = baseUrl();
  const toCopy =
    kindPick.tokenKind === "url" && base
      ? appendTokenToMcpUrl(profile ? profileUrl(base, profile) : base, rec.token)
      : rec.token;
  await vscode.env.clipboard.writeText(toCopy);
  vscode.window.showInformationMessage(
    `Created "${rec.name}" (${SCOPE_LABEL[scope]}) and copied ${kindPick.tokenKind === "url" && base ? "its URL" : "the token"} to the clipboard.`,
  );
}

async function manageOne(
  auth: AuthenticationManager,
  t: NamedAuthTokenSummary,
  baseUrl: () => string | undefined,
  sync: () => Promise<void>,
): Promise<void> {
  type Act = vscode.QuickPickItem & { id: string };
  const acts: Act[] = [];
  if (!t.isOAuthGrant) {
    acts.push({ label: "$(copy) Copy token", id: "copyToken" });
    if (baseUrl()) {
      acts.push({ label: "$(link) Copy connector URL with this token", id: "copyUrl" });
    }
    acts.push(
      { label: "$(shield) Change access level…", description: SCOPE_LABEL[t.scope], id: "scope" },
      {
        label: "$(symbol-misc) Change tool set…",
        description: t.profile ?? "automatic",
        id: "profile",
      },
      { label: "$(clock) Change expiry…", id: "expiry" },
      { label: "$(edit) Rename…", id: "rename" },
    );
  }
  acts.push({ label: "$(trash) Revoke", id: "revoke" });

  const act = await vscode.window.showQuickPick(acts, {
    title: t.name,
    placeHolder: "Choose an action",
  });
  if (!act) {
    return;
  }
  switch (act.id) {
    case "copyToken": {
      const value = await auth.getNamedTokenValue(t.id);
      if (value) {
        await vscode.env.clipboard.writeText(value);
        vscode.window.showInformationMessage(`Token for "${t.name}" copied.`);
      }
      break;
    }
    case "copyUrl": {
      const value = await auth.getNamedTokenValue(t.id);
      const base = baseUrl();
      if (value && base) {
        const url = appendTokenToMcpUrl(t.profile ? profileUrl(base, t.profile) : base, value);
        await vscode.env.clipboard.writeText(url);
        vscode.window.showInformationMessage(`URL for "${t.name}" copied. Keep it private.`);
      }
      break;
    }
    case "scope": {
      const scope = await pickScope("New access level");
      if (scope) {
        await auth.updateNamedToken(t.id, { scope });
        await sync();
      }
      break;
    }
    case "profile": {
      const profile = await pickProfile();
      if (profile !== undefined) {
        await auth.updateNamedToken(t.id, { profile });
        await sync();
      }
      break;
    }
    case "expiry": {
      const expiry = await pickExpiry();
      if (expiry) {
        await auth.updateNamedToken(t.id, { expiresAt: expiry.iso ?? null });
        await sync();
      }
      break;
    }
    case "rename": {
      const name = await vscode.window.showInputBox({ value: t.name, prompt: "New name" });
      if (name?.trim()) {
        await auth.updateNamedToken(t.id, { name });
        await sync();
      }
      break;
    }
    case "revoke": {
      const ok = await vscode.window.showWarningMessage(
        `Revoke "${t.name}"? Any client using it is disconnected immediately.`,
        { modal: true },
        "Revoke",
      );
      if (ok === "Revoke") {
        await auth.revokeNamedToken(t.id);
        await sync();
        vscode.window.showInformationMessage(`Revoked "${t.name}".`);
      }
      break;
    }
  }
}
