// Owner level: cost and profit are for owners only. Admins are ADMIN_EMAILS; owners are the subset in
// OWNER_EMAILS. An unset OWNER_EMAILS means every admin is an owner (a one-person business needs no setup).
//   node scripts/test-local.mjs admin-roles
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isAllowedAdmin, isOwner } from "../src/lib/admin/auth.ts";

let failed = 0;
const check = (name, ok) => {
  if (!ok) failed++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}`);
};
const withEnv = (admins, owners, fn) => {
  process.env.ADMIN_EMAILS = admins;
  if (owners == null) delete process.env.OWNER_EMAILS;
  else process.env.OWNER_EMAILS = owners;
  return fn();
};

withEnv("dad@x.test, son@x.test", "Dad@X.test", () => {
  check("a listed owner is an owner (case-insensitive)", isOwner("dad@x.test") === true);
  check("an admin who is not listed as owner is not an owner", isOwner("son@x.test") === false);
  check("that admin is still an admin", isAllowedAdmin("son@x.test") === true);
  check("a stranger is neither", isOwner("eve@x.test") === false && isAllowedAdmin("eve@x.test") === false);
  check("no email is never an owner", isOwner(null) === false && isOwner(undefined) === false);
});
withEnv("dad@x.test", "eve@x.test", () => {
  check("being in OWNER_EMAILS without being an admin grants nothing", isOwner("eve@x.test") === false);
});
withEnv("dad@x.test, son@x.test", null, () => {
  check("OWNER_EMAILS unset: every admin is an owner", isOwner("son@x.test") === true);
  check("OWNER_EMAILS unset: a stranger is still not an owner", isOwner("eve@x.test") === false);
});
withEnv("dad@x.test", "   ", () => {
  check("OWNER_EMAILS blank counts as unset", isOwner("dad@x.test") === true);
});
withEnv("", "dad@x.test", () => {
  check("no admins configured: nobody is an owner (fail closed)", isOwner("dad@x.test") === false);
});

// A layout does not protect the page inside it: Next.js draws both at once, and proxy.ts lets some calls through.
for (const area of ["admin", "portal"]) {
  const root = fileURLToPath(new URL(`../src/app/${area}/`, import.meta.url));
  const open = readdirSync(root, { recursive: true })
    .filter((f) => /(^|\/)page\.tsx$/.test(f))
    .filter((f) => {
      const code = readFileSync(root + f, "utf8");
      return !code.startsWith('"use client"') && !/await (requireAdmin|requireOwner|getAdminAccess|requireCustomer)\(|requireAdmin\(\),|requireCustomer\(\),/.test(code);
    });
  check(`every ${area} page checks the visitor itself${open.length ? `: not ${open.join(", ")}` : ""}`, open.length === 0);
}

console.log(failed ? `\n${failed} FAILED` : "\nALL PASS");
process.exitCode = failed ? 1 : 0;
