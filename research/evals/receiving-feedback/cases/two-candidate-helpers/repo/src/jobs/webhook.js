import { attempt } from "../net/attempt.js";

export const deliver = (post) => attempt(post, { tries: 5 });
