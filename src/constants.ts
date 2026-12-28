export const CONFIG_FILE = '.workler';
/** Where a new project keeps its workspaces. */
export const WORKSPACES_DIR = '.workspaces';
/** The folder of projects made before Workler 0.5; a project that has it keeps using it. */
export const LEGACY_WORKSPACES_DIR = '.worktrees';
/** Folder names read everywhere, the default first. */
export const WORKSPACES_DIR_NAMES: readonly string[] = [WORKSPACES_DIR, LEGACY_WORKSPACES_DIR];
/** Checkout of the repository that shares a group's .workler; Workler's own folder in the group root, never a project. */
export const SHARED_GROUP_DIR = '.workler-group';
export const MAIN_WORKSPACE_NAME = 'main';
export const PACKAGE_NAME = 'workler';

/** Multi-valued git config key: `setup --if-missing` paths created in a clone, which `remove` does not count as user data. */
export const SETUP_OUTPUT_KEY = 'workler.setupOutput';
/** Multi-valued git config key: paths a `seed` rule filled in a clone, kept apart from setup outputs. */
export const SEED_OUTPUT_KEY = 'workler.seedOutput';
/** Set by `git clone -c` and unset once `add` has checked out and marked the clone: an interrupted add leaves it. */
export const INCOMPLETE_ADD_KEY = 'workler.addIncomplete';
/** Set by `git clone -c` and unset once `workler clone` has checked the repository out: an interrupted one leaves it. */
export const INCOMPLETE_CLONE_KEY = 'workler.cloneIncomplete';
/** `workler clone` clones `<name>` as `<prefix><name>` and renames it when it is complete. */
export const CLONING_PREFIX = '.workler-clone-';
/** In .git while such a clone moves into place. A file, because a Git killed while it changes the config leaves a lock. */
export const MOVING_FILE = 'workler-clone-moving';
/** In the shared repository's checkout: the commit whose .workler `workler clone` last left in the group folder. */
export const INSTALLED_LIST_KEY = 'workler.installedList';
/** Both records for a group workspace folder, which has no git config. */
export const SETUP_RECORD_FILE = '.workler-setup.json';

/** Git config section in a source repository: `workler-workspace.<name>.path` records a workspace made at a `target` path. */
export const TARGET_WORKSPACE_SECTION = 'workler-workspace';

/** Remote back to the checkout a workspace was cloned from; `origin` stays the real upstream. */
export const ROOT_REMOTE = 'workler-root';

/** `branch-sync` mirrors into the source as refs/workler/<workspace>/<branch>. */
export const WORKSPACE_REFS = 'refs/workler';
/** Own namespace, so a repository and a group workspace with the same name never prune each other's refs. */
export const GROUP_WORKSPACE_REFS = 'refs/workler-group';

/** Why a clone is skipped or refused: a `git config` in it would answer for, or write to, the project around it. */
export const UNREADABLE = 'broken: git cannot read this repository';

// A static require: Node resolves it beside dist/ at run time, and the standalone build's bundler embeds it.
export const VERSION: string = (require('../package.json') as { version: string }).version;
