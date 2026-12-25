import { retry } from "../lib/retry.js";

export const runReport = (build) => retry(build);
