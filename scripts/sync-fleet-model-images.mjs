import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createPrismaClient } from '../src/lib/prisma.js';
import { validateImageUpload } from '../src/lib/image-upload.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function deterministicMediaUuid(slug) {
  const hex = crypto.createHash('sha256').update(`anantalia-fleet-model-media:v1:${slug}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

async function main() {
  const isDryRun = process.argv.includes('--dry-run');
  const assetsDir = path.resolve(
    process.argv.find((a) => a.startsWith('--dir='))?.slice('--dir='.length)
      || 'c:\\Project Mandiri\\New folder\\Dashboard Anatalia\\stitch_anantalia_trans_admin_panel\\legacy\\fleet-models'
  );
  const manifestPath = path.join(assetsDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Manifest not found at ${manifestPath}. Run optimize-fleet-images.mjs first.`);
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const slugs = Object.keys(manifest).sort();
  if (slugs.length === 0) {
    throw new Error('Empty fleet image manifest.');
  }

  // Validate all WebP files upfront using backend security validator
  const validatedBySlug = new Map();
  for (const slug of slugs) {
    const entry = manifest[slug];
    const filePath = path.join(assetsDir, entry.fileName);
    const rawBuf = fs.readFileSync(filePath);
    const validated = validateImageUpload({
      fileName: entry.fileName,
      mimeType: 'image/webp',
      dataBase64: rawBuf.toString('base64'),
      maxBytes: 524288,
    });
    const mediaId = deterministicMediaUuid(slug);
    validatedBySlug.set(slug, {
      slug,
      mediaId,
      mediaUrl: `/api/v1/public/vehicle-media/${mediaId}`,
      objectKey: `fleet-media/${mediaId}/${validated.safeName}`,
      safeName: validated.safeName,
      mimeType: validated.mimeType,
      sizeBytes: validated.bytes.length,
      cleanBase64: validated.cleanBase64,
    });
  }

  const prisma = createPrismaClient(process.env.DATABASE_URL);
  try {
    const models = await prisma.vehicleModel.findMany({
      select: { id: true, slug: true, name: true, isActive: true, isVerified: true, publicSpecs: true },
      orderBy: { slug: 'asc' },
    });

    const modelBySlug = new Map(models.map((m) => [m.slug, m]));
    const matchedModels = slugs.filter((s) => modelBySlug.has(s));
    const missingInDb = slugs.filter((s) => !modelBySlug.has(s));

    if (isDryRun) {
      console.log(
        JSON.stringify(
          {
            mode: 'dry-run',
            manifestImages: slugs.length,
            totalModelsInDb: models.length,
            matchedInDb: matchedModels.length,
            missingInDb,
          },
          null,
          2
        )
      );
      return;
    }

    // Save non-secret rollback metadata snapshot before modifying remote records
    const backupPath = path.resolve(import.meta.dirname, '.last-db-image-sync.backup');
    const previousSnapshot = models.map((m) => ({
      id: m.id,
      slug: m.slug,
      publicSpecs: m.publicSpecs ?? null,
    }));
    fs.writeFileSync(backupPath, JSON.stringify({ backedUpAt: new Date().toISOString(), models: previousSnapshot }, null, 2));

    let mediaUpserted = 0;
    let modelsUpdated = 0;
    let orphanMediaCleaned = 0;

    for (const slug of matchedModels) {
      const model = modelBySlug.get(slug);
      const item = validatedBySlug.get(slug);
      const existingSpecs =
        model.publicSpecs && typeof model.publicSpecs === 'object' && !Array.isArray(model.publicSpecs)
          ? { ...model.publicSpecs }
          : {};

      const prevMediaId =
        typeof existingSpecs.imageMediaId === 'string' && UUID_PATTERN.test(existingSpecs.imageMediaId)
          ? existingSpecs.imageMediaId
          : null;

      const mediaRecord = {
        mediaId: item.mediaId,
        objectKey: item.objectKey,
        fileName: item.safeName,
        mimeType: item.mimeType,
        sizeBytes: item.sizeBytes,
        storageMode: 'database_inline',
        externalUrl: null,
        dataBase64: item.cleanBase64,
        createdAt: new Date().toISOString(),
        createdBy: 'sync-fleet-model-images',
      };

      await prisma.systemSetting.upsert({
        where: { key: `fleet_media:${item.mediaId}` },
        create: { key: `fleet_media:${item.mediaId}`, value: JSON.stringify(mediaRecord) },
        update: { value: JSON.stringify(mediaRecord) },
      });
      mediaUpserted += 1;

      const nextSpecs = {
        ...existingSpecs,
        imageUrl: item.mediaUrl,
        imageMediaId: item.mediaId,
        imageObjectKey: item.objectKey,
      };

      if (Buffer.byteLength(JSON.stringify(nextSpecs), 'utf8') > 5000) {
        throw new Error(`publicSpecs exceeds 5000 bytes for ${slug}`);
      }

      await prisma.vehicleModel.update({
        where: { id: model.id },
        data: { publicSpecs: nextSpecs },
      });
      modelsUpdated += 1;

      if (prevMediaId && prevMediaId !== item.mediaId) {
        await prisma.systemSetting.deleteMany({
          where: { key: `fleet_media:${prevMediaId}` },
        });
        orphanMediaCleaned += 1;
      }
    }

    console.log(
      JSON.stringify(
        {
          status: 'ok',
          manifestImages: slugs.length,
          totalModelsInDb: models.length,
          mediaUpserted,
          modelsUpdated,
          orphanMediaCleaned,
          missingInDb,
          backupSavedTo: backupPath,
        },
        null,
        2
      )
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error('Fleet image sync failed:', err?.message || err);
  process.exitCode = 1;
});
