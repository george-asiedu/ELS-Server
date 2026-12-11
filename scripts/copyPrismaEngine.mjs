import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const sourceDir = path.resolve(scriptDir, "../src/generated/prisma-client");
const destinationDir = path.resolve(
  scriptDir,
  "../dist/generated/prisma-client",
);
const engineFiles = fs
  .readdirSync(sourceDir)
  .filter(
    (file) => file.startsWith("libquery_engine-") && file.endsWith(".node"),
  );

if (engineFiles.length === 0) {
  throw new Error(`No Prisma query engine found in ${sourceDir}`);
}

fs.mkdirSync(destinationDir, { recursive: true });
for (const file of engineFiles) {
  fs.copyFileSync(path.join(sourceDir, file), path.join(destinationDir, file));
}
