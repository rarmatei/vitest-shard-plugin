// @ts-check
const { createNodesFromFiles } = require('@nx/devkit');
const { createHash } = require('node:crypto');
const { existsSync, readdirSync, readFileSync } = require('node:fs');
const { basename, dirname, join, matchesGlob } = require('node:path');

/**
 * @typedef {object} ProjectOverride
 * @property {number} [shards]
 * @property {number} [filesPerShard]
 * @property {string[][]} [groups]
 * @property {Record<string, unknown>} [targetConfig]
 *
 * @typedef {object} VitestShardPluginOptions
 * @property {string} [configFile]
 * @property {string} [targetName]
 * @property {string[]} [testFiles]
 * @property {string[]} [excludeFiles]
 * @property {number} [filesPerShard]
 * @property {number} [maxShards]
 * @property {'hash' | 'even'} [distribution]
 * @property {Record<string, number | ProjectOverride>} [projects]
 * @property {string} [command]
 * @property {Record<string, unknown>} [targetConfig]
 */

const DEFAULTS = {
  configFile: '**/vitest.config.{ts,mts,cts,js,mjs,cjs}',
  targetName: 'test-shards',
  testFiles: ['**/*.{test,spec}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'],
  excludeFiles: [],
  filesPerShard: 20,
  maxShards: 20,
  distribution: 'hash',
  command: 'vitest run',
};

const SKIPPED_DIRECTORIES = new Set(['node_modules', 'dist', '.git', '.nx']);

/** @type {import('@nx/devkit').CreateNodesV2<VitestShardPluginOptions>} */
const createNodesV2 = [
  '**/*vitest*.{ts,mts,cts,js,mjs,cjs}',
  (configFiles, options, context) => {
    const opts = { ...DEFAULTS, ...options };
    const matching = configFiles.filter((file) =>
      matchesGlob(file, opts.configFile)
    );
    return createNodesFromFiles(
      (configFile) => createProjectNodes(configFile, opts, context),
      matching,
      options,
      context
    );
  },
];

/**
 * @param {string} configFile
 * @param {typeof DEFAULTS & VitestShardPluginOptions} opts
 * @param {import('@nx/devkit').CreateNodesContextV2} context
 */
function createProjectNodes(configFile, opts, context) {
  const projectRoot = dirname(configFile);
  const absoluteRoot = join(context.workspaceRoot, projectRoot);
  const projectName = readProjectName(absoluteRoot);
  if (!projectName) {
    return {};
  }

  const files = listFiles(absoluteRoot)
    .filter(
      (file) =>
        opts.testFiles.some((pattern) => matchesGlob(file, pattern)) &&
        !opts.excludeFiles.some((pattern) => matchesGlob(file, pattern))
    )
    .sort();
  if (files.length === 0) {
    return {};
  }

  const projectOverride =
    opts.projects?.[projectName] ?? opts.projects?.[projectRoot];
  const groups =
    (typeof projectOverride === 'object' && projectOverride.groups) || [];
  const shardCount = resolveShardCount(
    opts,
    projectName,
    projectRoot,
    files.length,
    groups.length
  );
  /** @type {Record<string, any>} */
  const projectTargetConfig =
    (typeof projectOverride === 'object' && projectOverride.targetConfig) || {};
  const baseCommand =`${opts.command} --config ${basename(configFile)}`;
  const shared = {
    cache: true,
    inputs: ['default', '^default', { externalDependencies: ['vitest'] }],
    ...opts.targetConfig,
    ...projectTargetConfig,
    options: {
      cwd: projectRoot,
      ...(opts.targetConfig?.options ?? {}),
      ...(projectTargetConfig.options ?? {}),
    },
  };

  /** @type {Record<string, import('@nx/devkit').TargetConfiguration>} */
  const targets = {};

  if (shardCount === 1) {
    targets[opts.targetName] = {
      ...shared,
      command: baseCommand,
      metadata: {
        technologies: ['vitest'],
        description: `Run all ${files.length} test files in one process`,
      },
    };
    return { projects: { [projectRoot]: { targets } } };
  }

  const shardTargetNames = [];
  assignToShards(files, shardCount, opts.distribution, groups).forEach((shardFiles, index) => {
    if (shardFiles.length === 0) {
      return;
    }
    const name = `${opts.targetName}--shard-${index + 1}-of-${shardCount}`;
    shardTargetNames.push(name);
    targets[name] = {
      ...shared,
      command: `${baseCommand} ${shardFiles.join(' ')}`,
      metadata: {
        technologies: ['vitest'],
        description: `Run shard ${index + 1} of ${shardCount} (${shardFiles.length} test files)`,
      },
    };
  });

  targets[opts.targetName] = {
    executor: 'nx:noop',
    cache: true,
    dependsOn: shardTargetNames.map((target) => ({
      target,
      params: 'forward',
    })),
    metadata: {
      technologies: ['vitest'],
      description: `Run all ${shardTargetNames.length} shards`,
    },
  };

  return {
    projects: {
      [projectRoot]: {
        targets,
        metadata: {
          targetGroups: {
            [opts.targetName]: [opts.targetName, ...shardTargetNames],
          },
        },
      },
    },
  };
}

