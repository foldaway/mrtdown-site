import { MRTDownRepository } from '@mrtdown/fs';
import {
  type WorkflowContext,
  WorkflowNonRetryableError,
} from '@upstash/workflow';
import { createWorkflow } from '@upstash/workflow/tanstack';
import { ZipStore } from '~/helpers/ZipStore.js';
import { publishArrivalInputSnapshot } from '~/util/arrivalInputSnapshot.server.js';
import { purgePublicDataCache } from '~/util/cloudflareCache.js';
import { tryRepairCrowdReportSources } from '~/util/crowdReportSourceCache.server';
import { rebuildOperationalFactsRange } from '~/util/dbQueries/operationalFacts.js';
import {
  publishSitemapSnapshot,
  rebuildSitemapSnapshot,
} from '~/util/dbQueries/sitemap.js';
import {
  publishStatisticsSnapshot,
  rebuildStatisticsSnapshot,
} from '~/util/dbQueries/statistics.js';
import { publishIssueProfileSnapshot } from '~/util/issueProfileSnapshot.server';
import { publishNavigationCache } from '~/util/navigationCache.server.js';
import { publishRangeReferenceCache } from '~/util/rangeReferenceCache.server.js';
import { publishRangeSnapshot } from '~/util/rangeSnapshot.server.js';
import { rangeSnapshotStore } from '~/util/rangeSnapshotStore.server.js';
import { publishReportReferenceSnapshot } from '~/util/reportReferenceSnapshot.server';
import { publishServicePathCache } from '~/util/servicePathCache.server.js';
import { publishStationProfileSnapshot } from '~/util/stationProfileSnapshot.server';
import { getDb } from '../../db/index.js';
import { completePageProfileGeneration } from '../../db/pageProfileGeneration.js';
import { fetchArchive } from './helpers/fetchArchive.js';
import { fetchManifest } from './helpers/fetchManifest.js';
import { fetchPublishedTimetable } from './helpers/fetchPublishedTimetable.js';
import { importScheduledTimetableArchive } from './helpers/importScheduledTimetableArchive.js';
import {
  clearCanonicalManifestFingerprint,
  getCanonicalManifestFingerprint,
  isCanonicalManifestCurrent,
  readCanonicalManifestFingerprint,
  recordCanonicalManifestFingerprint,
} from './helpers/manifestFingerprint.js';
import { publishArrivalDepartures } from './helpers/publishArrivalDepartures.js';
import { canSkipPublishedCanonicalPull } from './helpers/publishedInputs.js';
import { type PullParams, PullParamsSchema } from './helpers/pullParams.js';
import {
  deleteLineOrphans,
  deleteLineServiceGroupOrphans,
  deleteOperatorsTownsLandmarksOrphans,
  deleteOrphanIssuesBatch,
  deleteServiceOrphans,
  deleteStationOrphans,
  finalizePull,
  insertIssuesStaging,
  insertLandmarksStaging,
  insertLinesStaging,
  insertOperatorsStaging,
  insertServicesStaging,
  insertStationsStaging,
  insertTownsStaging,
  syncChangedIssuesBatch,
  syncLines,
  syncOperatorsTownsLandmarksUpserts,
  syncServices,
  syncStationPlatformServices,
  syncStations,
  truncateStagingTables,
} from './helpers/stagingSync.js';
import {
  acquireOrRenewPullWorkflowLease,
  releasePullWorkflowLease,
} from './helpers/workflowLease.js';

const ISSUE_SYNC_BATCH_SIZE = 500;
const OPERATIONAL_FACTS_REBUILD_DAYS = 400;
type ManifestSnapshot = {
  manifest: Awaited<ReturnType<typeof fetchManifest>>;
  dataUrl: string;
  importInstant: string;
  published?: Awaited<ReturnType<typeof fetchPublishedTimetable>>;
  pinnedIndex?: PullParams['combinedReleaseIndex'] | null;
};

function completedPreflightIndex(
  result:
    | true
    | { combinedReleaseIndex: PullParams['combinedReleaseIndex'] | null },
  requested: PullParams['combinedReleaseIndex'],
) {
  // Older in-flight runs persisted only true. They used the signed request
  // index when present and had no independent release identity otherwise.
  return result === true ? (requested ?? null) : result.combinedReleaseIndex;
}

