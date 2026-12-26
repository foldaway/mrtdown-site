import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Temporal } from '@js-temporal/polyfill';
import { StationLayoutPlatformSchema } from '@mrtdown/core';
import {
  hashBytes,
  queryRetainedScheduledDepartures,
  type ScheduledTimetableRollbackOptions,
  scheduleTopologyProjection,
  selectRetainedScheduledTimetable,
} from '@mrtdown/fs';
import { and, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { DateTime } from 'luxon';
import { Pool } from 'pg';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import * as appDatabase from '~/db';
import {
  CANONICAL_TOPOLOGY_ATTESTATION_KEY,
  CANONICAL_TOPOLOGY_LAST_PULL_KEY,
  CANONICAL_TOPOLOGY_PROMOTION_KEY,
  readCanonicalTopologyAttestation,
} from '~/db/canonicalTopologyPromotion';
import {
  completePageProfileGeneration,
  markPageProfilesUpdating,
  readCompletedPageProfileGeneration,
} from '~/db/pageProfileGeneration';
import { relations } from '~/db/relations';
import {
  scheduledDepartureDaysTable as days,
  scheduledDepartureOccurrencesTable as occurrences,
  scheduledDepartureProjectionsTable as projections,
} from '~/db/scheduledDepartures.schema';
import { scheduledTimetablesTable as timetables } from '~/db/scheduledTimetables.schema';
import {
  crowdArrivalReportsTable,
  lineServiceGroupsTable,
  lineServicesTable,
  linesNextTable,
  linesTable,
  metadataTable,
  serviceRevisionPathStationEntriesTable,
  serviceRevisionsTable,
  servicesTable,
  stationPlatformsTable,
  stationsTable,
} from '~/db/schema';
import { Route as arrivalRoute } from '~/routes/api.stations.$stationId.arrivals.v2';
import {
  arrivalDepartureStore,
  createArrivalDepartureStore,
  MAX_DEPARTURE_PARTITIONS,
} from '~/util/arrivalDepartureStore.server';
import {
  arrivalInputSnapshotStore,
  publishArrivalInputSnapshot,
} from '~/util/arrivalInputSnapshot.server';
import * as reportCache from '~/util/crowdArrivalReportCache.server';
import {
  getRecentCrowdArrival,
  submitCrowdArrival,
} from '~/util/crowdArrivalReports';
import { getPageProfileRedis } from '~/util/pageProfileRedis.server';
import {
  createPublishedSnapshotStore,
  getSnapshotKeyPrefix,
} from '~/util/publishedSnapshotStore.server';
import { readPublishedStationArrivals } from '~/util/publishedStationArrivals.server';
import { decodeSnapshotPayload } from '~/util/snapshotPayload.server';
import { serializeStationArrivalsV2 } from '~/util/stationArrivalsV2';
import {
  getCanonicalManifestFingerprint,
  isCanonicalManifestCurrent,
  recordCanonicalManifestFingerprint,
} from '~/workflows/pull/helpers/manifestFingerprint';
import { publishArrivalDepartures } from '~/workflows/pull/helpers/publishArrivalDepartures';
import { scheduledTimetableArchiveFixture } from '~/workflows/pull/helpers/scheduledTimetableArchive.fixture';
import { scheduledTimetableCanonicalFixture } from '~/workflows/pull/helpers/scheduledTimetableCanonical.fixture';
import {
  finalizePull,
  insertLinesStaging,
  insertOperatorsStaging,
  insertServicesStaging,
  insertStationsStaging,
  insertTownsStaging,
  syncLines,
  syncOperatorsTownsLandmarksUpserts,
  syncServices,
  syncStationPlatformServices,
  syncStations,
} from '~/workflows/pull/helpers/stagingSync';
import { acquireOrRenewPullWorkflowLease } from '~/workflows/pull/helpers/workflowLease';
import {
  parseArrivalInputs,
  readArrivalInputHistory,
  selectArrivalInputCoverage,
} from './arrivalInputs';
import * as database from './database';
import { buildDataset } from './dataset';
import {
  DEPARTURE_PARTITION_LIMITS,
  expandDeparturePartition,
  parseDeparturePartition,
} from './departurePartition';
import { buildLineSummary, buildUptimeGraph } from './lineAnalytics';
import { buildLineOperationalFactRows } from './operationalFacts';
import { projectScheduledTimetable } from './projectScheduledTimetable';
import { queryIndexedScheduledDepartures } from './queryIndexedScheduledDepartures';
import * as liveTopology from './readLiveScheduleTopology';
import { readLiveScheduleTopology } from './readLiveScheduleTopology';
import { readStationArrivalSource } from './readStationArrivalSource';
import { retainScheduledTimetable } from './retainScheduledTimetable';
import { retentionReview } from './scheduledTimetableRetention.fixture';
import { createTimetableSelectionPolicy } from './scheduledTimetableSelection';
import {
  MAX_SCHEDULE_TOPOLOGY_MEMO_BYTES,
  readScheduleTopologyForSnapshot,
} from './scheduleTopologyCache';
import { isLineFuture, isLineOperatingNow } from './serviceOperations';
import { getStationProfileReadModel } from './stations';
import { getTownProfileReadModel } from './towns';
import { withSelectedScheduledTimetable } from './withSelectedScheduledTimetable';

const url = process.env.TEST_TIMETABLE_DATABASE_URL;
const schema = `gtfs_window_test_${randomUUID().replaceAll('-', '')}`;
const canonical = scheduledTimetableCanonicalFixture(3);
canonical.canonical.lines[0].operatingHours =
  canonical.canonical.services[0].revisions[0].operatingHours;
canonical.canonical.lines[0].serviceGroups = [
  { id: 'main', name: canonical.canonical.services[0].name },
];
canonical.canonical.services[0].groupId = 'main';
canonical.canonical.services[0].revisions[0].estimatedFrequency = {
  source: {
    url: 'https://example.com/frequency',
    description: 'Test profile',
    retrievedAt: '2026-10-24',
  },
  defaultHeadway: {
    minSeconds: 600,
    maxSeconds: 600,
    representativeSeconds: 600,
  },
  periods: [],
};
canonical.canonical.stations[0].firstLastTrain = {
  services: [
    {
      serviceId: 'service',
      times: {
        weekday: { firstTrain: '05:00:00', lastTrain: '06:00:00' },
        sunday_public_holiday: {
          firstTrain: '06:00:00',
          lastTrain: '07:00:00',
        },
      },
    },
  ],
};
canonical.canonical.stations[1].firstLastTrain =
  canonical.canonical.stations[0].firstLastTrain;
const path = canonical.canonical.services[0].revisions[0].path.stations;
path.splice(2, 0, { ...path[0] });
canonical.canonical.services[0].revisions.push({
  ...structuredClone(canonical.canonical.services[0].revisions[0]),
  id: 'historical',
  startAt: '1990-01-01',
  endAt: '1999-12-31',
});
canonical.canonical.operators.push({
  ...canonical.canonical.operators[0],
  id: 'former-operator',
});
canonical.canonical.lines[0].operators.push({
  operatorId: 'former-operator',
  startedAt: null,
  endedAt: '1999-12-31',
});
canonical.pattern.stops.splice(2, 0, { ...canonical.pattern.stops[0] });
const platforms = canonical.canonical.stations[0].layout?.platforms;
if (!platforms) {
  throw new Error('Missing fixture platforms');
}
platforms.push({ ...platforms[0], id: 'alternative' });
platforms.push({
  ...platforms[0],
  id: 'alighting',
  boardingStatus: 'alighting_only',
});
platforms[0].serviceIds = ['service'];
canonical.pattern.stops[0].platformIds = ['platform-1', 'alternative'];
canonical.pattern.stops[2].platformIds = ['alternative'];
const sequences = [
  '00001',
  '09007199254740993123',
  '09007199254740993124',
  '09007199254740993125',
];
const older = scheduledTimetableArchiveFixture('a', {
  topology: canonical.topology(),
  pattern: canonical.pattern,
  customize(timetable, metadata) {
    // Covers two active dates plus a genuinely covered zero-active date.
    metadata.feedRange.endDate = '2026-10-26';
    metadata.sourceFeedInfo[0].feed_end_date = '20261026';
    timetable.timetable.calendars[0].exceptions.push({
      date: '2026-10-25',
      available: true,
    });
    timetable.assignments[0].dateRanges = [
      { startDate: '2026-10-24', endDate: '2026-10-25' },
    ];
    const trip = timetable.timetable.trips[0];
    trip.providerTripId = '000-trip';
    trip.stopTimes = [87_000, null, 87_600, 88_000].map((seconds, index) => ({
      ...trip.stopTimes[0],
      providerTripId: trip.providerTripId,
      providerStopId: `00-stop-${index}`,
      stopSequence: sequences[index],
      arrivalSeconds: seconds,
      departureSeconds: seconds,
      timepoint: index === 1 ? 0 : 1,
    }));
    timetable.assignments[0].providerTripId = trip.providerTripId;
  },
});
older.entry.coverage = {
  sourceTripDateCount: 2,
  assignedTripDateCount: 2,
  missingTripDateCount: 0,
};
const release = JSON.parse(Buffer.from(older.files['release.json']).toString());
release.coverage = older.entry.coverage;
older.files['release.json'] = Buffer.from(JSON.stringify(release));
older.entry.releaseSha256 = hashBytes(older.files['release.json']);
const newer = scheduledTimetableArchiveFixture('b', {
  topology: canonical.topology(),
  pattern: canonical.pattern,
  customize(timetable, metadata) {
    metadata.feedRange = { startDate: '2026-10-25', endDate: '2026-10-25' };
    metadata.sourceFeedInfo[0].feed_start_date = '20261025';
    metadata.sourceFeedInfo[0].feed_end_date = '20261025';
    timetable.timetable.calendars[0].exceptions = [
      { date: '2026-10-25', available: true },
    ];
    timetable.assignments[0].dateRanges = [{ ...metadata.feedRange }];
    const trip = timetable.timetable.trips[0];
    trip.stopTimes = [900, null, 900, 1000].map((seconds, index) => ({
      ...trip.stopTimes[0],
      providerStopId: `00-stop-${index}`,
      stopSequence: sequences[index],
      arrivalSeconds: seconds,
      departureSeconds: seconds,
      timepoint: index === 3 ? 1 : 0,
    }));
  },
});
const scope = {
  stationId: 'station-1',
  lineId: 'line',
  serviceId: 'service',
  destinationStationId: 'station-3',
};
const window = {
  startInstant: '2026-10-25T00:00:00+08:00',
  endInstant: '2026-10-25T01:00:00+08:00',
};
const rollback: ScheduledTimetableRollbackOptions = {
  review: {
    schemaVersion: 1,
    documentKind: 'scheduled-timetable-rollback-review',
    from: {
      manifestSha256: newer.entry.manifestSha256,
      snapshotSha256: newer.entry.capture.sha256,
    },
    to: {
      manifestSha256: older.entry.manifestSha256,
      snapshotSha256: older.entry.capture.sha256,
    },
    dateRange: { startDate: '2026-10-25', endDate: '2026-10-25' },
    scope,
    reviewer: 'test reviewer',
    reviewedAt: '2026-10-25T00:04:00Z',
    reason: 'Synthetic exact-scope rollback review',
  },
  selectionInstant: '2026-10-25T00:05:00Z',
};
const hashed = <T extends { id: string }>(rows: T[]) =>
  rows.map((row) => ({
    ...row,
    hash: hashBytes(Buffer.from(JSON.stringify(row))),
  }));

describe.skipIf(!url)('indexed departure window', () => {
  let admin: Pool;
  let pool: Pool;
  let directory: string;
  let canonicalTopologyComplete = false;
  const queries: string[] = [];
  const db = () =>
    drizzle({
      client: pool,
      relations,
      logger: { logQuery: (query) => queries.push(query) },
    });
  const bulkTopologyQueries = () =>
    queries.filter(
      (query) =>
        query.startsWith('select ') &&
        !query.includes(' where ') &&
        /from "(?:operators|lines|line_operators|line_services|stations|station_codes|station_platforms|station_platform_services|services|service_revisions|service_revision_path_station_entries)"/.test(
          query,
        ),
    );
  const finalize = () => finalizePull(db(), { canonicalTopologyComplete });
  const options = () => ({
    ...window,
    scope,
  });
  const shared = () => ({
    ...window,
    scope,
    storeDir: join(directory, 'store'),
    dataDir: join(directory, 'data'),
  });

  beforeAll(async () => {
    admin = new Pool({ connectionString: url });
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({
      connectionString: url,
      options: `-c search_path=${schema},public`,
    });
    for (const migration of [
      '20260408231014_absurd_lenny_balinger',
      '20260518155031_curious_vision',
      '20260521104213_busy_midnight',
      '20260529122429_spicy_zombie',
      '20260711165111_freezing_fallen_one',
      '20260721025518_milky_absorbing_man',
      '20260721032337_soft_crystal',
      '20260721035821_sloppy_lady_deathstrike',
      '20260721133009_late_angel',
      '20260725161225_needy_mentallo',
      '20261024214325_superb_violations',
      '20261025200054_violet_energizer',
      '20261027152337_early_lilith',
      '20261108020149_combined_timetable_retention',
      '20261108050132_combined_departure_index',
      '20261123005213_arrival_report_destination',
      '20261226045110_minor_nebula',
    ]) {
      await pool.query(
        (
          await readFile(
            new URL(
              `../../../drizzle/${migration}/migration.sql`,
              import.meta.url,
            ),
            'utf8',
          )
        ).replaceAll('"public".', `"${schema}".`),
      );
    }
    directory = await mkdtemp(join(tmpdir(), 'mrtdown-window-test-'));
    for (const [path, bytes] of Object.entries(canonical.archive().files)) {
      const file = join(directory, path);
      await mkdir(join(file, '..'), { recursive: true });
      await writeFile(file, bytes);
    }
  });
  beforeEach(async () => {
    await pool.query('TRUNCATE scheduled_timetables, public_holidays CASCADE');
    await pool.query(
      'TRUNCATE operators, towns, lines, stations, services, metadata CASCADE',
    );
    const entities = canonical.canonical;
    await insertOperatorsStaging(db(), hashed(entities.operators));
    await insertTownsStaging(
      db(),
      hashed([{ id: 'town', name: entities.operators[0].name }]),
    );
    canonicalTopologyComplete =
      (await insertLinesStaging(db(), hashed(entities.lines))) ===
      entities.lines.length;
    await insertStationsStaging(db(), hashed(entities.stations));
    await insertServicesStaging(db(), hashed(entities.services));
    await syncOperatorsTownsLandmarksUpserts(db());
    await syncLines(db());
    await syncStations(db());
    await syncServices(db());
    await syncStationPlatformServices(db());
    await finalize();
    await rm(join(directory, 'store'), { recursive: true, force: true });
    for (const bundle of [older, newer]) {
      const retained = await retainScheduledTimetable(db(), bundle, {
        importInstant: '2026-10-25T00:03:00Z',
        sourceReview: retentionReview(
          bundle,
          bundle === newer ? older : undefined,
        ),
      });
      if (retained.status === 'blocked') {
        throw new Error(retained.blockers.join(', '));
      }
      await projectScheduledTimetable(db(), {
        manifestSha256: bundle.entry.manifestSha256,
        projectorVersion: 1,
        canonicalDataDir: shared().dataDir,
      });
      const version = join(shared().storeDir, bundle.entry.manifestSha256);
      await mkdir(version, { recursive: true });
      for (const [name, bytes] of Object.entries(bundle.files)) {
        await writeFile(join(version, name), bytes);
      }
      await writeFile(
        join(version, 'import.json'),
        JSON.stringify(retained.record),
      );
    }
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await pool?.end();
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    }
    if (directory) {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('persists normalized service groups and backfills matching service rows', async () => {
    expect(
      await db()
        .select({
          line_id: lineServiceGroupsTable.line_id,
          id: lineServiceGroupsTable.id,
        })
        .from(lineServiceGroupsTable),
    ).toEqual([{ line_id: 'line', id: 'main' }]);
    expect(
      await db()
        .select({ group_id: servicesTable.group_id })
        .from(servicesTable)
        .where(eq(servicesTable.id, 'service')),
    ).toEqual([{ group_id: 'main' }]);

    await db()
      .update(servicesTable)
      .set({ group_id: null })
      .where(eq(servicesTable.id, 'service'));
    await insertServicesStaging(
      db(),
      hashed([canonical.canonical.services[0]]),
    );
    await syncServices(db());

    expect(
      await db()
        .select({ group_id: servicesTable.group_id })
        .from(servicesTable)
        .where(eq(servicesTable.id, 'service')),
    ).toEqual([{ group_id: 'main' }]);
    await finalize();
  });

  it.skipIf(!process.env.TEST_SNAPSHOT_REDIS_URL)(
    'resumes departure publication, reuses completed projections and rejects a changed source frontier',
    async () => {
      vi.stubEnv('TIER', schema);
      vi.stubEnv('REDIS_URL', process.env.TEST_SNAPSHOT_REDIS_URL);
      vi.spyOn(database, 'getDefaultDb').mockResolvedValue(db());
      const redis = await getPageProfileRedis();
      const prefixes = [
        getSnapshotKeyPrefix('arrival-inputs'),
        getSnapshotKeyPrefix('arrival-departures'),
      ];
      const owner = randomUUID();
      const fingerprint = 'a'.repeat(64);
      try {
        await completePageProfileGeneration(db(), 'departures-fixture');
        await recordCanonicalManifestFingerprint(db(), fingerprint);
        await publishArrivalInputSnapshot();
        await acquireOrRenewPullWorkflowLease(db(), owner);
        const prepare = arrivalDepartureStore.prepare;
        const spy = vi.spyOn(arrivalDepartureStore, 'prepare');
        spy
          .mockImplementationOnce(prepare)
          .mockRejectedValueOnce(Error('interrupted write'));
        const outputs = new Map<string, unknown>();
        const run = async <T>(
          name: string,
          callback: () => Promise<T>,
        ): Promise<T> => {
          if (!outputs.has(name))
            outputs.set(name, JSON.parse(JSON.stringify(await callback())));
          return outputs.get(name) as T;
        };
        await expect(
          publishArrivalDepartures(run, owner, fingerprint),
        ).rejects.toThrow('interrupted write');
        expect(
          (await arrivalDepartureStore.manifest.head()).value,
        ).toBeUndefined();
        const prepared = spy.mock.calls[0][0];
        spy.mockImplementation(prepare);
        await publishArrivalDepartures(run, owner, fingerprint);
        // A failed batch retries its earlier content-addressed preparations.
        expect(
          spy.mock.calls.filter(
            ([part]) =>
              part.projectionId === prepared.projectionId &&
              part.stationId === prepared.stationId,
          ),
        ).toHaveLength(2);
        let published = await arrivalDepartureStore.manifest.read();
        if (!published) throw Error('Missing departure manifest');
        expect(await arrivalDepartureStore.ready(published)).toBe(true);
        for (const ref of published.inputs.partitions) {
          const encoded = await redis.getrange(
            `${prefixes[1]}:partition:${ref.sha256}`,
            0,
            DEPARTURE_PARTITION_LIMITS.encodedBytes,
          );
          const partition = decodeSnapshotPayload(
            encoded,
            ref.sha256,
            parseDeparturePartition,
            DEPARTURE_PARTITION_LIMITS,
          );
          expect(partition).toMatchObject({
            projectionId: ref.projectionId,
            stationId: ref.stationId,
          });
          const [source] = await db()
            .select()
            .from(occurrences)
            .where(
              and(
                eq(occurrences.projection_id, ref.projectionId),
                eq(occurrences.station_id, ref.stationId),
              ),
            )
            .limit(1);
          if (source) {
            const {
              service_id,
              revision_id,
              platform_ids,
              arrival_instant: _arrival,
              departure_instant: _departure,
              ...call
            } = source;
            expect([...expandDeparturePartition(partition)]).toContainEqual(
              expect.objectContaining({
                ...call,
                boardingByService: [
                  {
                    serviceId: service_id,
                    revisionId: revision_id,
                    platformIds: platform_ids,
                  },
                ],
              }),
            );
          }
        }

        // A new canonical generation can change issues without changing a timetable.
        const nextFingerprint = 'b'.repeat(64);
        await completePageProfileGeneration(db(), 'issues-update');
        await publishArrivalInputSnapshot(nextFingerprint);
        outputs.clear();
        queries.length = 0;
        spy.mockClear();
        await publishArrivalDepartures(run, owner, nextFingerprint);
        expect(spy).not.toHaveBeenCalled();
        expect(
          queries.some((query) => query.includes('departure_occurrences')),
        ).toBe(false);
        published = await arrivalDepartureStore.manifest.read();
        if (!published) throw Error('Missing reused departure manifest');
        expect(published.value.generation).toBe('issues-update');
        expect(published.value.fingerprint).toBe(nextFingerprint);

        // Verify bytes before reusing them; repair only the damaged partition.
        const damaged = published.inputs.partitions[0];
        await redis.set(
          `${prefixes[1]}:partition:${damaged.sha256}`,
          'corrupt',
        );
        outputs.clear();
        await publishArrivalDepartures(run, owner, nextFingerprint);
        expect(spy).toHaveBeenCalledTimes(1);
        expect(spy.mock.calls[0][0]).toMatchObject({
          projectionId: damaged.projectionId,
          stationId: damaged.stationId,
        });
        published = await arrivalDepartureStore.manifest.read();
        if (!published) throw Error('Missing repaired departure manifest');

        // Reusing the maximum supported partition count must fit the same plan budget.
        const metadata = await arrivalInputSnapshotStore.read();
        if (!metadata) throw Error('Missing arrival metadata');
        const previousParts = published.inputs.partitions;
        const largeParts = Array.from(
          { length: MAX_DEPARTURE_PARTITIONS },
          (_, index) => ({
            ...previousParts[index % previousParts.length],
            stationId: `station-${index}`,
          }),
        );
        vi.spyOn(arrivalInputSnapshotStore, 'read').mockResolvedValueOnce({
          ...metadata,
          inputs: {
            ...metadata.inputs,
            scopes: largeParts.map((ref) => ({
              ...metadata.inputs.scopes[0],
              projection_id: ref.projectionId,
              station_id: ref.stationId,
            })),
          },
        });
        vi.spyOn(arrivalDepartureStore.manifest, 'read').mockResolvedValueOnce({
          ...published,
          inputs: { ...published.inputs, partitions: largeParts },
        });
        const readPart = vi
          .spyOn(arrivalDepartureStore, 'read')
          .mockImplementation(async (ref) => ({ ...ref, calls: [] }));
        let planBytes = 0;
        await expect(
          publishArrivalDepartures(
            async (_name, callback) => {
              const plan = await callback();
              planBytes = Buffer.byteLength(JSON.stringify(plan));
              throw Error('plan inspected');
            },
            owner,
            nextFingerprint,
          ),
        ).rejects.toThrow('plan inspected');
        expect(readPart).toHaveBeenCalledTimes(MAX_DEPARTURE_PARTITIONS);
        expect(planBytes).toBeLessThanOrEqual(256 * 1024);
        readPart.mockRestore();

        // A same-ID rebuild changes completion and must not reuse its old bytes.
        await db()
          .update(projections)
          .set({ completed_at: '2026-10-27T00:00:00Z' })
          .where(eq(projections.id, damaged.projectionId));
        await publishArrivalInputSnapshot(nextFingerprint);
        outputs.clear();
        spy.mockImplementationOnce(async (partition, remaining) => {
          const result = await prepare(partition, remaining);
          await db()
            .update(projections)
            .set({ completed_at: '2026-10-28T00:00:00Z' })
            .where(eq(projections.id, partition.projectionId));
          return result;
        });
        await expect(
          publishArrivalDepartures(run, owner, nextFingerprint),
        ).rejects.toThrow('projection changed');
        expect((await arrivalDepartureStore.manifest.head()).raw).toEqual(
          published.raw,
        );
        await expect(
          publishArrivalDepartures(
            async (_name, callback) => callback(),
            'wrong-owner',
            nextFingerprint,
          ),
        ).rejects.toThrow('lease lost');
      } finally {
        for (const prefix of prefixes) {
          const keys = await redis.keys(`${prefix}:*`);
          if (keys.length) await redis.del(...keys);
        }
      }
    },
  );

  it.skipIf(!process.env.TEST_SNAPSHOT_REDIS_URL)(
    'publishes reusable arrival metadata and retains the head across interrupted rebuilds',
    async () => {
      vi.stubEnv('TIER', schema);
      vi.stubEnv('REDIS_URL', process.env.TEST_SNAPSHOT_REDIS_URL);
      vi.spyOn(database, 'getDefaultDb').mockResolvedValue(db());
      const redis = await getPageProfileRedis();
      const prefix = getSnapshotKeyPrefix('arrival-inputs');
      try {
        await completePageProfileGeneration(db(), 'arrival-fixture');
        await recordCanonicalManifestFingerprint(db(), 'a'.repeat(64));
        const dates = ['2026-10-24', '2026-10-25', '2026-10-26', '2026-10-27'];
        const expected = [];
        for (const serviceDate of dates) {
          expected.push(
            await withSelectedScheduledTimetable(
              db(),
              { scope, serviceDate },
              async (_tx, selection) => selection,
            ),
          );
        }
        await publishArrivalInputSnapshot();
        const before = (await arrivalInputSnapshotStore.head()).raw;
        queries.length = 0;
        vi.mocked(database.getDefaultDb).mockRejectedValue(
          Error('Snapshot reuse must not open SQL'),
        );
        const cold = createPublishedSnapshotStore(
          getPageProfileRedis,
          'arrival-inputs',
          parseArrivalInputs,
        );
        const snapshot = await cold.read();
        if (!snapshot) throw Error('Arrival snapshot missing');
        const policy = createTimetableSelectionPolicy({
          scope,
          topology: snapshot.inputs.topology,
          history: readArrivalInputHistory(snapshot.inputs),
          indexed: snapshot.inputs.projections,
          loopRevisions: [],
        });
        for (const [index, date] of dates.entries()) {
          expect(
            policy.select(
              date,
              selectArrivalInputCoverage(snapshot.inputs, scope, date),
            ),
          ).toEqual(expected[index]);
        }
        // A day count without a matching scope is uncovered, not an absent day.
        const uncovered = policy.select(
          '2026-10-25',
          selectArrivalInputCoverage(
            { ...snapshot.inputs, scopes: [] },
            scope,
            '2026-10-25',
          ),
        );
        expect(uncovered.selected).toBeNull();
        expect(uncovered.attempts[0].reason).toBe('scope-not-covered');
        expect(queries).toEqual([]);
        expect(
          snapshot.inputs.stationNames.find((row) => row.id === scope.stationId)
            ?.name,
        ).toEqual(canonical.canonical.stations[0].name);
        const corrupt = structuredClone(snapshot.inputs);
        corrupt.history[0].manifestBase64 =
          Buffer.from('{}').toString('base64');
        expect(() => parseArrivalInputs(corrupt)).toThrow(
          'manifest does not match',
        );

        vi.mocked(database.getDefaultDb).mockResolvedValue(db());
        await db()
          .update(projections)
          .set({ completed_at: null })
          .where(eq(projections.manifest_sha256, newer.entry.manifestSha256));
        await expect(publishArrivalInputSnapshot()).rejects.toThrow(
          'completed timetable projections',
        );
        expect((await arrivalInputSnapshotStore.head()).raw).toEqual(before);
        await markPageProfilesUpdating(db());
        await expect(publishArrivalInputSnapshot()).rejects.toThrow(
          'completed canonical inputs',
        );
        expect((await arrivalInputSnapshotStore.head()).raw).toEqual(before);
      } finally {
        const keys = await redis.keys(`${prefix}:*`);
        if (keys.length) await redis.del(...keys);
        await redis.quit();
      }
    },
  );

  describe.skipIf(!process.env.TEST_SNAPSHOT_REDIS_URL)(
    'published public arrivals',
    () => {
      let redis: Awaited<ReturnType<typeof getPageProfileRedis>>;
      const fingerprint = 'a'.repeat(64);
      const owner = randomUUID();
      const prefixes = () => [
        getSnapshotKeyPrefix('arrival-inputs'),
        getSnapshotKeyPrefix('arrival-departures'),
      ];
      const handler = (
        arrivalRoute as unknown as {
          options: {
            server: {
              handlers: {
                GET: (args: {
                  params: { stationId: string };
                  request: Request;
                }) => Promise<Response>;
              };
            };
          };
        }
      ).options.server.handlers.GET;
      const request = async (instant: string, platformId?: string) => {
        vi.spyOn(Temporal.Now, 'instant').mockReturnValue(
          Temporal.Instant.from(instant),
        );
        const search = new URLSearchParams({
          lineId: scope.lineId,
          serviceId: scope.serviceId,
          destinationStationId: scope.destinationStationId,
          ...(platformId && { platformId }),
        });
        return handler({
          params: { stationId: scope.stationId },
          request: new Request(
            `http://localhost/api/stations/${scope.stationId}/arrivals/v2?${search}`,
          ),
        });
      };
      beforeEach(async () => {
        vi.stubEnv('TIER', schema);
        vi.stubEnv('REDIS_URL', process.env.TEST_SNAPSHOT_REDIS_URL);
        vi.spyOn(database, 'getDefaultDb').mockResolvedValue(db());
        redis = await getPageProfileRedis();
        await completePageProfileGeneration(db(), 'public-arrivals-fixture');
        await recordCanonicalManifestFingerprint(db(), fingerprint);
        await publishArrivalInputSnapshot();
        await pool.query('TRUNCATE workflow_leases');
        expect(await acquireOrRenewPullWorkflowLease(db(), owner)).toBe(true);
        await publishArrivalDepartures(
          async (_name, callback) => callback(),
          owner,
          fingerprint,
        );
        // Seed at the fixture clock so the initialized-empty result is authoritative.
        vi.spyOn(Date, 'now').mockReturnValue(Date.parse(window.startInstant));
        await reportCache.repairArrivalReportCache(db());
        vi.spyOn(appDatabase, 'getDb').mockImplementation(() => {
          throw Error('Public cache hit must not open SQL');
        });
        vi.mocked(database.getDefaultDb).mockRejectedValue(
          Error('Cache hit must not open default SQL'),
        );
        // Fresh stores exercise cold decoding, then their ordinary memory path.
        vi.spyOn(arrivalInputSnapshotStore, 'readSelected').mockImplementation(
          createPublishedSnapshotStore(
            getPageProfileRedis,
            'arrival-inputs',
            parseArrivalInputs,
          ).readSelected,
        );
        vi.spyOn(arrivalDepartureStore.manifest, 'read').mockImplementation(
          createArrivalDepartureStore(getPageProfileRedis).manifest.read,
        );
      });
      afterEach(async () => {
        for (const prefix of prefixes()) {
          const keys = await redis.keys(`${prefix}:*`);
          if (keys.length) await redis.del(...keys);
        }
        await redis.del(`mrtdown:${schema}:arrival-reports:v1`);
        await redis.quit();
      });

      it('copies only station coverage while retaining every date and boarding alternative', async () => {
        const full = await arrivalInputSnapshotStore.read();
        if (!full) throw Error('Missing arrival metadata');
        expect(
          full.inputs.scopes.some((row) => row.station_id !== scope.stationId),
        ).toBe(true);
        const published = await readPublishedStationArrivals({
          scope,
          referenceInstant: window.startInstant,
          endInstant: window.endInstant,
        });
        expect(published?.inputs).toEqual({
          ...full.inputs,
          scopes: full.inputs.scopes.filter(
            (row) => row.station_id === scope.stationId,
          ),
        });
        expect(appDatabase.getDb).not.toHaveBeenCalled();
      });

      it('serves complete cold/warm responses through midnight, 24+ tails, empty coverage and report expiry without SQL', async () => {
        for (const instant of [
          '2026-10-24T15:59:59.500Z',
          window.startInstant,
          '2026-10-24T16:15:00.000000001Z',
          '2026-10-26T04:00:00Z',
        ]) {
          const reference = Temporal.Instant.from(instant);
          const expected = serializeStationArrivalsV2(
            await readStationArrivalSource(db(), {
              scope,
              referenceInstant: reference.toString(),
              endInstant: reference.add({ minutes: 60 }).toString(),
              limit: 20,
            }),
          );
          queries.length = 0;
          for (let repeat = 0; repeat < 2; repeat++) {
            const response = await request(instant);
            expect(response.status).toBe(200);
            expect(response.headers.get('cache-control')).toBe('no-store');
            expect(await response.json()).toEqual({
              success: true,
              data: expected,
            });
          }
          expect(queries).toEqual([]);
        }
        const reportKey = `mrtdown:${schema}:arrival-reports:v1`;
        await redis.hset(
          reportKey,
          JSON.stringify([scope.stationId, scope.serviceId]),
          JSON.stringify([
            {
              reportedAt: '2026-10-24T16:00:00Z',
              minutes: 0,
              destinationStationId: scope.destinationStationId,
            },
          ]),
        );
        queries.length = 0;
        expect(
          (await (await request(window.startInstant)).json()).data
            .recentCrowdArrival,
        ).toBeDefined();
        expect(
          (await (await request('2026-10-24T16:01:00Z')).json()).data
            .recentCrowdArrival,
        ).toBeUndefined();
        await redis.del(reportKey);
        expect((await request(window.startInstant)).status).toBe(200);
        expect((await request(window.startInstant, 'platform-1')).status).toBe(
          200,
        );
        expect(appDatabase.getDb).not.toHaveBeenCalled();
        expect(queries).toEqual([]);

        // Republish a coverage change; clock-based assembly must follow the new
        // coherent metadata/manifest pair rather than retaining a response memo.
        await db()
          .update(days)
          .set({ unassigned_active_trip_count: 1 })
          .where(sql`${days.active_trip_count} > 0`);
        vi.mocked(database.getDefaultDb).mockResolvedValue(db());
        await publishArrivalInputSnapshot();
        await publishArrivalDepartures(
          async (_name, callback) => callback(),
          owner,
          fingerprint,
        );
        const expected = serializeStationArrivalsV2(
          await readStationArrivalSource(db(), {
            scope,
            referenceInstant: Temporal.Instant.from(
              window.startInstant,
            ).toString(),
            endInstant: Temporal.Instant.from(window.endInstant).toString(),
            limit: 20,
          }),
        );
        queries.length = 0;
        expect(await (await request(window.startInstant)).json()).toEqual({
          success: true,
          data: expected,
        });
        expect(appDatabase.getDb).not.toHaveBeenCalled();
        expect(queries).toEqual([]);
      });

      it('checks generation only after scope rejection and recovers a newly promoted platform before publication', async () => {
        vi.mocked(appDatabase.getDb).mockReturnValue(db());
        queries.length = 0;
        expect(
          (await request(window.startInstant, 'new-platform')).status,
        ).toBe(400);
        expect(queries).toHaveLength(1); // Current generation confirms the cached rejection.
        await db().insert(stationPlatformsTable).values({
          station_id: scope.stationId,
          platform_id: 'new-platform',
          label: 'New',
          line_id: scope.lineId,
          last_updated: '2026-10-25',
        });
        await markPageProfilesUpdating(db());
        await finalize();
        expect(
          (await request(window.startInstant, 'new-platform')).status,
        ).toBe(200);
        await completePageProfileGeneration(db(), 'new-unpublished-generation');
        expect(
          (await request(window.startInstant, 'new-platform')).status,
        ).toBe(200);
        expect(
          (await request(window.startInstant, 'still-unknown')).status,
        ).toBe(400);
        // Valid scopes continue using the preceding coherent publication, even
        // while the SQL generation has advanced and publication is still pending.
        vi.mocked(appDatabase.getDb)
          .mockClear()
          .mockImplementation(() => {
            throw Error('SQL disabled');
          });
        queries.length = 0;
        expect((await request(window.startInstant)).status).toBe(200);
        expect(appDatabase.getDb).not.toHaveBeenCalled();
        expect(queries).toEqual([]);
      });

      it('selects SQL recovery for incoherent, missing or corrupt required inputs and retains canonical validation', async () => {
        const options = {
          scope,
          referenceInstant: window.startInstant,
          endInstant: window.endInstant,
        };
        vi.mocked(appDatabase.getDb).mockReturnValue(db());
        await expect(
          readPublishedStationArrivals({
            ...options,
            scope: { ...scope, platformId: 'unknown' },
          }),
        ).rejects.toThrow('platform');
        await expect(
          readPublishedStationArrivals({ ...options, loop: true }),
        ).rejects.toThrow('Loop');
        vi.mocked(appDatabase.getDb)
          .mockClear()
          .mockImplementation(() => {
            throw Error('SQL disabled');
          });
        const metadata = await arrivalInputSnapshotStore.read();
        const published = await arrivalDepartureStore.manifest.read();
        if (!metadata || !published) throw Error('Missing published fixture');
        vi.spyOn(console, 'error').mockImplementation(() => {});
        for (const value of [
          { ...published.value, generation: 'other' },
          { ...published.value, fingerprint: 'b'.repeat(64) },
        ]) {
          await redis.set(`${prefixes()[1]}:active`, JSON.stringify(value));
          expect((await request(window.startInstant)).status).toBe(500);
        }
        await redis.set(`${prefixes()[1]}:active`, published.raw);
        const ref = published.inputs.partitions.find(
          (ref) => ref.stationId === scope.stationId,
        );
        if (!ref) throw Error('Missing partition');
        const key = `${prefixes()[1]}:partition:${ref.sha256}`;
        const part = await redis.get(key);
        await redis.del(key);
        expect((await request(window.startInstant)).status).toBe(500);
        await redis.set(key, 'corrupt');
        expect((await request(window.startInstant)).status).toBe(500);
        if (!part) throw Error('Missing partition bytes');
        await redis.set(key, part);
        await arrivalDepartureStore.manifest.publish(
          published.raw,
          { ...published.inputs, arrivalInputsSha256: 'f'.repeat(64) },
          published.value.generation,
          fingerprint,
        );
        expect((await request(window.startInstant)).status).toBe(500);
        await redis.del(`${prefixes()[0]}:active`);
        expect((await request(window.startInstant)).status).toBe(500);
        expect(appDatabase.getDb).toHaveBeenCalledTimes(6);
        vi.mocked(appDatabase.getDb).mockReturnValue(db());
        expect((await request(window.startInstant)).status).toBe(200);
      });
    },
  );

  describe.skipIf(!process.env.TEST_SNAPSHOT_REDIS_URL)(
    'recent arrival report inputs',
    () => {
      const noSql = () => {
        throw Error('Report hit must not open SQL');
      };
      const at = '2026-11-22T15:59:00.000Z';
      const later = (seconds = 0) =>
        new Date(Date.parse(at) + seconds * 1000).toISOString();
      let redis: Awaited<ReturnType<typeof getPageProfileRedis>>;
      const reportKey = `mrtdown:${schema}:arrival-reports:v1`;
      const sqlRead = async (instant: string) => {
        const configured = process.env.REDIS_URL;
        vi.stubEnv('REDIS_URL', undefined);
        try {
          return await getRecentCrowdArrival(db(), scope, instant);
        } finally {
          vi.stubEnv('REDIS_URL', configured);
        }
      };
      beforeEach(async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(at);
        vi.stubEnv('TIER', schema);
        vi.stubEnv('REDIS_URL', process.env.TEST_SNAPSHOT_REDIS_URL);
        vi.spyOn(database, 'getDefaultDb').mockResolvedValue(db());
        redis = await getPageProfileRedis();
        await completePageProfileGeneration(db(), 'reports-fixture');
        await recordCanonicalManifestFingerprint(db(), 'a'.repeat(64));
        await publishArrivalInputSnapshot();
        await reportCache.repairArrivalReportCache(db());
      });
      afterEach(async () => {
        vi.useRealTimers();
        const keys = await redis.keys(
          `${getSnapshotKeyPrefix('arrival-inputs')}:*`,
        );
        await redis.del(reportKey, ...keys);
        await redis.quit();
      });

      it('replaces authoritative empty after commits, fences delayed publication and repairs a failed publication', async () => {
        expect(await getRecentCrowdArrival(noSql, scope, at)).toBeUndefined();
        const actualRepair = reportCache.repairArrivalReportCache;
        const started = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        vi.spyOn(
          reportCache,
          'repairArrivalReportCache',
        ).mockImplementationOnce(async (database) => {
          started.resolve();
          await resume.promise;
          return actualRepair(database);
        });
        const first = submitCrowdArrival(
          db(),
          { ...scope, minutesToArrival: 3 },
          'first',
        );
        await started.promise;
        vi.setSystemTime(later(1));
        await submitCrowdArrival(
          db(),
          { ...scope, minutesToArrival: 1 },
          'second',
        );
        resume.resolve();
        await first;
        const expected = await sqlRead(later(1));
        expect(expected?.expectedAt).toBe(later(61));
        queries.length = 0;
        expect(await getRecentCrowdArrival(noSql, scope, later(1))).toEqual(
          expected,
        );
        expect(queries).toEqual([]);

        vi.spyOn(console, 'error').mockImplementation(() => {});
        const publisher = redis.duplicate();
        vi.spyOn(redis, 'duplicate').mockReturnValueOnce(publisher);
        const watch = publisher.watch.bind(publisher);
        vi.spyOn(publisher, 'watch').mockImplementationOnce(async (key) => {
          const result = await watch(key);
          await reportCache.invalidateArrivalReportCache();
          return result;
        });
        vi.setSystemTime(later(2));
        await submitCrowdArrival(
          db(),
          { ...scope, minutesToArrival: 2 },
          'third',
        );
        expect(
          await reportCache.readCachedCrowdArrival(scope, later(2)),
        ).toEqual({ status: 'missing' });
        // A normal SQL fallback repairs the dirty cache; a later hit needs no DB.
        expect(
          (await getRecentCrowdArrival(db(), scope, later(2)))?.expectedAt,
        ).toBe(later(122));
        expect(
          (await getRecentCrowdArrival(noSql, scope, later(2)))?.expectedAt,
        ).toBe(later(122));
        vi.spyOn(
          reportCache,
          'invalidateArrivalReportCache',
        ).mockRejectedValueOnce(Error('Redis unavailable'));
        await expect(
          submitCrowdArrival(db(), { ...scope, minutesToArrival: 9 }, 'failed'),
        ).rejects.toThrow('Redis unavailable');
        expect(await db().select().from(crowdArrivalReportsTable)).toHaveLength(
          3,
        );
        await redis.del(reportKey);
        expect(
          await reportCache.readCachedCrowdArrival(scope, later(2)),
        ).toEqual({ status: 'missing' });
        await reportCache.repairArrivalReportCache(db());
        expect(await getRecentCrowdArrival(noSql, scope, later(2))).toEqual(
          await sqlRead(later(2)),
        );
      });

      it('keeps the submitted destination through cache publication while timetable metadata lags', async () => {
        await submitCrowdArrival(
          db(),
          { ...scope, minutesToArrival: 4 },
          'old-branch',
        );
        const old = await arrivalInputSnapshotStore.read();
        if (!old) throw Error('Missing metadata fixture');
        const other = { ...scope, destinationStationId: 'station-2' };
        await db()
          .update(serviceRevisionPathStationEntriesTable)
          .set({ station_id: other.destinationStationId })
          .where(
            eq(
              serviceRevisionPathStationEntriesTable.station_id,
              scope.destinationStationId,
            ),
          );
        vi.setSystemTime(later(1));
        await submitCrowdArrival(
          db(),
          { ...other, minutesToArrival: 3 },
          'new-branch',
        );
        const [row] = await db()
          .select()
          .from(crowdArrivalReportsTable)
          .where(eq(crowdArrivalReportsTable.reporter_hash, 'new-branch'));
        expect(row.destination_station_id).toBe(other.destinationStationId);
        queries.length = 0;
        const options = {
          sqlFallback: false as const,
          arrivalInputs: old.inputs,
        };
        expect(
          await getRecentCrowdArrival(noSql, scope, later(1), options),
        ).toBeUndefined();
        expect(
          await getRecentCrowdArrival(noSql, other, later(1), options),
        ).toBeUndefined();
        expect(queries).toEqual([]);
        expect(await sqlRead(later(1))).toBeUndefined();
        // Legacy cached rows have no proven branch identity. They suppress older
        // rows without asking SQL to reconstruct a potentially changed branch.
        await redis.hset(
          reportKey,
          JSON.stringify([scope.stationId, scope.serviceId]),
          JSON.stringify([
            { reportedAt: later(1), minutes: 3 },
            {
              reportedAt: at,
              minutes: 4,
              destinationStationId: scope.destinationStationId,
            },
          ]),
        );
        queries.length = 0;
        expect(
          await getRecentCrowdArrival(noSql, scope, later(1), options),
        ).toBeUndefined();
        expect(queries).toEqual([]);
      });

      it('selects the latest timestamp/id before expiry, never resurrects an older signal and stays empty as the clock advances', async () => {
        await db()
          .insert(crowdArrivalReportsTable)
          .values(
            [
              { id: 'older', reported_at: later(-30), minutes_to_arrival: 5 },
              { id: 'a', reported_at: at, minutes_to_arrival: 4 },
              { id: 'z', reported_at: at, minutes_to_arrival: 0 },
              { id: 'future', reported_at: later(240), minutes_to_arrival: 0 },
            ].map((row) => ({
              ...row,
              station_id: scope.stationId,
              service_id: scope.serviceId,
              destination_station_id: scope.destinationStationId,
              reporter_hash: row.id,
            })),
          );
        await reportCache.repairArrivalReportCache(db());
        expect(
          (await getRecentCrowdArrival(noSql, scope, at))?.expectedAt,
        ).toBe(at);
        for (const seconds of [60, 61, 240, 300, 600]) {
          const expected = await sqlRead(later(seconds));
          queries.length = 0;
          expect(
            await getRecentCrowdArrival(noSql, scope, later(seconds)),
          ).toEqual(expected);
          expect(queries).toEqual([]);
        }
        expect(
          await getRecentCrowdArrival(noSql, scope, later(61)),
        ).toBeUndefined();
      });

      it('rechecks both Singapore dates and newly published revision recency/topology without a report write', async () => {
        await submitCrowdArrival(
          db(),
          { ...scope, minutesToArrival: 4 },
          'midnight',
        );
        expect(await getRecentCrowdArrival(noSql, scope, at)).toBeDefined();
        const current = canonical.canonical.services[0].revisions[0];
        const publishChangedTopology = async () => {
          await finalize();
          await completePageProfileGeneration(db(), randomUUID());
          await publishArrivalInputSnapshot();
        };
        // Two active revisions share a start date: updated_at wins ahead of id.
        await db()
          .insert(serviceRevisionsTable)
          .values({
            service_id: scope.serviceId,
            id: 'aaa-newer',
            operating_hours: current.operatingHours,
            start_at: current.startAt,
            end_at: null,
            updated_at: new Date('2027-01-01'),
          });
        await db().insert(serviceRevisionPathStationEntriesTable).values({
          service_id: scope.serviceId,
          service_revision_id: 'aaa-newer',
          path_index: 0,
          station_id: scope.destinationStationId,
          display_code: 'terminal',
        });
        await publishChangedTopology();
        expect(await getRecentCrowdArrival(noSql, scope, at)).toEqual(
          await sqlRead(at),
        );
        expect(await getRecentCrowdArrival(noSql, scope, at)).toBeUndefined();
        await db()
          .update(serviceRevisionsTable)
          .set({ start_at: '2026-11-23' })
          .where(eq(serviceRevisionsTable.id, 'aaa-newer'));
        await publishChangedTopology();
        expect(await getRecentCrowdArrival(noSql, scope, at)).toBeDefined();
        expect(await getRecentCrowdArrival(noSql, scope, later(61))).toEqual(
          await sqlRead(later(61)),
        );
        expect(
          await getRecentCrowdArrival(noSql, scope, later(61)),
        ).toBeUndefined();
        // The report-date scope must also remain valid if a new topology corrects it.
        await db()
          .update(serviceRevisionsTable)
          .set({ start_at: '2026-11-22', end_at: '2026-11-23' })
          .where(eq(serviceRevisionsTable.id, 'aaa-newer'));
        await publishChangedTopology();
        expect(
          await getRecentCrowdArrival(noSql, scope, later(61)),
        ).toBeUndefined();
      });
    },
  );

  it('reads real scheduled arrivals and display metadata in the same snapshot, including complete empty coverage', async () => {
    const request = {
      scope,
      referenceInstant: window.startInstant,
      endInstant: window.endInstant,
    };
    const before = await readStationArrivalSource(db(), request);
    expect(before).toMatchObject({ source: 'scheduled', reason: 'complete' });
    const timings = before.scheduled.lines[0].arrivalTimings;
    expect(timings).toHaveLength(2);
    expect(timings[0]).toMatchObject({
      destinationCode: 'T3',
      destinationName: canonical.canonical.stations[2].name,
      platformIds: ['alternative', 'platform-1'],
      platformLabels: ['A', 'A'],
    });
    expect(timings[0].departures[1]).toMatchObject({
      basis: 'scheduled',
      precision: 'approximate',
      time: '2026-10-24T16:15:00Z',
      manifestSha256: newer.entry.manifestSha256,
    });
    expect(timings.flatMap(({ departures }) => departures)).toHaveLength(4);
    expect(
      await readStationArrivalSource(db(), {
        scope,
        referenceInstant: '2026-10-26T12:00:00+08:00',
        endInstant: '2026-10-26T13:00:00+08:00',
      }),
    ).toMatchObject({
      source: 'scheduled',
      reason: 'complete',
      scheduled: { lines: [{ arrivalTimings: [] }] },
    });
    const concurrent = await readStationArrivalSource(db(), {
      ...request,
      readCanonicalTopology: async (tx) => {
        const topology = await readLiveScheduleTopology(tx);
        await db()
          .update(stationsTable)
          .set({
            name: {
              ...canonical.canonical.stations[0].name,
              'en-SG': 'Changed destination',
            },
          });
        await db()
          .update(servicesTable)
          .set({
            name: {
              ...canonical.canonical.services[0].name,
              'en-SG': 'Changed service',
            },
          });
        await db()
          .update(stationPlatformsTable)
          .set({ label: 'Changed platform' });
        await db().delete(projections);
        await db().delete(timetables);
        return topology;
      },
    });
    expect(concurrent).toEqual(before);
  });

  it('returns unavailable without retained timetables despite canonical frequency metadata', async () => {
    await db().delete(projections);
    await db().delete(timetables);
    expect(
      canonical.canonical.services[0].revisions[0].estimatedFrequency,
    ).toBeTruthy();
    const actual = await readStationArrivalSource(db(), {
      scope: { ...scope, stationId: 'station-2' },
      referenceInstant: '2026-10-26T05:04:00+08:00',
      endInstant: '2026-10-26T05:30:00+08:00',
    });
    expect(actual).toMatchObject({
      source: 'unavailable',
      reason: 'timetable-unavailable',
    });
    expect(actual.scheduled.lines[0].arrivalTimings).toEqual([]);
    expect(actual).not.toHaveProperty('frequency');
    const defaultDb = vi
      .spyOn(database, 'getDefaultDb')
      .mockResolvedValue(db());
    try {
      const profile = await getStationProfileReadModel('station-2');
      const branches = profile.data.arrivalLines.flatMap(
        ({ arrivalTimings }) => arrivalTimings,
      );
      expect(branches.length).toBeGreaterThan(0);
      expect(branches[0]).toMatchObject({
        serviceId: scope.serviceId,
        lineId: scope.lineId,
      });
      for (const branch of branches) {
        expect(branch).not.toHaveProperty('departures');
        expect(branch).not.toHaveProperty('firstTrainTime');
        expect(branch).not.toHaveProperty('isServiceEnded');
      }
    } finally {
      defaultDb.mockRestore();
    }
  });

  it('lists departures only where the service continues past the station', async () => {
    const defaultDb = vi
      .spyOn(database, 'getDefaultDb')
      .mockResolvedValue(db());
    try {
      const terminal = await getStationProfileReadModel('T3');
      expect(terminal.data.arrivalLines).toEqual([]);

      const firstStop = await getStationProfileReadModel(scope.stationId);
      expect(firstStop.data.arrivalLines[0].arrivalTimings).toMatchObject([
        { destinationStationId: scope.destinationStationId },
      ]);

      await db().insert(serviceRevisionPathStationEntriesTable).values({
        service_revision_id: canonical.canonical.services[0].revisions[0].id,
        service_id: scope.serviceId,
        station_id: scope.stationId,
        display_code: 'T1',
        path_index: path.length,
      });
      const loop = await getStationProfileReadModel(scope.stationId);
      expect(loop.data.arrivalLines[0].arrivalTimings).toMatchObject([
        { destinationStationId: scope.stationId },
      ]);
    } finally {
      defaultDb.mockRestore();
    }
  });

  it('keeps partial schedules, rejects unavailable projections and uncovered scopes, and propagates promotion errors', async () => {
    const request = {
      scope,
      referenceInstant: window.startInstant,
      endInstant: window.endInstant,
    };
    await db()
      .update(days)
      .set({ unassigned_active_trip_count: 1 })
      .where(eq(days.service_date, '2026-10-24'));
    const partial = await readStationArrivalSource(db(), request);
    expect(partial).toMatchObject({
      source: 'scheduled',
      reason: 'incomplete',
      scheduled: { complete: false },
    });
    expect(
      partial.scheduled.lines[0].arrivalTimings.flatMap(
        ({ departures }) => departures,
      ),
    ).toHaveLength(2);
    await db().update(projections).set({ completed_at: null });
    expect(await readStationArrivalSource(db(), request)).toMatchObject({
      source: 'unavailable',
      reason: 'timetable-unavailable',
    });
    await db()
      .update(timetables)
      .set({ manifest_bytes: Buffer.from('{}') });
    await expect(readStationArrivalSource(db(), request)).rejects.toThrow();
    await db().delete(projections);
    await db().delete(timetables);
    expect(
      await readStationArrivalSource(db(), {
        ...request,
        scope: { ...scope, platformId: 'platform-1' },
      }),
    ).toMatchObject({ source: 'unavailable', reason: 'timetable-unavailable' });
    const morning = {
      ...request,
      scope: { ...scope, stationId: 'station-2' },
      referenceInstant: '2026-10-26T05:04:00+08:00',
      endInstant: '2026-10-26T05:30:00+08:00',
    };
    expect(
      await readStationArrivalSource(db(), {
        ...morning,
        scope: { ...morning.scope, destinationStationId: 'station-1' },
      }),
    ).toMatchObject({ source: 'unavailable', reason: 'timetable-unavailable' });
    expect(await readStationArrivalSource(db(), morning)).toMatchObject({
      source: 'unavailable',
      reason: 'timetable-unavailable',
    });
    await db()
      .update(serviceRevisionsTable)
      .set({ start_at: '2026-10-26' })
      .where(eq(serviceRevisionsTable.id, 'revision'));
    expect(await readStationArrivalSource(db(), morning)).toMatchObject({
      source: 'unavailable',
      reason: 'timetable-unavailable',
    });
    await db().delete(metadataTable);
    await expect(readStationArrivalSource(db(), morning)).rejects.toThrow(
      'completed promotion',
    );
  });

  it('merges previous-day 24+ and current-day departures before limiting, with date-specific fallback and opaque repeated occurrence order', async () => {
    const readCanonicalTopology = vi.fn(readLiveScheduleTopology);
    const result = await queryIndexedScheduledDepartures(db(), {
      ...options(),
      readCanonicalTopology,
    });
    expect(readCanonicalTopology).toHaveBeenCalledTimes(1);
    expect(
      JSON.stringify(await readCanonicalTopology.mock.results[0].value),
    ).toBe(JSON.stringify(canonical.topology()));
    expect(result.complete).toBe(true);
    expect(result.departures).toEqual(
      (await queryRetainedScheduledDepartures(shared())).departures,
    );
    expect(
      result.departures.map((row) => [
        row.serviceDate,
        row.departureSeconds,
        row.stopSequence,
      ]),
    ).toEqual([
      ['2026-10-24', 87_000, sequences[0]],
      ['2026-10-25', 900, sequences[0]],
      ['2026-10-25', 900, sequences[2]],
      ['2026-10-24', 87_600, sequences[2]],
    ]);
    expect(
      result.serviceDays.map((day) => [
        day.serviceDate,
        day.selected?.version.manifestSha256,
        day.attempts.map(({ reason }) => reason),
      ]),
    ).toEqual([
      [
        '2026-10-24',
        older.entry.manifestSha256,
        ['outside-feed-range', 'eligible'],
      ],
      ['2026-10-25', newer.entry.manifestSha256, ['eligible']],
    ]);
    expect(
      (await queryIndexedScheduledDepartures(db(), { ...options(), limit: 2 }))
        .departures,
    ).toEqual(result.departures.slice(0, 2));
    const fractional = {
      ...options(),
      startInstant: '2026-10-25T00:10:00.000000001+08:00',
      endInstant: '2026-10-25T00:15:00.000000001+08:00',
    };
    expect(
      (await queryIndexedScheduledDepartures(db(), fractional)).departures,
    ).toEqual(
      (await queryRetainedScheduledDepartures({ ...shared(), ...fractional }))
        .departures,
    );
    const platform = await queryIndexedScheduledDepartures(db(), {
      ...options(),
      scope: { ...scope, platformId: 'platform-1' },
    });
    expect(platform.complete).toBe(true);
    expect(platform.departures).toEqual(
      result.departures.filter(({ platformIds }) =>
        platformIds.includes('platform-1'),
      ),
    );
    expect(platform.departures[1]).toMatchObject({
      basis: 'scheduled',
      precision: 'approximate',
      platformIds: ['alternative', 'platform-1'],
    });
    expect(
      (
        await queryIndexedScheduledDepartures(db(), {
          ...options(),
          startInstant: '2026-10-25T00:10:00+08:00',
          endInstant: '2026-10-25T00:15:00+08:00',
        })
      ).departures,
    ).toEqual(result.departures.slice(0, 1));
  });

  it('applies only the exact reviewed date/scope and preserves overnight audit and shared selector behavior', async () => {
    const before = await db().select().from(timetables);
    const result = await queryIndexedScheduledDepartures(db(), {
      ...options(),
      rollback,
    });
    const expected = await queryRetainedScheduledDepartures({
      ...shared(),
      rollback,
    });
    expect(result.complete).toBe(true);
    expect(result.departures).toEqual(expected.departures);
    expect(
      result.serviceDays.map((day) => ({
        serviceDate: day.serviceDate,
        manifestSha256: day.selected?.version.manifestSha256 ?? null,
        attempts: day.attempts,
        rollback: day.rollback,
      })),
    ).toEqual(expected.serviceDays);
    expect(result.serviceDays.map((day) => day.rollback?.status)).toEqual([
      'not-applicable',
      'applied',
    ]);
    expect(result.departures.map(({ serviceDate }) => serviceDate)).toEqual([
      '2026-10-24',
      '2026-10-24',
    ]);
    const reader = await readStationArrivalSource(db(), {
      scope,
      referenceInstant: window.startInstant,
      endInstant: window.endInstant,
      rollback,
      limit: 1,
    });
    expect(reader.source).toBe('scheduled');
    expect(reader.scheduled.serviceDays).toEqual(result.serviceDays);
    expect(reader.scheduled.lines[0].arrivalTimings[0].departures).toHaveLength(
      1,
    );
    for (const changedScope of [
      { ...scope, platformId: 'platform-1' },
      { ...scope, stationId: 'station-2' },
      { ...scope, destinationStationId: 'station-2' },
    ]) {
      const normal = await queryIndexedScheduledDepartures(db(), {
        ...options(),
        scope: changedScope,
      });
      const nonapplicable = await queryIndexedScheduledDepartures(db(), {
        ...options(),
        scope: changedScope,
        rollback,
      });
      expect(nonapplicable).toEqual({
        ...normal,
        serviceDays: normal.serviceDays.map((day) => ({
          ...day,
          rollback: { ...rollback, status: 'not-applicable', blockers: [] },
        })),
      });
      const sharedSelection = await selectRetainedScheduledTimetable({
        ...shared(),
        scope: changedScope,
        serviceDate: '2026-10-25',
        rollback,
      });
      expect(nonapplicable.serviceDays[1].rollback).toEqual(
        sharedSelection.rollback,
      );
    }
    const platform = { ...scope, platformId: 'platform-1' };
    const platformRollback = {
      ...rollback,
      review: { ...rollback.review, scope: platform },
    };
    expect(
      (
        await queryIndexedScheduledDepartures(db(), {
          ...options(),
          scope: platform,
          rollback: platformRollback,
        })
      ).serviceDays[1].rollback?.status,
    ).toBe('applied');
    expect(
      (
        await queryIndexedScheduledDepartures(db(), {
          ...options(),
          rollback: platformRollback,
        })
      ).serviceDays[1].rollback?.status,
    ).toBe('not-applicable');
    expect(await db().select().from(timetables)).toEqual(before);
  });

  it('rejects stale identities, ordering and review clocks with public-selector parity and no substituted selection', async () => {
    for (const review of [
      { ...rollback.review, from: rollback.review.to },
      { ...rollback.review, to: rollback.review.from },
      {
        ...rollback.review,
        to: { ...rollback.review.to, manifestSha256: 'c'.repeat(64) },
      },
      {
        ...rollback.review,
        from: { ...rollback.review.from, snapshotSha256: 'd'.repeat(64) },
      },
      {
        ...rollback.review,
        to: { ...rollback.review.to, snapshotSha256: 'd'.repeat(64) },
      },
      { ...rollback.review, reviewedAt: '2026-10-25T00:02:59Z' },
      { ...rollback.review, reviewedAt: '2026-10-25T00:05:01Z' },
    ]) {
      const invalid = { ...rollback, review };
      const sharedSelection = await selectRetainedScheduledTimetable({
        ...shared(),
        serviceDate: '2026-10-25',
        rollback: invalid,
      });
      const result = await readStationArrivalSource(db(), {
        scope,
        referenceInstant: window.startInstant,
        endInstant: window.endInstant,
        rollback: invalid,
      });
      expect(result).toMatchObject({
        source: 'unavailable',
        reason: 'timetable-unavailable',
        scheduled: { complete: false },
      });
      expect(result.scheduled.serviceDays[1]).toMatchObject({
        selected: null,
        rollback: sharedSelection.rollback,
        attempts: sharedSelection.attempts,
      });
      expect(result.scheduled.serviceDays[1].rollback?.status).toBe('rejected');
    }
  });

  it('rechecks the exact older projection and refuses frequency fallback even when all normal attempts are gaps', async () => {
    const [target] = await db()
      .select()
      .from(projections)
      .where(eq(projections.manifest_sha256, older.entry.manifestSha256));
    for (const patch of [
      { completed_at: null },
      { projector_version: 2 },
      { topology_sha256: 'e'.repeat(64) },
      { feed_end_date: '2026-10-24' },
    ]) {
      await db()
        .update(projections)
        .set(patch)
        .where(eq(projections.id, target.id));
      const result = await queryIndexedScheduledDepartures(db(), {
        ...options(),
        rollback,
      });
      expect(
        result.serviceDays.find(
          ({ serviceDate }) => serviceDate === '2026-10-25',
        ),
      ).toMatchObject({
        selected: null,
        rollback: {
          status: 'rejected',
          blockers: ['rollback-target-is-not-eligible'],
        },
      });
      expect(result.complete).toBe(false);
      await db()
        .update(projections)
        .set({
          completed_at: target.completed_at,
          projector_version: target.projector_version,
          topology_sha256: target.topology_sha256,
          feed_end_date: target.feed_end_date,
        })
        .where(eq(projections.id, target.id));
    }
    await db()
      .update(days)
      .set({ unassigned_active_trip_count: 1 })
      .where(
        and(eq(days.projection_id, target.id), eq(days.active_trip_count, 1)),
      );
    const ineligible = await queryIndexedScheduledDepartures(db(), {
      ...options(),
      rollback,
    });
    expect(ineligible.serviceDays[1]).toMatchObject({
      selected: null,
      rollback: {
        status: 'rejected',
        blockers: ['rollback-target-is-not-eligible'],
      },
    });
    expect(
      ineligible.serviceDays[1].attempts.map(({ reason }) => reason),
    ).toEqual(['eligible', 'mapping-coverage-gap']);
    await db()
      .update(days)
      .set({ unassigned_active_trip_count: 1 })
      .where(eq(days.active_trip_count, 1));
    const result = await readStationArrivalSource(db(), {
      scope,
      referenceInstant: window.startInstant,
      endInstant: window.endInstant,
      rollback,
    });
    expect(result).toMatchObject({
      source: 'unavailable',
      reason: 'timetable-unavailable',
      scheduled: { complete: false, lines: [{ arrivalTimings: [] }] },
    });
    expect(
      result.scheduled.serviceDays[1].attempts.map(({ reason }) => reason),
    ).toEqual(['mapping-coverage-gap', 'mapping-coverage-gap']);
    expect(result.scheduled.serviceDays[1].rollback).toMatchObject({
      status: 'rejected',
      blockers: ['rollback-from-is-not-current-selection'],
    });
  });

  it('distinguishes untimed, missing, whole-source mapping gaps and covered empty dates without truncating counts', async () => {
    const untimedScope = { ...scope, stationId: 'station-2' };
    const untimed = await queryIndexedScheduledDepartures(db(), {
      ...options(),
      scope: untimedScope,
      limit: 1,
    });
    expect(untimed).toMatchObject({
      departures: [],
      untimedDepartureCount: 2,
      complete: false,
    });
    expect(untimed.untimedDepartureCount).toBe(
      (
        await queryRetainedScheduledDepartures({
          ...shared(),
          scope: untimedScope,
        })
      ).untimedDepartureCount,
    );
    const empty = await queryIndexedScheduledDepartures(db(), {
      ...options(),
      startInstant: '2026-10-26T12:00:00+08:00',
      endInstant: '2026-10-26T13:00:00+08:00',
    });
    expect(empty).toMatchObject({
      departures: [],
      complete: true,
      untimedDepartureCount: 0,
    });
    expect(empty.serviceDays[0].selected?.coverage.activeTripCount).toBe(0);
    const wrongScope = await queryIndexedScheduledDepartures(db(), {
      ...options(),
      scope: { ...scope, destinationStationId: 'station-2' },
    });
    expect(wrongScope).toMatchObject({ departures: [], complete: false });
    expect(
      wrongScope.serviceDays.every(
        (day) =>
          day.selected === null &&
          day.attempts.at(-1)?.reason === 'scope-not-covered',
      ),
    ).toBe(true);
    const [current] = await db()
      .select()
      .from(projections)
      .where(eq(projections.manifest_sha256, newer.entry.manifestSha256));
    await db()
      .update(days)
      .set({ unassigned_active_trip_count: 1 })
      .where(eq(days.projection_id, current.id));
    const fallback = await queryIndexedScheduledDepartures(db(), options());
    expect(
      fallback.serviceDays[1].attempts.map(({ reason }) => reason),
    ).toEqual(['mapping-coverage-gap', 'eligible']);
    expect(fallback.serviceDays[1].selected?.version.manifestSha256).toBe(
      older.entry.manifestSha256,
    );
    await db().delete(days);
    const missing = await queryIndexedScheduledDepartures(db(), options());
    expect(missing).toMatchObject({ departures: [], complete: false });
    expect(
      missing.serviceDays.every(
        (day) =>
          day.selected === null &&
          day.attempts.at(-1)?.reason === 'day-not-indexed',
      ),
    ).toBe(true);
    await db().update(projections).set({ completed_at: null });
    expect(
      await queryIndexedScheduledDepartures(db(), options()),
    ).toMatchObject({
      complete: false,
      unavailableProjections: [
        expect.objectContaining({ reason: 'projection-incomplete' }),
        expect.objectContaining({ reason: 'projection-incomplete' }),
      ],
    });
  });

  it('attests producer-equivalent live topology and removes all bulk topology SQL on warm arrival reads', async () => {
    const reader = db();
    const request = {
      scope,
      referenceInstant: window.startInstant,
      endInstant: window.endInstant,
    };

    const expected = await readStationArrivalSource(db(), request);

    queries.length = 0;
    expect(await readStationArrivalSource(reader, request)).toEqual(expected);
    expect(bulkTopologyQueries()).toHaveLength(11);
    await completePageProfileGeneration(reader, 'navigation-only-seed');
    queries.length = 0;
    expect(await readStationArrivalSource(reader, request)).toEqual(expected);
    expect(bulkTopologyQueries()).toEqual([]);
    for (const table of [
      'metadata',
      'scheduled_timetables',
      'scheduled_departure_projections',
      'scheduled_departure_days',
      'scheduled_departure_occurrences',
    ]) {
      expect(queries.some((q) => q.includes(`from "${table}"`))).toBe(true);
    }
    await reader.transaction(
      async (tx) => {
        const identity = await readCanonicalTopologyAttestation(tx);
        const topology = await readScheduleTopologyForSnapshot(reader, tx);
        expect(JSON.stringify(topology)).toBe(
          JSON.stringify(canonical.topology()),
        );
        expect(identity.attestation?.sha256).toBe(
          hashBytes(Buffer.from(JSON.stringify(canonical.topology()))),
        );
        topology.stations[0].platforms.length = 0;
        expect(await readScheduleTopologyForSnapshot(reader, tx)).toEqual(
          canonical.topology(),
        );
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
    // A different database handle is cold even when topology digests agree.
    queries.length = 0;
    await queryIndexedScheduledDepartures(db(), options());
    expect(bulkTopologyQueries()).toHaveLength(11);
    queries.length = 0;
    expect(await readStationArrivalSource(db(), request)).toEqual(expected);
    expect(bulkTopologyQueries()).toHaveLength(11);
  });

  it.each(['empty', 'untimed', 'rollback', 'platform'] as const)(
    'preserves %s selection and coverage on warm topology hits',
    async (kind) => {
      const reader = db();
      const request = {
        ...options(),
        ...(kind === 'empty' && {
          startInstant: '2026-10-26T12:00:00+08:00',
          endInstant: '2026-10-26T13:00:00+08:00',
        }),
        ...(kind === 'untimed' && {
          scope: { ...scope, stationId: 'station-2' },
        }),
        ...(kind === 'rollback' && { rollback }),
        ...(kind === 'platform' && {
          scope: { ...scope, platformId: 'platform-1' },
        }),
      };
      const expected = await queryIndexedScheduledDepartures(reader, request);
      await queryIndexedScheduledDepartures(reader, request);
      queries.length = 0;
      expect(await queryIndexedScheduledDepartures(reader, request)).toEqual(
        expected,
      );
      expect(bulkTopologyQueries()).toEqual([]);
    },
  );

  it.each(['missing', 'malformed', 'version', 'stale', 'digest'] as const)(
    'uses current SQL with a %s attestation, including when memory was warm',
    async (kind) => {
      const reader = db();
      const expected = await queryIndexedScheduledDepartures(reader, options());
      const [row] = await reader
        .select()
        .from(metadataTable)
        .where(eq(metadataTable.key, CANONICAL_TOPOLOGY_ATTESTATION_KEY));
      const attestation = JSON.parse(row.value);
      if (kind === 'missing') {
        await reader
          .delete(metadataTable)
          .where(eq(metadataTable.key, row.key));
      } else {
        const value =
          kind === 'malformed'
            ? '{'
            : JSON.stringify({
                ...attestation,
                ...(kind === 'version' && { encodingVersion: 2 }),
                ...(kind === 'stale' && {
                  lastPulledAt: '1990-01-01T00:00:00Z',
                }),
                ...(kind === 'digest' && { sha256: 'e'.repeat(64) }),
              });
        await reader
          .update(metadataTable)
          .set({ value })
          .where(eq(metadataTable.key, row.key));
      }
      for (let repeat = 0; repeat < 2; repeat++) {
        queries.length = 0;
        expect(
          await queryIndexedScheduledDepartures(reader, options()),
        ).toEqual(expected);
        expect(bulkTopologyQueries()).toHaveLength(11);
      }
    },
  );

  it('keeps selection fresh under unchanged cached topology and rejects a damaged admission chain', async () => {
    const reader = db();
    const before = await queryIndexedScheduledDepartures(reader, options());
    await reader
      .update(projections)
      .set({ completed_at: null })
      .where(eq(projections.manifest_sha256, newer.entry.manifestSha256));
    queries.length = 0;
    const repaired = await queryIndexedScheduledDepartures(reader, options());
    expect(repaired).not.toEqual(before);
    expect(repaired.serviceDays.at(-1)?.attempts[0].reason).toBe(
      'projection-incomplete',
    );
    expect(bulkTopologyQueries()).toEqual([]);
    await reader.update(timetables).set({ manifest_bytes: Buffer.from('{}') });
    await expect(
      queryIndexedScheduledDepartures(reader, options()),
    ).rejects.toThrow('Retained timetable manifest does not match');
  });

  it('warms topology before a compatible overlapping cold load finishes', async () => {
    const reader = db();
    const expected = await queryIndexedScheduledDepartures(db(), options());
    const firstLoaded = Promise.withResolvers<void>();
    const secondLoaded = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const releaseSecond = Promise.withResolvers<void>();
    const original = liveTopology.readLiveScheduleTopology;
    vi.spyOn(liveTopology, 'readLiveScheduleTopology')
      .mockImplementationOnce(async (tx) => {
        const topology = await original(tx);
        firstLoaded.resolve();
        await releaseFirst.promise;
        return topology;
      })
      .mockImplementationOnce(async (tx) => {
        const topology = await original(tx);
        secondLoaded.resolve();
        await releaseSecond.promise;
        return topology;
      });
    const firstRequest = queryIndexedScheduledDepartures(reader, options());
    await firstLoaded.promise;
    const secondRequest = queryIndexedScheduledDepartures(reader, options());
    await secondLoaded.promise;
    try {
      releaseFirst.resolve();
      expect(await firstRequest).toEqual(expected);
      queries.length = 0;
      expect(await queryIndexedScheduledDepartures(reader, options())).toEqual(
        expected,
      );
      expect(bulkTopologyQueries()).toEqual([]);
      releaseSecond.resolve();
      expect(await secondRequest).toEqual(expected);
      queries.length = 0;
      await queryIndexedScheduledDepartures(reader, options());
      expect(bulkTopologyQueries()).toEqual([]);
    } finally {
      releaseFirst.resolve();
      releaseSecond.resolve();
      await Promise.all([firstRequest, secondRequest]);
    }
  });

  it('preserves an old snapshot without allowing its delayed fill to replace newly finalized topology', async () => {
    const reader = db();
    const before = await queryIndexedScheduledDepartures(db(), options());
    const loaded = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const original = liveTopology.readLiveScheduleTopology;
    vi.spyOn(liveTopology, 'readLiveScheduleTopology').mockImplementationOnce(
      async (tx) => {
        const topology = await original(tx);
        loaded.resolve();
        await release.promise;
        return topology;
      },
    );
    const oldRequest = queryIndexedScheduledDepartures(reader, options());
    await loaded.promise;
    try {
      await syncOperatorsTownsLandmarksUpserts(db());
      await expect(
        queryIndexedScheduledDepartures(reader, options()),
      ).rejects.toThrow('completed promotion');
      await reader.update(stationPlatformsTable).set({ label: 'New topology' });
      await finalize();
      // Finalization precedes page-profile completion and Redis publication.
      expect(await readCompletedPageProfileGeneration(reader)).toBeUndefined();
      const current = await queryIndexedScheduledDepartures(reader, options());
      expect(current.complete).toBe(false);
      expect(current.serviceDays[0].attempts[0].reason).toBe(
        'topology-mismatch',
      );
      release.resolve();
      expect(await oldRequest).toEqual(before);
      queries.length = 0;
      expect(await queryIndexedScheduledDepartures(reader, options())).toEqual(
        current,
      );
      expect(bulkTopologyQueries()).toEqual([]);
      await syncOperatorsTownsLandmarksUpserts(reader);
      await finalizePull(reader, { canonicalTopologyComplete: false });
      await expect(
        queryIndexedScheduledDepartures(reader, options()),
      ).rejects.toThrow('completed promotion');
    } finally {
      release.resolve();
      await oldRequest;
    }
  });

  it('does not memoize oversized topology or complete a promotion with invalid live paths', async () => {
    const reader = db();
    await syncOperatorsTownsLandmarksUpserts(reader);
    await reader
      .update(stationPlatformsTable)
      .set({ label: 'x'.repeat(MAX_SCHEDULE_TOPOLOGY_MEMO_BYTES) });
    await finalize();
    for (let repeat = 0; repeat < 2; repeat++) {
      queries.length = 0;
      await queryIndexedScheduledDepartures(reader, options());
      expect(bulkTopologyQueries()).toHaveLength(11);
    }
    await syncOperatorsTownsLandmarksUpserts(reader);
    await reader
      .update(serviceRevisionPathStationEntriesTable)
      .set({ path_index: 9 })
      .where(
        and(
          eq(
            serviceRevisionPathStationEntriesTable.service_revision_id,
            'revision',
          ),
          eq(serviceRevisionPathStationEntriesTable.path_index, 0),
        ),
      );
    await expect(finalize()).rejects.toThrow(
      'incomplete or ambiguous path order',
    );
    const metadata = await reader.select().from(metadataTable);
    expect(
      metadata.some(
        ({ key }) =>
          key === CANONICAL_TOPOLOGY_PROMOTION_KEY ||
          key === CANONICAL_TOPOLOGY_ATTESTATION_KEY,
      ),
    ).toBe(false);
    // The timestamp write in the failed finalization rolls back too.
    expect(
      metadata.some(({ key }) => key === CANONICAL_TOPOLOGY_LAST_PULL_KEY),
    ).toBe(true);
    await expect(
      queryIndexedScheduledDepartures(reader, options()),
    ).rejects.toThrow('completed promotion');
  });

  it('holds one read-only repeatable-read snapshot across topology promotion, history changes and rebuilt occurrence rows for every candidate date', async () => {
    await completePageProfileGeneration(db(), 'prior-run');
    const before = await queryIndexedScheduledDepartures(db(), options());
    const result = await queryIndexedScheduledDepartures(db(), {
      ...options(),
      readCanonicalTopology: async (tx) => {
        const isolation = await tx.execute<{ transaction_isolation: string }>(
          sql`SHOW transaction_isolation`,
        );
        const access = await tx.execute<{ transaction_read_only: string }>(
          sql`SHOW transaction_read_only`,
        );
        expect(isolation.rows[0].transaction_isolation).toBe('repeatable read');
        expect(access.rows[0].transaction_read_only).toBe('on');
        const topology = await readLiveScheduleTopology(tx);
        await syncOperatorsTownsLandmarksUpserts(db());
        await db().transaction(async (writer) => {
          await writer.update(stationPlatformsTable).set({ label: 'Changed' });
          await writer
            .update(projections)
            .set({ completed_at: null, maximum_departure_seconds: 0 });
          await writer.delete(occurrences);
          await writer.delete(days);
          await writer.delete(projections);
          await writer.delete(timetables);
        });
        expect(await readLiveScheduleTopology(tx)).toEqual(topology);
        expect(await readCompletedPageProfileGeneration(tx)).toBe('prior-run');
        return topology;
      },
    });
    expect(result).toEqual(before);
    expect(await readCompletedPageProfileGeneration(db())).toBeUndefined();
    await expect(
      queryIndexedScheduledDepartures(db(), options()),
    ).rejects.toThrow('completed promotion');
    expect(await db().select().from(occurrences)).toEqual([]);
    expect(await db().select().from(timetables)).toEqual([]);
  });

  it('rejects partial or failed promotions even with matching candidate topology, and compares actual live state after finalization', async () => {
    await db().delete(metadataTable);
    await expect(
      queryIndexedScheduledDepartures(db(), options()),
    ).rejects.toThrow('completed promotion');
    await finalizePull(db());
    await expect(
      queryIndexedScheduledDepartures(db(), options()),
    ).rejects.toThrow('completed promotion');
    await finalize();
    expect(
      (await queryIndexedScheduledDepartures(db(), options())).complete,
    ).toBe(true);
    // The first real promotion phase invalidates eligibility in the same commit.
    // An expired/deleted workflow lease cannot restore it after a later failure.
    await syncOperatorsTownsLandmarksUpserts(db());
    await expect(
      queryIndexedScheduledDepartures(db(), options()),
    ).rejects.toThrow('completed promotion');
    await db().update(stationPlatformsTable).set({ label: 'Changed' });
    await finalize();
    const changed = await queryIndexedScheduledDepartures(db(), options());
    expect(changed).toMatchObject({ complete: false, departures: [] });
    expect(changed.serviceDays[0].attempts.map(({ reason }) => reason)).toEqual(
      ['topology-mismatch', 'topology-mismatch'],
    );
  });

  it('promotes unknown line fields and preserves the full shared topology and conservative readers', async () => {
    const incoming = hashed(
      canonical.canonical.lines.map((line) => ({
        ...line,
        startedAt: null,
        operatingHours: undefined,
      })),
    );
    canonicalTopologyComplete =
      (await insertLinesStaging(db(), incoming)) === incoming.length;
    expect(canonicalTopologyComplete).toBe(true);
    expect(await db().select().from(linesNextTable)).toMatchObject([
      {
        id: 'line',
        started_at: null,
        operating_hours: null,
        operators: incoming[0].operators,
      },
    ]);
    await syncOperatorsTownsLandmarksUpserts(db());
    await syncLines(db());
    await expect(
      queryIndexedScheduledDepartures(db(), options()),
    ).rejects.toThrow('completed promotion');
    await finalize();
    expect(await db().select().from(linesTable)).toMatchObject([
      { id: 'line', started_at: null, operating_hours: null },
    ]);
    await db().transaction(async (tx) => {
      expect(await readLiveScheduleTopology(tx)).toEqual(canonical.topology());
    });
    // Top-level dates/hours are not part of the producer's topology identity.
    expect(
      (await queryIndexedScheduledDepartures(db(), options())).complete,
    ).toBe(true);
    const referenceNow = DateTime.fromISO('2026-10-25T12:00:00+08:00', {
      zone: 'Asia/Singapore',
    });
    const dataset = await buildDataset(referenceNow, db(), []);
    const line = dataset.included.lines.line;
    expect(line.startedAt).toBeNull();
    expect(line.operatingHours).toBeUndefined();
    expect(isLineFuture(line, referenceNow)).toBe(false);
    expect(isLineOperatingNow(line, new Set(), referenceNow)).toBe(false);
    expect(
      buildLineSummary(line, [], 1, new Set(), referenceNow),
    ).toMatchObject({
      status: 'unknown',
      uptimeRatio: null,
      totalServiceSeconds: null,
    });
    expect(buildUptimeGraph(line, [], new Set(), 7).data).toEqual([]);
    expect(
      buildLineOperationalFactRows(
        line,
        [],
        referenceNow.startOf('day'),
        new Set(),
        referenceNow,
      ),
    ).toMatchObject({
      lineRow: { service_seconds: 0 },
      intervalRows: [],
    });

    const defaultDb = vi
      .spyOn(database, 'getDefaultDb')
      .mockResolvedValue(db());
    try {
      const town = await getTownProfileReadModel('town');
      expect(town.data.status).toBe('unknown');
      expect(Object.values(town.data.stationStatuses)).toEqual([
        'unknown',
        'unknown',
        'unknown',
      ]);
    } finally {
      defaultDb.mockRestore();
    }

    const extraLines = hashed([
      {
        ...incoming[0],
        id: 'unknown-start',
        operatingHours: canonical.canonical.lines[0].operatingHours,
        serviceIds: [],
      },
      {
        ...canonical.canonical.lines[0],
        id: 'unknown-hours',
        operatingHours: undefined,
        serviceIds: [],
      },
    ]);
    const allLines = [...incoming, ...extraLines];
    canonicalTopologyComplete =
      (await insertLinesStaging(db(), allLines)) === allLines.length;
    await syncOperatorsTownsLandmarksUpserts(db());
    await syncLines(db());
    // Missing or false confirmation must still fail closed, even with all lines retained.
    await finalizePull(db(), { canonicalTopologyComplete: false });
    await expect(
      queryIndexedScheduledDepartures(db(), options()),
    ).rejects.toThrow('completed promotion');
    await finalizePull(db(), { canonicalTopologyComplete });
    await db().transaction(async (tx) => {
      expect(await readLiveScheduleTopology(tx)).toEqual(
        scheduleTopologyProjection({
          ...canonical.canonical,
          lines: allLines,
        }),
      );
    });
    const changed = await queryIndexedScheduledDepartures(db(), options());
    expect(changed).toMatchObject({ complete: false, departures: [] });
    expect(changed.serviceDays[0].attempts.map(({ reason }) => reason)).toEqual(
      ['topology-mismatch', 'topology-mismatch'],
    );
    expect(
      await db().select({ id: projections.id }).from(projections),
    ).toHaveLength(2);
  });

  it('reimports a previous successful manifest after an interrupted promotion, then skips it after recovery completes', async () => {
    const fingerprint = getCanonicalManifestFingerprint(
      canonical.archive().manifest,
    );
    await db()
      .insert(metadataTable)
      .values({ key: 'canonical_manifest_fingerprint_v5', value: fingerprint });
    expect(await isCanonicalManifestCurrent(db(), fingerprint)).toBe(false);
    await recordCanonicalManifestFingerprint(db(), fingerprint);
    expect(await isCanonicalManifestCurrent(db(), fingerprint)).toBe(true);
    const before = await queryIndexedScheduledDepartures(db(), options());

    const nextStations = structuredClone(canonical.canonical.stations);
    for (const station of nextStations) {
      for (const platform of station.layout?.platforms ?? []) {
        platform.label = 'Interrupted promotion';
      }
    }
    await insertStationsStaging(db(), hashed(nextStations));
    await syncOperatorsTownsLandmarksUpserts(db());
    await syncStations(db());
    expect(await isCanonicalManifestCurrent(db(), fingerprint)).toBe(false);
    await expect(
      queryIndexedScheduledDepartures(db(), options()),
    ).rejects.toThrow('completed promotion');

    await pool.query('TRUNCATE stations_next');
    await insertStationsStaging(db(), hashed(canonical.canonical.stations));
    await syncStations(db());
    await syncStationPlatformServices(db());
    await finalize();
    expect(await queryIndexedScheduledDepartures(db(), options())).toEqual(
      before,
    );
    expect(await isCanonicalManifestCurrent(db(), fingerprint)).toBe(false);
    await recordCanonicalManifestFingerprint(db(), fingerprint);
    expect(await isCanonicalManifestCurrent(db(), fingerprint)).toBe(true);
  });

  it('fails closed on insufficient revision dates and inconsistent normalized relationships or path order', async () => {
    const invalidPlatform = {
      ...platforms[0],
      boardingStatus: 'alighting_only',
    };
    expect(StationLayoutPlatformSchema.safeParse(invalidPlatform).success).toBe(
      false,
    );
    await db()
      .update(stationPlatformsTable)
      .set({ boarding_status: 'alighting_only' })
      .where(eq(stationPlatformsTable.platform_id, 'platform-1'));
    await expect(
      queryIndexedScheduledDepartures(db(), options()),
    ).rejects.toThrow('inconsistent platform services');
    await db()
      .update(stationPlatformsTable)
      .set({ boarding_status: null })
      .where(eq(stationPlatformsTable.platform_id, 'platform-1'));
    await db()
      .update(serviceRevisionsTable)
      .set({ start_at: null })
      .where(eq(serviceRevisionsTable.id, 'revision'));
    await expect(
      queryIndexedScheduledDepartures(db(), options()),
    ).rejects.toThrow();
    await db()
      .update(serviceRevisionsTable)
      .set({ start_at: '2000-01-01' })
      .where(eq(serviceRevisionsTable.id, 'revision'));
    await pool.query(
      'UPDATE service_revision_path_station_entries SET path_index = 10 WHERE path_index = 1',
    );
    await expect(
      queryIndexedScheduledDepartures(db(), options()),
    ).rejects.toThrow('path order');
    await pool.query(
      'UPDATE service_revision_path_station_entries SET path_index = 1 WHERE path_index = 10',
    );
    await db().delete(lineServicesTable);
    await expect(
      queryIndexedScheduledDepartures(db(), options()),
    ).rejects.toThrow('missing a line service');
    await pool.query('TRUNCATE operators CASCADE');
    await expect(
      queryIndexedScheduledDepartures(db(), options()),
    ).rejects.toThrow('requires operators');
  });

  it('rejects invalid instants, order, duration, limit and strict scope before opening a snapshot', async () => {
    const database = db();
    const transaction = vi.spyOn(database, 'transaction');
    for (const patch of [
      { startInstant: 'not-an-instant' },
      { endInstant: window.startInstant },
      { endInstant: '2026-10-24T00:00:00Z' },
      { endInstant: '2026-10-26T00:00:01+08:00' },
      { endInstant: '2026-10-26T00:00:00.000000001+08:00' },
      { limit: 0 },
      { limit: 1.5 },
      { scope: { ...scope, unexpected: true } },
    ]) {
      await expect(
        queryIndexedScheduledDepartures(database, { ...options(), ...patch }),
      ).rejects.toThrow();
    }
    expect(transaction).not.toHaveBeenCalled();
  });
});
