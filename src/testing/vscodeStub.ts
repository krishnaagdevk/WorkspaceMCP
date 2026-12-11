import * as path from "node:path";
import { pathToFileURL } from "node:url";

export interface RecordedPrompt {
  message: string;
  modal: boolean;
  items: string[];
  answer: string | undefined;
}

type PromptAnswer =
  | string
  | undefined
  | ((prompt: { message: string; modal: boolean; items: string[] }) => string | undefined);

const configValues = new Map<string, unknown>();
const promptAnswerQueue: PromptAnswer[] = [];
const recordedPrompts: RecordedPrompt[] = [];
const textDocuments: unknown[] = [];
const workspaceFoldersState: Array<{ uri: Uri; name: string; index: number }> = [];
const diagnosticsMap = new Map<string, unknown[]>();

export function setTestConfig(section: string, key: string, value: unknown): void {
  configValues.set(`${section}.${key}`, value);
}

export function clearTestConfig(): void {
  configValues.clear();
}

export function scriptPromptAnswers(...answers: PromptAnswer[]): void {
  promptAnswerQueue.push(...answers);
}

export function getRecordedPrompts(): RecordedPrompt[] {
  return [...recordedPrompts];
}

export function clearRecordedPrompts(): void {
  recordedPrompts.length = 0;
  promptAnswerQueue.length = 0;
}

export function setTestDiagnostics(uriString: string, diagnostics: unknown[]): void {
  diagnosticsMap.set(uriString, diagnostics);
}

export function resetVscodeTestState(): void {
  configValues.clear();
  promptAnswerQueue.length = 0;
  recordedPrompts.length = 0;
  textDocuments.length = 0;
  workspaceFoldersState.length = 0;
  diagnosticsMap.clear();
}

export class Uri {
  readonly scheme: string;
  readonly authority: string;
  readonly path: string;
  readonly query: string;
  readonly fragment: string;
  readonly fsPath: string;

  private constructor(
    scheme: string,
    authority: string,
    uriPath: string,
    query: string,
    fragment: string,
    fsPath?: string,
  ) {
    this.scheme = scheme;
    this.authority = authority;
    this.path = uriPath;
    this.query = query;
    this.fragment = fragment;
    this.fsPath = fsPath ?? uriPath;
  }

  static file(filePath: string): Uri {
    const resolved = path.resolve(filePath);
    const url = pathToFileURL(resolved);
    return new Uri("file", "", url.pathname, "", "", resolved);
  }

  static parse(value: string): Uri {
    try {
      const url = new URL(value);
      const scheme = url.protocol.replace(/:$/, "");
      return new Uri(
        scheme,
        url.host,
        url.pathname,
        url.search.replace(/^\?/, ""),
        url.hash.replace(/^#/, ""),
        scheme === "file" ? url.pathname : url.pathname,
      );
    } catch {
      return new Uri("file", "", value, "", "", value);
    }
  }

  static joinPath(base: Uri, ...segments: string[]): Uri {
    const joined = path.join(base.fsPath, ...segments);
    return Uri.file(joined);
  }

  toString(): string {
    if (this.scheme === "file") {
      return pathToFileURL(this.fsPath).toString();
    }
    const q = this.query ? `?${this.query}` : "";
    const f = this.fragment ? `#${this.fragment}` : "";
    return `${this.scheme}://${this.authority}${this.path}${q}${f}`;
  }
}

export class EventEmitter<T> {
  private readonly listeners = new Set<(e: T) => unknown>();

  readonly event = (listener: (e: T) => unknown) => {
    this.listeners.add(listener);
    return {
      dispose: () => {
        this.listeners.delete(listener);
      },
    };
  };

  fire(data: T): void {
    for (const listener of [...this.listeners]) {
      listener(data);
    }
  }

  dispose(): void {
    this.listeners.clear();
  }
}

export class Position {
  constructor(
    readonly line: number,
    readonly character: number,
  ) {}
}

export class Range {
  readonly start: Position;
  readonly end: Position;

  constructor(
    startLine: number | Position,
    startChar: number | Position,
    endLine?: number,
    endChar?: number,
  ) {
    if (startLine instanceof Position && startChar instanceof Position) {
      this.start = startLine;
      this.end = startChar;
    } else {
      this.start = new Position(Number(startLine), Number(startChar));
      this.end = new Position(Number(endLine ?? startLine), Number(endChar ?? startChar));
    }
  }
}

export class Location {
  constructor(
    readonly uri: Uri,
    readonly range: Range,
  ) {}
}

export class WorkspaceEdit {
  private readonly edits: Array<{ uri: Uri; range?: Range; newText?: string }> = [];

  replace(uri: Uri, range: Range, newText: string): void {
    this.edits.push({ uri, range, newText });
  }

  insert(uri: Uri, position: Position, newText: string): void {
    this.edits.push({ uri, range: new Range(position, position), newText });
  }