async function publishPullCaches(generation: string, fingerprint?: string) {
  await completePageProfileGeneration(getDb(), generation);
  // Local pulls still promote SQL without Redis infrastructure.
  if (!process.env.REDIS_URL) return purgePublicDataCache();
  await publishStatisticsSnapshot(fingerprint);
  await publishSitemapSnapshot(fingerprint);
  await publishServicePathCache(generation);
  await publishRangeReferenceCache(generation);
  await publishNavigationCache(generation);
  await publishRangeSnapshot(fingerprint);
  await publishStationProfileSnapshot(fingerprint);
  await publishIssueProfileSnapshot(fingerprint);
  await publishArrivalInputSnapshot(fingerprint);
  await publishReportReferenceSnapshot(fingerprint);
  await tryRepairCrowdReportSources(getDb());
  // Purge only after the matching departure manifest has activated.
}

async function runPullStep<T>(
  context: WorkflowContext<PullParams>,
  name: string,
  callback: () => Promise<T>,
) {
  return context.run(name, async () => {
    const acquired = await acquireOrRenewPullWorkflowLease(
      getDb(),
      context.workflowRunId,
    );
    if (!acquired) {
      throw new WorkflowNonRetryableError(
        'Another canonical data pull holds the workflow lease',
      );
    }
    return callback();
  });
}

async function publishDepartureCaches(
  context: WorkflowContext<PullParams>,
  fingerprint: string,
) {
  if (!process.env.REDIS_URL) return;
  await publishArrivalDepartures(
    (name, callback) => runPullStep(context, name, callback),
    context.workflowRunId,
    fingerprint,
  );
  await runPullStep(context, 'purge-departure-publication', () =>
    purgePublicDataCache(),
  );
}

/**
 * Durable pull pipeline: manifest → parse into staging → promote by domain →
 * truncate staging + metadata. Staging is the handoff between steps (no large step returns).
 */
