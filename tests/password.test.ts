import assert from "node:assert/strict";
import { test } from "node:test";

import { hashPassword, verifyPassword } from "@/lib/auth/password";

const GO_PASSWORD = "bcgs-go-check";
/** Produced by golang.org/x/crypto/bcrypt DefaultCost (10), prefix $2a$. */
const GO_HASH =
  "$2a$10$lWobrzhXmef1NR8G6K4bPeliPgFqm8K1UDbUpG4RdCAzHjF4mWDyS";

test("bcryptjs verifies a Go $2a$10$ hash", async () => {
  assert.match(GO_HASH, /^\$2a\$10\$/);
  assert.equal(GO_HASH.length, 60);
  assert.equal(
    await verifyPassword({ password: GO_PASSWORD, hash: GO_HASH }),
    true,
  );
  assert.equal(
    await verifyPassword({ password: "password", hash: GO_HASH }),
    false,
  );

  const goVector =
    "$2a$10$XajjQvNhvvRt5GSeFk1xFeyqRrsxkhBkUiQeg0dt.wU1qD4aFDcga";
  assert.equal(
    await verifyPassword({ password: "allmine", hash: goVector }),
    true,
  );
});

test("new hashes use cost 10 and verify", async () => {
  const hash = await hashPassword("another-password");
  assert.match(hash, /^\$2a\$10\$/);
  assert.equal(
    await verifyPassword({ password: "another-password", hash }),
    true,
  );
});
