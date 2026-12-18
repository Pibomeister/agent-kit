/**
 * Client lanes: repositories whose prompts the correction capture leaves out entirely. A prompt in
 * one records nothing, not even a fingerprint. The names come from `LearnConfig.clientLanes`.
 *
 * A lane matches a repository's directory name, its project name, or a path segment of one of its
 * remotes, which is the owner and repository name on a forge. It matches a whole word or a run of
 * words, so `regulis` matches `Regulis`, `regulis-api` and an owner `regulis-org`, and does
 * not match `regulisation`.
 */
import { basename } from "node:path";
import { run } from "../core/proc.ts";

function words(name: string): string[] {
  return name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== "");
}

/** Whether `lane` names `name`: the lane's words appear in it, in order and next to each other. */
export function laneMatches(lane: string, name: string): boolean {
  const want = words(lane);
  const have = words(name);
  if (want.length === 0) return false;
  for (let at = 0; at + want.length <= have.length; at += 1) {
    if (want.every((word, offset) => have[at + offset] === word)) return true;
  }
  return false;
}

/** The path segments of a remote URL after its host: owner and repository on a forge, every directory for a local path. */
export function remoteNames(url: string): string[] {
  const trimmed = url.trim().replace(/\.git\/?$/, "");
  const scheme = /^[a-z][a-z0-9+.-]*:\/\/[^/]*(\/.*)?$/i.exec(trimmed);
  const scp = scheme === null ? /^(?:[^/@:]+@)?[^/:]+:(.*)$/.exec(trimmed) : null;
  const path = scheme !== null ? (scheme[1] ?? "") : scp !== null ? (scp[1] ?? "") : trimmed;
  return path.split(/[\\/]/).filter((segment) => segment !== "");
}

/** The remote URLs of the repository at `root`; empty when git cannot say. */
function remoteUrls(root: string): string[] {
  const result = run(["git", "-C", root, "config", "--get-regexp", "^remote\\..*\\.url$"], { timeoutMs: 10_000 });
  if (result.code !== 0) return [];
  return result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.includes(" "))
    .map((line) => line.slice(line.indexOf(" ") + 1).trim());
}

/** The client lane the repository at `root` belongs to, or null. Reads git only when no local name matches. */
export function clientLaneOf(lanes: readonly string[], root: string, project: string | null): string | null {
  if (lanes.length === 0) return null;
  const local = [basename(root), ...(project === null ? [] : [project])];
  const named = lanes.find((lane) => local.some((name) => laneMatches(lane, name)));
  if (named !== undefined) return named;
  const remote = remoteUrls(root).flatMap(remoteNames);
  return lanes.find((lane) => remote.some((name) => laneMatches(lane, name))) ?? null;
}
