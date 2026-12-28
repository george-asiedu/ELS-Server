/**
 * One-off: tidy the demo studios.
 *
 *   1. HARD-DELETE the "nailed-by-zara" studio and all of its data.
 *   2. Rename "els" to "Zuri Salon" and "trendlux" to "Zuri Store", and move
 *      their web addresses to zuri-salon.<domain> and zuri-store.<domain>.
 *      The old addresses stop working, and the landing page's "live example"
 *      address (the platform setting) is moved along with "els".
 *   3. With SOURCE_DATABASE_URL set, copy the look of the two studios
 *      (branding, page content, template, kind of business) FROM that
 *      database INTO this one. Only studios that already exist here are
 *      updated; nothing is created. Services, products, photos in the
 *      gallery, users and payments are never touched.
 *
 * Safe by default: it only PRINTS what it would do. To write, pass --apply
 * AND --confirm-host=<the database host it prints>, so it can't hit the wrong
 * database. Back up first (scripts/backup.sh on the server).
 *
 * Development (the API's .env points at the dev database):
 *   npx ts-node --transpile-only src/scripts/reshapeDemoStudios.ts
 *   npx ts-node --transpile-only src/scripts/reshapeDemoStudios.ts --apply --confirm-host=<host>
 *
 * Production (on the server, with the production env loaded; the dev database
 * is read only, as the source of the looks):
 *   SOURCE_DATABASE_URL='postgresql://…dev…' node dist/scripts/reshapeDemoStudios.js
 *   SOURCE_DATABASE_URL='postgresql://…dev…' node dist/scripts/reshapeDemoStudios.js --apply --confirm-host=<host>
 *
 * Safe to run twice: after the first run the delete finds nothing, the rename
 * and the copy just set the same values again.
 */
import { PrismaClient } from "../generated/prisma-client/client";
import { PlatformService } from "../platform/platformService";
import { createTenantClient } from "../tenant/tenantClient";

const apply = process.argv.includes("--apply");
const confirmHost = process.argv
  .find((a) => a.startsWith("--confirm-host="))
  ?.split("=")[1];

const DELETE_SLUG = "nailed-by-zara";
const RENAMES = [
  { from: "els", slug: "zuri-salon", name: "Zuri Salon" },
  { from: "trendlux", slug: "zuri-store", name: "Zuri Store" },
];
// The studio under either its old or its new address, so a second run is fine.
const findBySlugs = (
  db: Pick<PrismaClient, "studio">,
  r: { from: string; slug: string },
) => db.studio.findFirst({ where: { slug: { in: [r.slug, r.from] } } });

const hostOf = (url: string | undefined) => {
  try {
    return new URL(url ?? "").host;
  } catch {
    return "(unreadable)";
  }
};

// Row fields that belong to the row, not to the look.
const omit = <T extends Record<string, unknown>>(row: T) => {
  const {
    id: _id,
    studioId: _studioId,
    createdAt: _c,
    updatedAt: _u,
    ...rest
  } = row;
  void _id;
  void _studioId;
  void _c;
  void _u;
  return rest;
};

