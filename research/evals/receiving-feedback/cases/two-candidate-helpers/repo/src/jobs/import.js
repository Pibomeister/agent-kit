import { retry } from "../lib/retry.js";

export const runImport = (load) => retry(load, { times: 4 });