async function executePull(
  context: WorkflowContext<PullParams>,
  params: PullParams,
): Promise<PullParams['combinedReleaseIndex'] | null> {
  if (params.seedRangeReferenceCache) {
    await runPullStep(context, 'seed-range-reference-cache', async () => {
      if (!process.env.REDIS_URL) {
        throw new WorkflowNonRetryableError(
          'Range-reference seed requires REDIS_URL',
        );
      }
      if (!(await readCanonicalManifestFingerprint(getDb()))) {
        throw new WorkflowNonRetryableError(
          'Range-reference seed requires a completed pull',
        );
      }
      return publishRangeReferenceCache();
    });
    return null;
  }
  if (params.seedServicePathCache) {
    await runPullStep(context, 'seed-service-path-cache', async () => {
      if (!process.env.REDIS_URL) {
        throw new WorkflowNonRetryableError(
          'Service-path seed requires REDIS_URL',
        );
      }
      if (!(await readCanonicalManifestFingerprint(getDb()))) {
        throw new WorkflowNonRetryableError(
          'Service-path seed requires a completed pull',
        );
      }
      return publishServicePathCache();
    });
    return null;
  }
  if (params.seedNavigationCache) {
    const fingerprint = await runPullStep(
      context,
      'seed-navigation-cache',
      async () => {
        if (!process.env.REDIS_URL) {
          throw new WorkflowNonRetryableError(
            'Navigation cache seed requires REDIS_URL',
          );
        }
        const fingerprint = await readCanonicalManifestFingerprint(getDb());
        if (!fingerprint) {
          throw new WorkflowNonRetryableError(
            'Navigation cache seed requires a completed canonical pull',
          );
        }
        await publishPullCaches(context.workflowRunId, fingerprint);
        return fingerprint;
      },
    );
    await publishDepartureCaches(context, fingerprint);
    return null;
  }

  const snapshot: ManifestSnapshot = await runPullStep(
    context,
    'manifest',
    async () => {
      const dataUrl = process.env.MRTDOWN_DATA_URL;
      if (dataUrl == null) {
        throw new WorkflowNonRetryableError('MRTDOWN_DATA_URL not set');
      }
      const [manifest, published] = await Promise.all([
        fetchManifest(dataUrl),
        fetchPublishedTimetable(dataUrl, params),
      ]);
      // Persist this clock and trusted root together; retries must not select a
      // different source or move the admission clock after a failed attempt.
      return {
        manifest,
        dataUrl,
        importInstant: new Date().toISOString(),
        published,
      };
    },
  );
  const { manifest, dataUrl, importInstant } = snapshot;
  // In-flight QStash runs may resume a manifest step saved by the previous
  // deployment. Keep its selected index instead of fetching current Pages.
  const published: Awaited<ReturnType<typeof fetchPublishedTimetable>> =
    snapshot.published ?? {
      combinedReleaseIndex: snapshot.pinnedIndex ?? params.combinedReleaseIndex,
      sourceReview: params.sourceReview,
    };
  const { combinedReleaseIndex, sourceReview } = published;
  const { rebuildScheduledTimetableProjection } = params;
  if (combinedReleaseIndex && manifest.scheduledTimetable) {
    throw new WorkflowNonRetryableError(
      'Pull must specify only one scheduled timetable format',
    );
  }
  if (
    (sourceReview || rebuildScheduledTimetableProjection) &&
    !manifest.scheduledTimetable &&
    !combinedReleaseIndex
  ) {
    throw new WorkflowNonRetryableError(
      'Source review or projection rebuild supplied without an advertised scheduled timetable',
    );
  }
  const manifestFingerprint = await runPullStep(
    context,
    'manifest-fingerprint',
    async () => getCanonicalManifestFingerprint(manifest, combinedReleaseIndex),
  );
  const manifestIsCurrent = await runPullStep(
    context,
    'check-manifest-fingerprint',
    async () => isCanonicalManifestCurrent(getDb(), manifestFingerprint),
  );
  if (manifestIsCurrent && !rebuildScheduledTimetableProjection) {
    if (process.env.REDIS_URL) {
      await runPullStep(context, 'repair-range-snapshot', async () => {
        await tryRepairCrowdReportSources(getDb());
        await publishRangeSnapshot(manifestFingerprint);
        await publishStationProfileSnapshot(manifestFingerprint);
        await publishIssueProfileSnapshot(manifestFingerprint);
        await publishArrivalInputSnapshot(manifestFingerprint);
        await publishReportReferenceSnapshot(manifestFingerprint);
        await publishStatisticsSnapshot(manifestFingerprint);
        await publishSitemapSnapshot(manifestFingerprint);
      });
      await publishDepartureCaches(context, manifestFingerprint);
      await runPullStep(context, 'complete-departure-repair', () =>
        rangeSnapshotStore.complete(manifestFingerprint),
      );
      await runPullStep(context, 'renew-service-path-cache', () =>
        publishServicePathCache(),
      );
      await runPullStep(context, 'renew-range-reference-cache', () =>
        publishRangeReferenceCache(),
      );
    }
    console.log('[PULL] Canonical manifest unchanged; skipping pull');
    return combinedReleaseIndex ?? null;
  }

  if (process.env.REDIS_URL) {
    await runPullStep(context, 'invalidate-range-snapshot-checkpoint', () =>
      rangeSnapshotStore.invalidateCompletion(),
    );
  }

  const counts = await runPullStep(context, 'parse', async () => {
    const archiveBuffer = await fetchArchive(dataUrl);
    console.log('[PULL] Fetched archive', archiveBuffer.length);
    const store = new ZipStore(archiveBuffer);
    console.log('[PULL] Created zip store');

    const repo = new MRTDownRepository({ store });
    const db = getDb();
    if (rebuildScheduledTimetableProjection) {
      // A failed rebuild can invalidate the projection before promotion.
      await clearCanonicalManifestFingerprint(db);
    }
    await importScheduledTimetableArchive(db, manifest, store, {
      combinedReleaseIndex,
      sourceReview,
      rebuildScheduledTimetableProjection,
      importInstant,
    });
    await truncateStagingTables(db);

    // Stage one repository domain at a time so the workflow does not retain
    // the full parsed dataset in memory between inserts.
    let operatorsCount = 0;
    {
      const operators = repo.operators.list().map((operator) => ({
        ...operator,
        hash: manifest.operators[operator.id] ?? '',
      }));
      await insertOperatorsStaging(db, operators);
      operatorsCount = operators.length;
    }
    // The repository caches parsed entities; this drops only inflated ZIP bytes.
    store.clearCache();

    let townsCount = 0;
    {
      const towns = repo.towns.list().map((town) => ({
        ...town,
        hash: manifest.towns[town.id] ?? '',
      }));
      await insertTownsStaging(db, towns);
      townsCount = towns.length;
    }
    store.clearCache();

    let landmarksCount = 0;
    {
      const landmarks = repo.landmarks.list().map((landmark) => ({
        ...landmark,
        hash: manifest.landmarks[landmark.id] ?? '',
      }));
      await insertLandmarksStaging(db, landmarks);
      landmarksCount = landmarks.length;
    }
    store.clearCache();

    let linesCount = 0;
    let canonicalTopologyComplete = false;
    {
      const lines = repo.lines.list().map((line) => ({
        ...line,
        hash: manifest.lines[line.id] ?? '',
      }));
      const stagedLinesCount = await insertLinesStaging(db, lines);
      canonicalTopologyComplete = stagedLinesCount === lines.length;
      linesCount = lines.length;
    }
    store.clearCache();

    let issuesCount = 0;
    {
      const issues = repo.issues.list().map((issue) => ({
        issue: {
          ...issue.issue,
          hash: manifest.issues[issue.issue.id] ?? '',
        },
        evidence: issue.evidence,
        impactEvents: issue.impactEvents,
      }));
      await insertIssuesStaging(db, issues);
      issuesCount = issues.length;
    }
    store.clearCache();

    let stationsCount = 0;
    {
      const stations = repo.stations.list().map((station) => ({
        ...station,
        hash: manifest.stations[station.id] ?? '',
      }));
      await insertStationsStaging(db, stations);
      stationsCount = stations.length;
    }
    store.clearCache();

    let servicesCount = 0;
    {
      const services = repo.services.list().map((service) => ({
        ...service,
        hash: manifest.services[service.id] ?? '',
      }));
      await insertServicesStaging(db, services);
      servicesCount = services.length;
    }
    store.clearCache();

    console.log(
      `[PULL] Parsed ${operatorsCount} operators, ${townsCount} towns, ${landmarksCount} landmarks, ${linesCount} lines, ${stationsCount} stations, ${servicesCount} services, ${issuesCount} issues`,
    );

    return {
      operators: operatorsCount,
      towns: townsCount,
      landmarks: landmarksCount,
      lines: linesCount,
      canonicalTopologyComplete,
      stations: stationsCount,
      services: servicesCount,
      issues: issuesCount,
    };
  });

  await runPullStep(
    context,
    'sync-operators-towns-landmarks-upserts',
    async () => {
      const db = getDb();
      await syncOperatorsTownsLandmarksUpserts(db);
    },
  );

  await runPullStep(context, 'sync-lines', async () => {
    const db = getDb();
    console.log('Syncing lines...');
    await syncLines(db);
  });

  await runPullStep(context, 'sync-stations', async () => {
    const db = getDb();
    console.log('Syncing stations...');
    await syncStations(db);
  });

  await runPullStep(context, 'sync-services', async () => {
    const db = getDb();
    console.log('Syncing services...');
    await syncServices(db);
  });

  await runPullStep(context, 'sync-station-platform-services', async () => {
    const db = getDb();
    console.log('Syncing station platform services...');
    await syncStationPlatformServices(db);
  });

  for (let batch = 1; ; batch++) {
    const processed = await runPullStep(
      context,
      `sync-issues-changed-${batch}`,
      async () => {
        const db = getDb();
        console.log(`Syncing changed issues batch ${batch}...`);
        try {
          return await syncChangedIssuesBatch(db, ISSUE_SYNC_BATCH_SIZE);
        } catch (error) {
          console.error(`Error syncing changed issues batch ${batch}`, error);
          throw error;
        }
      },
    );
    if (processed === 0) break;
  }

  for (let batch = 1; ; batch++) {
    const processed = await runPullStep(
      context,
      `sync-issues-orphans-${batch}`,
      async () => {
        const db = getDb();
        console.log(`Deleting orphan issues batch ${batch}...`);
        try {
          return await deleteOrphanIssuesBatch(db, ISSUE_SYNC_BATCH_SIZE);
        } catch (error) {
          console.error(`Error deleting orphan issues batch ${batch}`, error);
          throw error;
        }
      },
    );
    if (processed === 0) break;
  }

  await runPullStep(context, 'delete-service-orphans', async () => {
    const db = getDb();
    console.log('Deleting service orphans...');
    await deleteServiceOrphans(db);
  });

  await runPullStep(context, 'delete-line-service-group-orphans', async () => {
    const db = getDb();
    console.log('Deleting line service group orphans...');
    await deleteLineServiceGroupOrphans(db);
  });

  await runPullStep(context, 'delete-station-orphans', async () => {
    const db = getDb();
    console.log('Deleting station orphans...');
    await deleteStationOrphans(db);
  });

  await runPullStep(context, 'delete-line-orphans', async () => {
    const db = getDb();
    console.log('Deleting line orphans...');
    await deleteLineOrphans(db);
  });

  await runPullStep(
    context,
    'delete-operators-towns-landmarks-orphans',
    async () => {
      const db = getDb();
      console.log('Deleting operators, towns and landmarks orphans...');
      await deleteOperatorsTownsLandmarksOrphans(db);
    },
  );

  await runPullStep(context, 'finalize', async () => {
    const db = getDb();
    console.log('Finalizing pull...');
    await finalizePull(db, {
      canonicalTopologyComplete: counts.canonicalTopologyComplete,
    });
  });

  const facts = await runPullStep(
    context,
    'rebuild-operational-facts',
    async () => {
      console.log(
        `Rebuilding operational facts for ${OPERATIONAL_FACTS_REBUILD_DAYS} days...`,
      );
      return rebuildOperationalFactsRange(OPERATIONAL_FACTS_REBUILD_DAYS);
    },
  );

  console.log(`[PULL] Rebuilt operational facts for ${facts.length} days`);

  const statistics = await runPullStep(
    context,
    'rebuild-statistics-snapshot',
    async () => {
      console.log('[PULL] Rebuilding statistics snapshot...');
      return rebuildStatisticsSnapshot(undefined, context.workflowRunId);
    },
  );

  console.log(
    `[PULL] Rebuilt statistics snapshot ${statistics.asOf} with ${statistics.issueIdsDisruptionLongest.length} longest disruptions`,
  );

  const sitemap = await runPullStep(
    context,
    'rebuild-sitemap-snapshot',
    async () => {
      console.log('[PULL] Rebuilding sitemap snapshot...');
      return rebuildSitemapSnapshot();
    },
  );

  console.log(
    `[PULL] Rebuilt sitemap snapshot ${sitemap.asOf} with ${sitemap.pathEntityCount} entity paths`,
  );

  await runPullStep(context, 'publish-public-data-cache', () =>
    publishPullCaches(context.workflowRunId, manifestFingerprint),
  );

  await publishDepartureCaches(context, manifestFingerprint);

  await runPullStep(context, 'record-manifest-fingerprint', async () => {
    await recordCanonicalManifestFingerprint(getDb(), manifestFingerprint);
    if (process.env.REDIS_URL) {
      await rangeSnapshotStore.complete(manifestFingerprint);
    }
  });

  console.log('[PULL] Pull complete', counts);
  return combinedReleaseIndex ?? null;
}

