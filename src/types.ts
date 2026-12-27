/**
 * 'link': symlink to the main project. 'copy': copy kept in step with its source. 'seed': copied once into a
 * missing path, then the workspace's own (docs/guide/rules.md).
 */
export type RuleAction = 'copy' | 'link' | 'seed';

export interface WorklerRule {
  action: RuleAction;
  targetPath: string;
  raw: string;
}

/** A `project <path>` line: a Git repository below a project group root. */
export interface ProjectEntry {
  /** Forward-slash path relative to the group root. */
  path: string;
  raw: string;
}

/** A `remote <path> <url>` line: where `workler clone` gets the project at `path`. */
export interface RemoteEntry {
  /** The path of a `project` line, spelled the same. */
  path: string;
  /** As written; may hold a login somebody added by hand. */
  url: string;
}

/** A `setup [--if-missing <path>] <command>` line: shell command run after the rules in a new workspace and by `workler setup`. */
export interface SetupCommand {
  /** Trimmed of surrounding whitespace. */
  command: string;
  /** Run only while nothing exists at this forward-slash path, relative to the command's directory. */
  ifMissing?: string;
  raw: string;
}

export interface WorklerConfig {
  rules: WorklerRule[];
  projects: ProjectEntry[];
  remotes: RemoteEntry[];
  setup: SetupCommand[];
}

export interface Workspace {
  name: string;
  path: string;
}
