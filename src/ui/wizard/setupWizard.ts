import * as vscode from "vscode";
import type { ConnectionService } from "../../connectionService.js";
import {
  formatWizardSteps,
  sessionMatchesClient,
  usesOAuthSignIn,
  usesUrlToken,
} from "./wizardLogic.js";
import { WIZARD_CLIENTS, type WizardClientId, type WizardClientSpec } from "./wizardState.js";

const VERIFY_TIMEOUT_MS = 120_000;

function describeClient(spec: WizardClientSpec): string {
  const how = usesOAuthSignIn(spec)
    ? "browser sign-in"
    : usesUrlToken(spec)
      ? "personal URL"
      : "local config";
  return `${spec.defaultProfile} tools · ${how}`;
}

/** Guided "connect an AI client" flow: pick client, copy the right address/config, wait for it to connect. */
export async function runSetupWizard(service: ConnectionService): Promise<void> {
  if (!service.isRunning) {
    const start = await vscode.window.showInformationMessage(
      "WorkspaceMCP is not running yet. Start it to connect an AI client.",
      "Start WorkspaceMCP",
    );
    if (start !== "Start WorkspaceMCP") {
      return;
    }
    await service.start();
    if (!service.isRunning) {
      return;
    }
  }

  const picked = await vscode.window.showQuickPick(
    Object.values(WIZARD_CLIENTS).map((spec) => ({
      label: spec.label,
      description: describeClient(spec),
      id: spec.id,
    })),
    {
      title: "Connect an AI client (step 1 of 3)",
      placeHolder: "Which client do you want to connect?",
    },
  );
  if (!picked) {
    return;
  }
  const clientId: WizardClientId = picked.id;
  const spec = WIZARD_CLIENTS[clientId];

  const isPublic = service.getPanelState().connectionMode === "public";
  if (spec.defaultReachability === "public" && !isPublic) {
    const choice = await vscode.window.showWarningMessage(
      `${spec.label} runs in the cloud, so it needs a public HTTPS address. WorkspaceMCP is only reachable locally right now.`,
      "Set up ngrok",
      "Continue anyway",
    );
    if (choice === "Set up ngrok") {
      await vscode.commands.executeCommand("workspacemcp.configureNgrok");
      return;
    }
    if (choice !== "Continue anyway") {
      return;
    }
  }

  const localConfigClient = spec.id === "gemini-cli";
  const endpoint = await service.buildClientUrl({
    label: spec.label,
    profile: spec.defaultProfile,
    useUrlToken: usesUrlToken(spec) || spec.id === "other",
  });
  if (!endpoint) {
    vscode.window.showWarningMessage(
      "No connector address available yet. Start WorkspaceMCP first.",
    );
    return;
  }

  const copyPrimary = localConfigClient
    ? "Copy config"
    : usesUrlToken(spec)
      ? "Copy personal URL"
      : "Copy address";
  const copyToken = "Copy sign-in token";
  const verify = "I've added it — verify";
  const buttons = usesOAuthSignIn(spec) ? [copyPrimary, copyToken, verify] : [copyPrimary, verify];

  const doCopy = async (): Promise<void> => {
    if (localConfigClient) {
      await service.copyGeminiLowTokenConfig();
    } else {
      await vscode.env.clipboard.writeText(endpoint);
      vscode.window.showInformationMessage(`${spec.label}: address copied.`);
    }
  };
  await doCopy();

  const tokenNote = usesOAuthSignIn(spec)
    ? "\n\nWhen the sign-in page asks for the WorkspaceMCP token, use “Copy sign-in token” and paste it."
    : usesUrlToken(spec)
      ? "\n\nThe personal URL contains a secret. Keep it private; revoke it from the sidebar if it leaks."
      : "";
  const detail =
    formatWizardSteps(spec, localConfigClient ? "(copied config snippet)" : endpoint) + tokenNote;

  for (;;) {
    const choice = await vscode.window.showInformationMessage(
      `Connect ${spec.label} (step 2 of 3)`,
      { modal: true, detail },
      ...buttons,
    );
    if (choice === copyPrimary) {
      await doCopy();
    } else if (choice === copyToken) {
      await vscode.commands.executeCommand("workspacemcp.copyAuthToken");
    } else if (choice === verify) {
      break;
    } else {
      return;
    }
  }

  await verifyConnection(service, spec);
}

async function verifyConnection(service: ConnectionService, spec: WizardClientSpec): Promise<void> {
  const connected = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `Waiting for ${spec.label} to connect (step 3 of 3)…`,
      cancellable: true,
    },
    async (_progress, token) => {
      const deadline = Date.now() + VERIFY_TIMEOUT_MS;
      while (Date.now() < deadline && !token.isCancellationRequested) {
        const hit = service.getConnectedSessions().find((s) => sessionMatchesClient(spec.id, s));
        if (hit) {
          return hit;
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
      return undefined;
    },
  );

  if (connected) {
    const action = await vscode.window.showInformationMessage(
      `${spec.label} is connected${connected.clientName ? ` (${connected.clientName})` : ""}. Ask it to run start_session to begin.`,
      "Open Live Activity",
    );
    if (action) {
      await vscode.commands.executeCommand("workspacemcp.activityFeed.focus");
    }
    return;
  }
  const action = await vscode.window.showWarningMessage(
    `${spec.label} has not connected yet. Check the address, then try again or run the self-test.`,
    "Run self-test",
    "Try again",
  );
  if (action === "Run self-test") {
    await service.testConnection();
  } else if (action === "Try again") {
    await verifyConnection(service, spec);
  }
}
