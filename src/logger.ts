import type * as vscode from "vscode";

export interface OutputChannelLike {
  appendLine(value: string): void;
  show(preserveFocus?: boolean): void;
  dispose(): void;
}

export class Logger {
  private readonly channel: OutputChannelLike;

  constructor(nameOrChannel: string | OutputChannelLike) {
    if (typeof nameOrChannel === "string") {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const vscodeApi = require("vscode") as typeof vscode;
      this.channel = vscodeApi.window.createOutputChannel(nameOrChannel);
    } else {
      this.channel = nameOrChannel;
    }
  }

  info(message: string): void {
    this.channel.appendLine(message);
  }

  warn(message: string): void {
    this.channel.appendLine(`WARN: ${message}`);
  }

  debug(message: string): void {
    this.channel.appendLine(`DEBUG: ${message}`);
  }

  error(message: string): void {
    this.channel.appendLine(`ERROR: ${message}`);
  }

  show(preserveFocus = true): void {
    this.channel.show(preserveFocus);
  }

  dispose(): void {
    this.channel.dispose();
  }
}