(async () => {
  const targetHost = hostOf(process.env.DATABASE_URL);
  const sourceUrl = process.env.SOURCE_DATABASE_URL;
  console.log(`Target database: ${targetHost}`);
  console.log(
    sourceUrl
      ? `Looks copied from: ${hostOf(sourceUrl)} (read only)`
      : "No SOURCE_DATABASE_URL: looks are not copied.",
  );
  console.log(apply ? "Mode: APPLY" : "Mode: dry run (nothing is written)");
  if (sourceUrl && hostOf(sourceUrl) === targetHost) {
    throw new Error(
      "SOURCE_DATABASE_URL is the same database as DATABASE_URL.",
    );
  }
  if (apply && confirmHost !== targetHost) {
    throw new Error(`To write, add --confirm-host=${targetHost}`);
  }

  const { raw } = createTenantClient();
  const platform = new PlatformService();

  // 1. Hard delete.
  const zara = await raw.studio.findUnique({ where: { slug: DELETE_SLUG } });
  if (!zara) {
    console.log(
      `\n[delete] "${DELETE_SLUG}" not found here: nothing to delete.`,
    );
  } else {
    const where = { studioId: zara.id };
    const counts = {
      users: await raw.user.count({ where }),
      appointments: await raw.appointment.count({ where }),
      orders: await raw.order.count({ where }),
      payments: await raw.payment.count({ where }),
      services: await raw.service.count({ where }),
      products: await raw.product.count({ where }),
    };
    console.log(
      `\n[delete] "${zara.name}" (${zara.slug}) and everything in it:`,
      counts,
    );
    if (apply) {
      await platform.deleteStudio(zara.id);
      console.log("[delete] done");
    }
  }

  // 2. Rename (name and web address).
  for (const r of RENAMES) {
    const studio = await findBySlugs(raw, r);
    if (!studio) {
      console.log(`\n[rename] "${r.from}" not found here: skipped.`);
      continue;
    }
    const clash = await raw.studio.findFirst({
      where: { slug: r.slug, NOT: { id: studio.id } },
    });
    if (clash)
      throw new Error(`"${r.slug}" already belongs to another studio.`);
    console.log(
      `\n[rename] "${studio.name}" (${studio.slug}) -> "${r.name}" (${r.slug})`,
    );
    if (apply) {
      await raw.studio.update({
        where: { id: studio.id },
        data: { name: r.name, slug: r.slug },
      });
      const { forgetStudioSlug } = await import("../tenant/studioResolver");
      forgetStudioSlug(studio.slug);
      forgetStudioSlug(r.slug);
      // The landing page's "live example" points at a studio by address.
      await raw.platformConfig.updateMany({
        where: { demoStudioSlug: r.from },
        data: { demoStudioSlug: r.slug },
      });
    }
  }

  // 3. Copy the looks.
  if (sourceUrl) {
    const source = new PrismaClient({ datasourceUrl: sourceUrl } as never);
    for (const r of RENAMES) {
      const slug = r.slug;
      const from = await source.studio.findFirst({
        where: { slug: { in: [r.slug, r.from] } },
        include: { branding: true, content: true },
      });
      const to = await findBySlugs(raw, r);
      if (!from) {
        console.log(`\n[looks] "${slug}" not found in the source: skipped.`);
        continue;
      }
      if (!to) {
        console.log(
          `\n[looks] "${slug}" does not exist here: skipped (this script never creates studios).`,
        );
        continue;
      }
      const branding = from.branding
        ? omit(from.branding as unknown as Record<string, unknown>)
        : null;
      const content = from.content
        ? omit(from.content as unknown as Record<string, unknown>)
        : null;
      const studioFields = {
        shopCategory: from.shopCategory,
        shopCategories: from.shopCategories,
      };
      console.log(
        `\n[looks] ${slug}: copying branding, page content and shop type from ${hostOf(sourceUrl)}`,
      );
      console.log("  branding:", branding);
      console.log(
        "  content: template",
        (content as { siteTemplate?: string } | null)?.siteTemplate ?? null,
        "| type",
        (content as { studioType?: string } | null)?.studioType ?? null,
      );
      // Uploaded pictures are copied as links. If the source's files live in a
      // different bucket from this environment's, they will not load here.
      const links =
        JSON.stringify({ branding, content }).match(/https?:\/\/[^"\\]+/g) ??
        [];
      if (links.length)
        console.log("  picture links copied as they are:", [
          ...new Set(links.map(hostOf)),
        ]);
      if (apply) {
        await raw.studio.update({ where: { id: to.id }, data: studioFields });
        if (branding) {
          await raw.studioBranding.upsert({
            where: { studioId: to.id },
            update: branding as never,
            create: { ...(branding as object), studioId: to.id } as never,
          });
        }
        if (content) {
          await raw.studioContent.upsert({
            where: { studioId: to.id },
            update: content as never,
            create: { ...(content as object), studioId: to.id } as never,
          });
        }
        console.log("[looks] done");
      }
    }
    await source.$disconnect();
  }

  if (!apply)
    console.log(
      "\nDry run only. Re-run with --apply --confirm-host=" +
        targetHost +
        " to make these changes.",
    );
  await raw.$disconnect();
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