/**
 * @param {string} absoluteRoot
 * @param {string} [relativeDir]
 * @returns {string[]}
 */
function listFiles(absoluteRoot, relativeDir = '') {
  const files = [];
  for (const entry of readdirSync(join(absoluteRoot, relativeDir), {
    withFileTypes: true,
  })) {
    const relativePath = relativeDir
      ? `${relativeDir}/${entry.name}`
      : entry.name;
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRECTORIES.has(entry.name)) {
        files.push(...listFiles(absoluteRoot, relativePath));
      }
    } else {
      files.push(relativePath);
    }
  }
  return files;
}

/** @param {string} absoluteRoot */
function readProjectName(absoluteRoot) {
  for (const file of ['project.json', 'package.json']) {
    const path = join(absoluteRoot, file);
    if (existsSync(path)) {
      const name = JSON.parse(readFileSync(path, 'utf8')).name;
      if (name) {
        return name;
      }
    }
  }
  return undefined;
}

/**
 * @param {typeof DEFAULTS & VitestShardPluginOptions} opts
 * @param {string} projectName
 * @param {string} projectRoot
 * @param {number} fileCount
 * @param {number} groupCount
 */
function resolveShardCount(opts, projectName, projectRoot, fileCount, groupCount) {
  const raw = opts.projects?.[projectName] ?? opts.projects?.[projectRoot];
  const override = typeof raw === 'number' ? { shards: raw } : (raw ?? {});
  const wanted =
    override.shards ??
    Math.min(
      opts.maxShards,
      Math.ceil(fileCount / (override.filesPerShard ?? opts.filesPerShard))
    );
  return Math.max(1, groupCount + 1, Math.min(wanted, fileCount));
}

/**
 * With 'hash', a file's shard depends only on its own path, so adding or
 * removing a test file leaves every other shard's file list (and cache key)
 * unchanged. With 'even', shards get equal file counts but one added file
 * moves files in several shards.
 *
 * @param {string[]} files
 * @param {number} shardCount
 * @param {string} distribution
 * @param {string[][]} groups
 */
function assignToShards(files, shardCount, distribution, groups) {
  /** @type {string[][]} */
  const shards = Array.from({ length: shardCount }, () => []);
  const rest = files.filter((file) => {
    const group = groups.findIndex((patterns) =>
      patterns.some((pattern) => matchesGlob(file, pattern))
    );
    if (group === -1) {
      return true;
    }
    shards[group].push(file);
    return false;
  });
  const restShards = shardCount - groups.length;
  rest.forEach((file, index) => {
    const shard =
      distribution === 'even'
        ? index % restShards
        : createHash('sha1').update(file).digest().readUInt32BE(0) % restShards;
    shards[groups.length + shard].push(file);
  });
  return shards;
}

module.exports = { createNodesV2, createNodes: createNodesV2 };
