import { randomInt } from 'node:crypto';
import { z } from 'zod';

const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
const codeLength = 5;

export type CodeGenerator = () => string;

export const confirmationCodeSchema = z.string().length(codeLength).regex(/^[a-z0-9]+$/);
export const lookupCodeSchema = z.string().length(codeLength).regex(/^[a-zA-Z0-9]+$/)
  .transform((code) => code.toLowerCase());

export function generateConfirmationCode(): string {
  let code = '';
  for (let index = 0; index < codeLength; index += 1) {
    code += alphabet.charAt(randomInt(alphabet.length));
  }
  return code;
}
