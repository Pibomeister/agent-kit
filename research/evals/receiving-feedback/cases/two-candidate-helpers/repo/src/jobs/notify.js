import { attempt } from "../net/attempt.js";

export const sendNotice = (post) => attempt(post);
