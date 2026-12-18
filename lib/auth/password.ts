import { genSalt, hash, compare } from "bcryptjs";

/** Same cost GoTrue uses (`bcrypt.DefaultCost` in golang.org/x/crypto/bcrypt). */
export const BCRYPT_COST = 10;

export async function hashPassword(password: string) {
  const salt = (await genSalt(BCRYPT_COST)).replace(/^\$2b\$/, "$2a$");
  return hash(password, salt);
}

export async function verifyPassword(data: { password: string; hash: string }) {
  return compare(data.password, data.hash);
}
