import { expect, spyOn, test } from "bun:test";
import * as child from "node:child_process";
import * as fs from "node:fs";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { protectedCommand } from "../../src/lifecycle/protected-command.ts";
import { processScratch } from "../helpers/process-tmp.ts";

const realStat: typeof fs.statSync = fs.statSync.bind(fs);

function fixture() {
  const base = processScratch("ak-protected-probe-");
  const worker = join(base, "worker");
  const state = join(base, "state");
  const tree = join(base, "tree");
  const runtime = join(base, "runtime");
  mkdirSync(worker);
  mkdirSync(state, { mode: 0o700 });
  mkdirSync(tree);
  writeFileSync(join(tree, "ok.txt"), "ok\n");
  writeFileSync(runtime, "#!/bin/sh\nexit 0\n");
  chmodSync(runtime, 0o755);
  return { worker, state, tree, runtime };
}

let probeArgs: string[] = [];
let spawnStatus = 0;
let spawnStderr = "";

function isolationStat(path: fs.PathLike): fs.Stats;
function isolationStat(
  path: fs.PathLike,
  options?: fs.StatOptions & { bigint?: false; throwIfNoEntry?: true },
): fs.Stats;
function isolationStat(
  path: fs.PathLike,
  options: fs.StatOptions & { bigint: true; throwIfNoEntry?: true },
): fs.BigIntStats;
function isolationStat(
  path: fs.PathLike,
  options: fs.StatOptions & { bigint?: false; throwIfNoEntry: false },
): fs.Stats | undefined;
function isolationStat(
  path: fs.PathLike,
  options: fs.StatOptions & { bigint: true; throwIfNoEntry: false },
): fs.BigIntStats | undefined;
function isolationStat(
  path: fs.PathLike,
  options: fs.StatOptions & { throwIfNoEntry?: true },
): fs.Stats | fs.BigIntStats;
function isolationStat(path: fs.PathLike, options?: fs.StatOptions): fs.Stats | fs.BigIntStats | undefined;
function isolationStat(path: fs.PathLike, options?: fs.StatOptions) {
  return realStat(String(path) === "/usr/bin/bwrap" ? "/usr/bin/true" : path, options);
}

function utf8Result(): child.SpawnSyncReturns<string> {
  return {
    pid: 1,
    output: [null, "", spawnStderr],
    stdout: "",
    stderr: spawnStderr,
    status: spawnStatus,
    signal: null,
  };
}

function bufferResult(): child.SpawnSyncReturns<Buffer<ArrayBuffer>> {
  const stdout: Buffer<ArrayBuffer> = Buffer.from("");
  const stderr: Buffer<ArrayBuffer> = Buffer.from(spawnStderr);
  return { pid: 1, output: [null, stdout, stderr], stdout, stderr, status: spawnStatus, signal: null };
}

function isolationSpawn(command: string): child.SpawnSyncReturns<Buffer<ArrayBuffer>>;
function isolationSpawn(
  command: string,
  options: child.SpawnSyncOptionsWithStringEncoding,
): child.SpawnSyncReturns<string>;
function isolationSpawn(
  command: string,
  options: child.SpawnSyncOptionsWithBufferEncoding,
): child.SpawnSyncReturns<Buffer<ArrayBuffer>>;
function isolationSpawn(
  command: string,
  options?: child.SpawnSyncOptions,
): child.SpawnSyncReturns<string | Buffer<ArrayBuffer>>;
function isolationSpawn(command: string, args: readonly string[]): child.SpawnSyncReturns<Buffer<ArrayBuffer>>;
function isolationSpawn(
  command: string,
  args: readonly string[],
  options: child.SpawnSyncOptionsWithStringEncoding,
): child.SpawnSyncReturns<string>;
function isolationSpawn(
  command: string,
  args: readonly string[],
  options: child.SpawnSyncOptionsWithBufferEncoding,
): child.SpawnSyncReturns<Buffer<ArrayBuffer>>;
function isolationSpawn(
  command: string,
  args?: readonly string[] | child.SpawnSyncOptions,
  options?: child.SpawnSyncOptions,
): child.SpawnSyncReturns<string | Buffer<ArrayBuffer>> {
  void command;
  probeArgs = Array.isArray(args) ? args.map(String) : [];
  return options?.encoding === "utf8" ? utf8Result() : bufferResult();
}

// The probe drives Bubblewrap, which only a Linux host has.
test.skipIf(process.platform !== "linux")(
  "protectedCommand isolation probe binds and starts the configured runtime, and a bind miss is unavailable",
  () => {
    const { worker, state, tree, runtime } = fixture();
    probeArgs = [];
    spawnStatus = 0;
    spawnStderr = "";
    const stat = spyOn(fs, "statSync").mockImplementation(isolationStat);
    const spawn = spyOn(child, "spawnSync").mockImplementation(isolationSpawn);
    try {
      protectedCommand(state, worker, tree, [runtime, "-e", "0"]);
      const dash = probeArgs.lastIndexOf("--");
      expect(probeArgs.slice(dash - 3, dash)).toEqual(["--ro-bind", runtime, "/runtime"]);
      expect(probeArgs.slice(dash)).toEqual(["--", "/runtime"]);

      spawnStatus = 1;
      spawnStderr = `bwrap: Can't find source path ${runtime}: Permission denied\n`;
      expect(() => protectedCommand(state, worker, tree, [runtime, "-e", "0"])).toThrow(
        /protected command unavailable/,
      );

      spawnStderr = "Usage: bun\n";
      expect(() => protectedCommand(state, worker, tree, [runtime, "-e", "0"])).not.toThrow();
    } finally {
      spawn.mockRestore();
      stat.mockRestore();
    }
  },
);
