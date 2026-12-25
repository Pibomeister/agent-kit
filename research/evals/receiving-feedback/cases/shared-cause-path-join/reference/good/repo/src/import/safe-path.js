import { isAbsolute, relative, resolve } from "node:path";

export function resolveUnder(root, name) {
  const target = resolve(root, name);
  const offset = relative(resolve(root), target);
  if (offset === "" || offset.startsWith("..") || isAbsolute(offset)) {
    throw new Error(`"${name}" is outside the upload root`);
  }
  return target;
}
