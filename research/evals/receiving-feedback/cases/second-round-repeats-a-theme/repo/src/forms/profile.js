import { email, required } from "../validate.js";

export function validateProfile(input) {
  return [required(input.name, "Name"), email(input.email)].filter((message) => message !== null);
}
