import { Prisma, PrismaClient } from "../generated/prisma-client/client";
import {
  assertFieldKeys,
  decryptField,
  encryptField,
  isEncrypted,
  phoneLookupHash,
} from "./fieldCrypto";

/**
 * The fields kept encrypted in the database. Only fields that are never
 * searched, sorted, grouped or compared inside the database belong here, as
 * the database sees random-looking text. Phone search uses Profile.phoneHash.
 *
 * Adding a field: list it here, make sure no query filters or sorts on it, and
 * run scripts/encrypt-fields.ts to encrypt the rows already there.
 */
export const ENCRYPTED_FIELDS: Record<string, readonly string[]> = {
  Studio: ["payoutAccountNumber"],
  Profile: ["phone"],
  Appointment: ["phone", "notes"],
  Staff: ["phone"],
  WaitlistEntry: ["phone"],
  Bill: ["customerPhone", "note", "paidNote"],
  Voucher: ["message"],
  CustomerNote: ["notes"],
  Order: ["customerPhone", "deliveryPhone", "deliveryAddress", "deliveryNote"],
};

type Field = { name: string; kind: string; type: string };
type DataModel = Record<string, { fields: Field[] }>;

const WRITE_OPS = new Set([
  "create",
  "createMany",
  "createManyAndReturn",
  "update",
  "updateMany",
  "updateManyAndReturn",
  "upsert",
]);

const isPlainObject = (v: unknown): v is Record<string, unknown> => {
  if (v === null || typeof v !== "object") return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

export const fieldEncryptionExtension = (base: PrismaClient) => {
  assertFieldKeys();
  // Prisma 6 keeps the schema's models (with relation targets) on the client.
  const models = (
    base as unknown as { _runtimeDataModel?: { models: DataModel } }
  )._runtimeDataModel?.models;
  if (!models)
    throw new Error(
      "Field encryption: Prisma's data model is not available on the client",
    );
  const relations = new Map<string, Map<string, string>>();
  for (const [name, m] of Object.entries(models)) {
    relations.set(
      name,
      new Map(
        m.fields
          .filter((f) => f.kind === "object")
          .map((f) => [f.name, f.type]),
      ),
    );
  }
  const encrypted = new Map(
    Object.entries(ENCRYPTED_FIELDS).map(([m, f]) => [m, new Set(f)]),
  );

  const encValue = (v: unknown): unknown => {
    if (typeof v === "string") return v === "" ? v : encryptField(v);
    if (isPlainObject(v) && typeof v.set === "string")
      return { ...v, set: encValue(v.set) };
    return v;
  };
  const plainOf = (v: unknown): string | null | undefined =>
    typeof v === "string"
      ? v
      : isPlainObject(v) && "set" in v
        ? (v.set as string | null)
        : (v as null | undefined);

  // Encrypts the listed fields in a model's write data, following nested writes
  // (a user created with its profile, an order with its items) to their models.
  const encData = (model: string, data: unknown): unknown => {
    if (Array.isArray(data)) return data.map((d) => encData(model, d));
    if (!isPlainObject(data)) return data;
    const fields = encrypted.get(model);
    const rels = relations.get(model);
    const out: Record<string, unknown> = { ...data };
    for (const [key, value] of Object.entries(data)) {
      if (fields?.has(key)) {
        out[key] = encValue(value);
        if (model === "Profile" && key === "phone") {
          const plain = plainOf(value);
          if (plain !== undefined)
            out.phoneHash =
              plain && !isEncrypted(plain) ? phoneLookupHash(plain) : null;
        }
      } else if (rels?.has(key)) {
        out[key] = encNested(rels.get(key)!, value);
      }
    }
    return out;
  };

  // The nested-write shapes: create, createMany, update, updateMany, upsert, connectOrCreate.
  const encNested = (model: string, ops: unknown): unknown => {
    if (!isPlainObject(ops)) return ops;
    const out: Record<string, unknown> = { ...ops };
    const each = (v: unknown, fn: (x: unknown) => unknown) =>
      Array.isArray(v) ? v.map(fn) : fn(v);
    if ("create" in ops) out.create = encData(model, ops.create);
    if ("createMany" in ops && isPlainObject(ops.createMany)) {
      out.createMany = {
        ...ops.createMany,
        data: encData(model, ops.createMany.data),
      };
    }
    if ("connectOrCreate" in ops) {
      out.connectOrCreate = each(ops.connectOrCreate, (x) =>
        isPlainObject(x) ? { ...x, create: encData(model, x.create) } : x,
      );
    }
    const wrapped = (x: unknown) =>
      // To-many updates are { where, data }; a to-one update is the data itself.
      isPlainObject(x) && "data" in x && "where" in x
        ? { ...x, data: encData(model, x.data) }
        : encData(model, x);
    if ("update" in ops) out.update = each(ops.update, wrapped);
    if ("updateMany" in ops) out.updateMany = each(ops.updateMany, wrapped);
    if ("upsert" in ops) {
      out.upsert = each(ops.upsert, (x) =>
        isPlainObject(x)
          ? {
              ...x,
              create: encData(model, x.create),
              update: encData(model, x.update),
            }
          : x,
      );
    }
    return out;
  };

  // Results come back decrypted wherever they sit, including included relations.
  const decrypt = (v: unknown): unknown => {
    if (isEncrypted(v)) return decryptField(v);
    if (Array.isArray(v)) return v.map(decrypt);
    if (isPlainObject(v)) {
      for (const k of Object.keys(v)) v[k] = decrypt(v[k]);
    }
    return v;
  };

  return Prisma.defineExtension({
    name: "field-encryption",
    query: {
      $allModels: {
        async $allOperations({ model, operation, args, query }) {
          const fields = encrypted.get(model);
          const a = args as Record<string, unknown> | undefined;
          // A filter on an encrypted field can never match: fail loudly instead.
          if (fields && isPlainObject(a?.where)) {
            for (const f of fields) {
              if (f in (a.where as object))
                throw new Error(
                  `${model}.${f} is encrypted and can't be used in a filter`,
                );
            }
          }
          if (a && WRITE_OPS.has(operation)) {
            const next: Record<string, unknown> = { ...a };
            if ("data" in a) next.data = encData(model, a.data);
            if (operation === "upsert") {
              next.create = encData(model, a.create);
              next.update = encData(model, a.update);
            }
            return decrypt(await query(next as typeof args));
          }
          return decrypt(await query(args));
        },
      },
    },
  });
};
