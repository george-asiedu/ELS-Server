/**
 * Encrypts the personal fields of rows written before field encryption (or
 * with an older key), and fills Profile.phoneHash.
 *
 *   npm run encrypt:fields            encrypt (development)
 *   npm run encrypt:fields -- --check only count what still needs it
 *   node dist/scripts/encryptFields.js [--check]   on the server
 *
 * Safe to run any number of times and while the app is running: a row is only
 * touched when one of its fields is still plain text or uses an old key.
 * Take a backup first.
 */
import { PrismaClient } from "../generated/prisma-client/client";
import { env } from "../config/env.config";
import { ENCRYPTED_FIELDS } from "../security/fieldEncryptionExtension";
import {
  decryptField,
  isEncrypted,
  phoneLookupHash,
} from "../security/fieldCrypto";
import { createTenantClient } from "../tenant/tenantClient";

const check = process.argv.includes("--check");
const BATCH = 500;
const currentPrefix = `enc:v1:${env.fieldEncryption.keyId}:`;

// Reads the stored text as it is; `enc` (the app's client) encrypts on write.
const plain = new PrismaClient({} as never);
const { raw: enc } = createTenantClient();

type Row = Record<string, string | null> & { id: string };
type Delegate = {
  findMany: (a: unknown) => Promise<Row[]>;
  update: (a: unknown) => Promise<unknown>;
};
const delegate = (client: unknown, model: string): Delegate => {
  const d = (client as Record<string, Delegate | undefined>)[
    model.charAt(0).toLowerCase() + model.slice(1)
  ];
  if (!d) throw new Error(`No Prisma model ${model}`);
  return d;
};

const needsWork = (v: string | null | undefined): v is string =>
  typeof v === "string" && v !== "" && !v.startsWith(currentPrefix);

(async () => {
  let total = 0;
  for (const [model, fields] of Object.entries(ENCRYPTED_FIELDS)) {
    const select = Object.fromEntries(
      ["id", ...fields, ...(model === "Profile" ? ["phoneHash"] : [])].map(
        (f) => [f, true],
      ),
    );
    let cursor: string | undefined;
    let changed = 0;
    for (;;) {
      const rows = await delegate(plain, model).findMany({
        select,
        orderBy: { id: "asc" },
        take: BATCH,
        ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      });
      if (rows.length === 0) break;
      cursor = rows[rows.length - 1]!.id;
      for (const row of rows) {
        const data: Record<string, string | null> = {};
        for (const f of fields) {
          if (needsWork(row[f]))
            data[f] = isEncrypted(row[f]) ? decryptField(row[f]) : row[f];
        }
        const missingHash =
          model === "Profile" &&
          row.phone &&
          !row.phoneHash &&
          phoneLookupHash(decryptField(row.phone));
        if (Object.keys(data).length === 0 && !missingHash) continue;
        changed++;
        if (check) continue;
        if (missingHash && !("phone" in data))
          data.phone = decryptField(row.phone!);
        // The plain value goes through the app's client, which encrypts it
        // with the current key (and sets phoneHash for a profile).
        await delegate(enc, model).update({ where: { id: row.id }, data });
      }
    }
    if (changed)
      console.log(
        `${model}: ${changed} row(s) ${check ? "to encrypt" : "encrypted"}`,
      );
    total += changed;
  }
  console.log(
    total
      ? `${check ? "To do" : "Done"}: ${total} row(s).`
      : "Everything is already encrypted.",
  );
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