export const pullWorkflow = createWorkflow<
  PullParams,
  { combinedReleaseIndex: PullParams['combinedReleaseIndex'] | null }
>(
  async (context) => {
    // Scheduled invocations have an empty body; direct signed workflow calls
    // must validate the same review contract as the authenticated task trigger.
    const payload: unknown = context.requestPayload;
    const parsed = PullParamsSchema.safeParse(
      payload === '' || payload === undefined ? {} : payload,
    );
    if (!parsed.success) {
      throw new WorkflowNonRetryableError('Invalid canonical pull request');
    }
    const params = parsed.data;
    if (process.env.REDIS_URL) {
      const unchanged:
        | Awaited<ReturnType<typeof canSkipPublishedCanonicalPull>>
        | true = await context.run('check-published-range-inputs', () =>
        canSkipPublishedCanonicalPull(params),
      );
      if (unchanged)
        return {
          combinedReleaseIndex: completedPreflightIndex(
            unchanged,
            params.combinedReleaseIndex,
          ),
        };
      // Persist whether SQL lease acquisition can have occurred. Failure
      // cleanup must not wake SQL after a failed external-only preflight.
      await context.run('mark-range-snapshot-writer', () =>
        rangeSnapshotStore.markWriter(context.workflowRunId),
      );
    }
    const acquired = await context.run('acquire-pull-lease', async () =>
      acquireOrRenewPullWorkflowLease(getDb(), context.workflowRunId),
    );
    if (!acquired) {
      throw new WorkflowNonRetryableError(
        'Another canonical data pull is already running',
      );
    }

    const combinedReleaseIndex = await executePull(context, parsed.data);
    await context.run('release-pull-lease', async () =>
      releasePullWorkflowLease(getDb(), context.workflowRunId),
    );
    if (process.env.REDIS_URL) {
      await context.run('finish-range-snapshot-writer', () =>
        rangeSnapshotStore.finishWriter(context.workflowRunId),
      );
    }
    return { combinedReleaseIndex };
  },
  {
    failureFunction: async ({ context }) => {
      if (
        process.env.REDIS_URL &&
        !(await rangeSnapshotStore.hasWriter(context.workflowRunId))
      )
        return;
      await releasePullWorkflowLease(getDb(), context.workflowRunId);
      if (process.env.REDIS_URL)
        await rangeSnapshotStore.finishWriter(context.workflowRunId);
    },
  },
);
