import { email, required } from "../validate.js";

export function validateBilling(input) {
  return [required(input.cardholder, "Cardholder"), email(input.receiptEmail)].filter((message) => message !== null);
}