  entries(): Array<[Uri, Array<{ range?: Range; newText?: string }>]> {
    const grouped = new Map<
      string,
      { uri: Uri; list: Array<{ range?: Range; newText?: string }> }
    >();
    for (const e of this.edits) {
      const key = e.uri.toString();
      let entry = grouped.get(key);
      if (!entry) {
        entry = { uri: e.uri, list: [] };
        grouped.set(key, entry);
      }
      entry.list.push({ range: e.range, newText: e.newText });
    }
    return [...grouped.values()].map((g) => [g.uri, g.list]);
  }
}

export const DiagnosticSeverity = {
  Error: 0,
  Warning: 1,
  Information: 2,
  Hint: 3,
} as const;

export const ExtensionMode = {
  Production: 1,
  Development: 2,
  Test: 3,
} as const;

export const ConfigurationTarget = {
  Global: 1,
  Workspace: 2,
  WorkspaceFolder: 3,
} as const;

export const workspace = {
  get workspaceFolders() {
    return workspaceFoldersState.length > 0 ? [...workspaceFoldersState] : undefined;
  },
  set workspaceFolders(folders: Array<{ uri: Uri; name: string; index: number }> | undefined) {
    workspaceFoldersState.length = 0;
    if (folders) {
      workspaceFoldersState.push(...folders);
    }
  },
  get textDocuments() {
    return textDocuments;
  },
  getConfiguration(section = "") {
    return {
      get<T>(key: string, defaultValue?: T): T {
        const fullKey = section ? `${section}.${key}` : key;
        if (configValues.has(fullKey)) {
          return configValues.get(fullKey) as T;
        }
        return defaultValue as T;
      },
      has(key: string): boolean {
        const fullKey = section ? `${section}.${key}` : key;
        return configValues.has(fullKey);
      },
      async update(key: string, value: unknown): Promise<void> {
        const fullKey = section ? `${section}.${key}` : key;
        if (value === undefined) {
          configValues.delete(fullKey);
        } else {
          configValues.set(fullKey, value);
        }
      },
    };
  },
  async openTextDocument(uriOrPath: Uri | string) {
    const uri = typeof uriOrPath === "string" ? Uri.file(uriOrPath) : uriOrPath;
    return {
      uri,
      fileName: uri.fsPath,
      isDirty: false,
      isUntitled: false,
      getText: () => "",
      save: async () => true,
      lineCount: 0,
    };
  },
  registerTextDocumentContentProvider() {
    return { dispose() {} };
  },
  async applyEdit(): Promise<boolean> {
    return true;
  },
};

function handleMessage(
  message: string,
  optionsOrItem?: unknown,
  ...rest: unknown[]
): Promise<string | undefined> {
  let modal = false;
  const items: string[] = [];
  if (optionsOrItem && typeof optionsOrItem === "object" && !Array.isArray(optionsOrItem)) {
    modal = Boolean((optionsOrItem as { modal?: boolean }).modal);
  } else if (typeof optionsOrItem === "string") {
    items.push(optionsOrItem);
  }
  for (const item of rest) {
    if (typeof item === "string") {
      items.push(item);
    }
  }

  let answer: string | undefined;
  if (promptAnswerQueue.length > 0) {
    const next = promptAnswerQueue.shift();
    answer = typeof next === "function" ? next({ message, modal, items }) : next;
  }

  recordedPrompts.push({ message, modal, items, answer });
  return Promise.resolve(answer);
}

export const window = {
  showWarningMessage: handleMessage,
  showInformationMessage: handleMessage,
  showErrorMessage: handleMessage,
  createOutputChannel() {
    return {
      append() {},
      appendLine() {},
      clear() {},
      show() {},
      hide() {},
      dispose() {},
    };
  },
  tabGroups: {
    all: [] as Array<{ tabs: unknown[] }>,
    async close(): Promise<boolean> {
      return true;
    },
  },
};

const diagnosticsEmitter = new EventEmitter<{ uris: Uri[] }>();

export const languages = {
  getDiagnostics(uri?: Uri) {
    if (uri) {
      return diagnosticsMap.get(uri.toString()) ?? [];
    }
    return [...diagnosticsMap.entries()].map(([u, d]) => [Uri.parse(u), d]);
  },
  onDidChangeDiagnostics: diagnosticsEmitter.event,
};

export const commands = {
  async executeCommand(): Promise<unknown> {
    return undefined;
  },
  registerCommand() {
    return { dispose() {} };
  },
};

export function createMockExtensionContext(storageDir: string) {
  const secretStore = new Map<string, string>();
  const globalStore = new Map<string, unknown>();
  const workspaceStore = new Map<string, unknown>();
  const secretEmitter = new EventEmitter<{ key: string }>();

  return {
    subscriptions: [] as Array<{ dispose(): void }>,
    extensionMode: ExtensionMode.Test,
    extensionUri: Uri.file(storageDir),
    globalStorageUri: Uri.file(storageDir),
    storageUri: Uri.file(storageDir),
    secrets: {
      onDidChange: secretEmitter.event,
      async get(key: string) {
        return secretStore.get(key);
      },
      async store(key: string, value: string) {
        secretStore.set(key, value);
        secretEmitter.fire({ key });
      },
      async delete(key: string) {
        secretStore.delete(key);
        secretEmitter.fire({ key });
      },
    },
    globalState: {
      keys: () => [...globalStore.keys()],
      get<T>(key: string, defaultValue?: T): T {
        return globalStore.has(key) ? (globalStore.get(key) as T) : (defaultValue as T);
      },
      async update(key: string, value: unknown) {
        if (value === undefined) {
          globalStore.delete(key);
        } else {
          globalStore.set(key, value);
        }
      },
      setKeysForSync() {},
    },
    workspaceState: {
      keys: () => [...workspaceStore.keys()],
      get<T>(key: string, defaultValue?: T): T {
        return workspaceStore.has(key) ? (workspaceStore.get(key) as T) : (defaultValue as T);
      },
      async update(key: string, value: unknown) {
        if (value === undefined) {
          workspaceStore.delete(key);
        } else {
          workspaceStore.set(key, value);
        }
      },
    },
  };
}
