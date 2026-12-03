# vitest-shard-plugin

An Nx plugin that splits a project's Vitest run into shards, so one long test task becomes several short ones that Nx can run in parallel and distribute across machines.

For each project with a Vitest config it creates:

- one target per shard, for example `test-shards--shard-3-of-8`, which runs `vitest run --config <config> <the files of that shard>`
- a parent target, `test-shards`, which runs all the shards of the project

Projects that need only one shard get a plain `test-shards` target that runs the whole suite, so the same target name works for every project.

It is a single file with no dependencies beyond `@nx/devkit`. Tested with Nx 24 and Vitest 5, in Node and browser mode.

## Install

1. Copy `vitest-shard-plugin.js` into your workspace, for example to `tools/vitest-shard-plugin.js`.
2. Register it in `nx.json`:

```json
{
  "plugins": [
    {
      "plugin": "./tools/vitest-shard-plugin.js",
      "options": {
        "targetName": "test-shards",
        "filesPerShard": 20
      }
    }
  ]
}
```

3. Check what it created:

```bash
npx nx show project my-lib
```

Requires Node 24 (or Node 22.20+). The plugin uses `path.matchesGlob`, which older Node 22 versions flag with an experimental warning.

## Use

Run the parent target instead of your current test target:

```bash
npx nx affected -t test-shards
npx nx run-many -t test-shards
npx nx run my-lib:test-shards
npx nx run my-lib:test-shards--shard-3-of-8
```

Your existing test targets are not changed, so you can switch back at any time.

## Choosing the number of shards

By default a project gets `ceil(test files / filesPerShard)` shards, capped at `maxShards`.

Set an exact number for the projects that matter in `projects`, keyed by project name or project root:

```json
{
  "plugin": "./tools/vitest-shard-plugin.js",
  "options": {
    "targetName": "test-shards",
    "filesPerShard": 20,
    "projects": {
      "checkout": 8,
      "libs/search": 4,
      "dashboard": { "filesPerShard": 10 },
      "tiny-lib": 1
    }
  }
}
```

A good starting point: take how long the project's tests run today on one machine, divide by the duration you want per shard (2 to 3 minutes works well), and use that as the shard count. A project that takes 20 minutes needs about 8 shards. Then look at the real durations and adjust.

Every shard starts its own Vitest process, so it pays the startup cost again. Shards much shorter than a minute usually cost more than they save.

## Several targets (unit tests and component tests)

Register the plugin once per kind of test. Each registration has its own Vitest config pattern, target name, file patterns and shard counts:

```json
{
  "plugins": [
    {
      "plugin": "./tools/vitest-shard-plugin.js",
      "options": {
        "targetName": "unit-shards",
        "configFile": "**/vitest.config.ts",
        "testFiles": ["**/*.spec.ts"],
        "excludeFiles": ["**/*.component.spec.ts"],
        "filesPerShard": 40
      }
    },
    {
      "plugin": "./tools/vitest-shard-plugin.js",
      "options": {
        "targetName": "component-shards",
        "configFile": "**/vitest.component.config.ts",
        "testFiles": ["**/*.component.spec.ts"],
        "filesPerShard": 10,
        "projects": {
          "checkout": 8,
          "dashboard": 5
        }
      }
    }
  ]
}
```

```bash
npx nx affected -t unit-shards,component-shards
```

To limit a registration to some projects, use Nx's own `include` / `exclude` next to `options`:

```json
{
  "plugin": "./tools/vitest-shard-plugin.js",
  "include": ["libs/**/*"],
  "options": { "targetName": "test-shards" }
}
```

## Options

