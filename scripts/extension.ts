import { createHash, createPublicKey } from "node:crypto";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export function extensionId(publicKey: Uint8Array): string {
  const hash = createHash("sha256").update(publicKey).digest();
  return [...hash.subarray(0, 16)]
    .map(byte => String.fromCharCode(97 + (byte >> 4), 97 + (byte & 15))).join("");
}

export async function packCrx(extension: string, output: string, keyPath: string): Promise<void> {
  const chrome = process.env.QCATCH_CHROME;
  if (!chrome) throw new Error("Set QCATCH_CHROME to the Chrome for Testing executable.");
  const key = createPublicKey(await readFile(keyPath)).export({ type: "spki", format: "der" });
  const expected = await readFile(join(import.meta.dir, "../release/crx-id.txt"), "utf8");
  if (extensionId(key) !== expected.trim()) throw new Error("Unexpected qcatch CRX signing key.");

  const stage = await mkdtemp(join(tmpdir(), "qcatch-crx-"));
  try {
    const directory = join(stage, "qcatch");
    await cp(extension, directory, { recursive: true });
    const manifest = Bun.file(join(directory, "manifest.json"));
    const data = await manifest.json();
    data.key = key.toString("base64");
    await Bun.write(manifest, JSON.stringify(data, null, 2) + "\n");

    const pack = Bun.spawn([
      chrome, "--no-message-box", `--user-data-dir=${join(stage, "profile")}`,
      `--pack-extension=${directory}`, `--pack-extension-key=${resolve(keyPath)}`,
    ], { stderr: "inherit" });
    if (await pack.exited !== 0) throw new Error("Chrome failed to sign qcatch.");
    await cp(join(stage, "qcatch.crx"), output);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
