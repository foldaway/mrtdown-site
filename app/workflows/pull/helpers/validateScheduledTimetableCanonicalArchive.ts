import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Manifest } from '@mrtdown/core';
import {
  entityPath,
  hashBytes,
  listEntities,
  verifyScheduledTimetableForCanonicalData,
} from '@mrtdown/fs';
import type { ZipStore } from '~/helpers/ZipStore';
import type { VerifiedScheduledTimetableBundle } from '~/util/dbQueries/retainScheduledTimetable';

const domains = [
  ['operator', 'operators'],
  ['line', 'lines'],
  ['station', 'stations'],
  ['service', 'services'],
] as const;

class CanonicalManifestMismatchError extends Error {}

/** Caller must dispose this trusted archive snapshot after retention/projection. */
export async function createValidatedScheduledTimetableCanonicalSnapshot(
  manifest: Manifest,
  store: Pick<ZipStore, 'readBytes' | 'listDir'>,
  bundle?: VerifiedScheduledTimetableBundle,
) {
  const dataDir = await mkdtemp(join(tmpdir(), 'mrtdown-timetable-'));
  try {
    for (const [collection, key] of domains) {
      const expected = Object.keys(manifest[key]).sort();
      const files = store.listDir(collection).sort();
      if (
        JSON.stringify(files) !==
        JSON.stringify(expected.map((id) => `${id}.json`).sort())
      ) {
        throw new CanonicalManifestMismatchError(
          `${collection} files in archive.zip differ from manifest.json`,
        );
      }
      await mkdir(join(dataDir, collection));
      for (const id of expected) {
        // entityPath rejects unsafe IDs; readBytes rejects duplicate ZIP entries.
        const path = entityPath(dataDir, collection, id);
        await writeFile(path, store.readBytes(`${collection}/${id}.json`));
      }
      for (const record of await listEntities(dataDir, collection)) {
        // buildManifest hashes schema-parsed JSON, not the original file bytes.
        if (
          record.value.id !== record.id ||
          hashBytes(Buffer.from(JSON.stringify(record.value))) !==
            manifest[key][record.id]
        ) {
          throw new CanonicalManifestMismatchError(
            `${record.path} in archive.zip does not match its manifest.json hash`,
          );
        }
      }
    }
    // Only canonical domains go to disk. Reuse the verified timetable bytes.
    if (bundle) {
      await verifyScheduledTimetableForCanonicalData(
        bundle.files['manifest.json'],
        bundle.entry.manifestSha256,
        {
          timetableBytes: bundle.files['timetable.json'],
          noticeBytes: bundle.files['NOTICE.txt'],
        },
        { dataDir },
      );
    }
    return {
      canonicalDataDir: dataDir,
      dispose: () => rm(dataDir, { recursive: true, force: true }),
    };
  } catch (error) {
    await rm(dataDir, { recursive: true, force: true });
    if (error instanceof CanonicalManifestMismatchError) {
      throw new Error(
        `Canonical data import blocked: ${error.message}. The site may be using an older @mrtdown/core schema that drops newer fields, or archive.zip and manifest.json may come from different publications. Check the site package version and publication, then retry the pull.`,
        { cause: error },
      );
    }
    throw new Error(
      `Scheduled timetable is incompatible with the canonical data: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}