| Option | Default | What it does |
|---|---|---|
| `targetName` | `test-shards` | Name of the parent target. Shards are named `<targetName>--shard-<i>-of-<n>` |
| `configFile` | `**/vitest.config.{ts,mts,cts,js,mjs,cjs}` | Glob, from the workspace root, for the Vitest config files to use. The file name must contain `vitest`. The folder of the config is the project root |
| `testFiles` | `**/*.{test,spec}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}` | Globs, from the project root, for the test files to split. Keep them in line with `include` in your Vitest config |
| `excludeFiles` | `[]` | Globs, from the project root, for files to leave out. `node_modules`, `dist`, `.git` and `.nx` are always skipped |
| `filesPerShard` | `20` | Test files per shard, used to work out the shard count |
| `maxShards` | `20` | Upper limit for the computed shard count. An explicit count in `projects` is not capped |
| `projects` | `{}` | Per-project settings, keyed by project name or root. A number is the shard count; an object takes `shards`, `filesPerShard`, `groups` and `targetConfig` |
| `distribution` | `hash` | How files are assigned to shards, see below |
| `command` | `vitest run` | Command to run. `--config <file>` and the shard's files are appended. Change it to add flags, for example `vitest run --reporter=dot` |
| `targetConfig` | `{}` | Extra target configuration merged into every shard target: `inputs`, `outputs`, `dependsOn`, `options.env` and so on |

By default shard targets are cacheable with inputs `["default", "^default", { "externalDependencies": ["vitest"] }]`. To match the inputs and dependencies of your existing test target, pass them through `targetConfig`:

```json
{
  "targetName": "test-shards",
  "targetConfig": {
    "inputs": ["default", "^production", "{workspaceRoot}/vitest.shared.ts"],
    "dependsOn": ["^build"],
    "options": { "env": { "CI": "true" } }
  }
}
```

## Different settings per project or per shard

`targetConfig` at the top level applies to every shard target of every project. A project can replace parts of it in `projects`:

```json
{
  "targetName": "test-shards",
  "targetConfig": {
    "inputs": ["default", "^production"],
    "dependsOn": ["^build"]
  },
  "projects": {
    "checkout": {
      "shards": 8,
      "targetConfig": {
        "inputs": ["default", "^production", "{workspaceRoot}/libs/fixtures/**/*"]
      }
    }
  }
}
```

To give one shard its own inputs or outputs, declare that shard target in the project's `project.json`. Nx merges it over what the plugin created, so the command stays and only the keys you set change:

```json
{
  "name": "checkout",
  "targets": {
    "test-shards--shard-3-of-8": {
      "inputs": [
        "{projectRoot}/src/cart/**/*",
        "{projectRoot}/vitest.config.ts",
        { "externalDependencies": ["vitest"] }
      ],
      "outputs": ["{projectRoot}/coverage/shard-3"]
    }
  }
}
```

Use the `hash` distribution when shards have their own inputs: a shard keeps its files when other test files are added, so its inputs stay correct.

Do not put `dependsOn` for these targets in `targetDefaults`. A `targetDefaults` entry that matches the parent target replaces its list of shards, and the parent then runs nothing. Use `targetConfig`, which is applied only to the targets that run tests.

## How files are assigned to shards

- `hash` (default): a file's shard is decided by a hash of its path. Adding or removing a test file changes only the shard that file belongs to, so the other shards keep their file list and their cache entries. Shards can differ in size, and with few files a shard number can be missing because no file landed in it.
- `even`: files are dealt out in alphabetical order, so every shard has the same number of files. Adding one file moves files in several shards.

Changing a project's shard count reassigns its files in both modes.

Files are split by count, not by duration. If one shard is much slower than the rest, raise the shard count for that project, or move its slow files into a group.

## Groups: give slow files their own shard

`groups` lists files that get a shard to themselves. Each entry is one shard, and holds paths or globs relative to the project root. The groups take the first shards; every other file is spread over the remaining shards as usual:

```json
"projects": {
  "explore-v2": {
    "shards": 12,
    "groups": [
      ["src/query-builder/query-builder.test.ts"],
      ["src/charts/heatmap.test.ts", "src/charts/histogram.test.ts"]
    ]
  }
}
```

Here shard 1 runs only the query builder test, shard 2 the two chart tests, and shards 3 to 12 the rest. `shards` counts the groups, and is raised to one more than the number of groups when lower. A file that matches several groups goes to the first. A glob also picks up new test files that match it later, so list exact paths to keep a group's file list fixed.
