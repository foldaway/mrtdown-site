import {
  publishReportReferenceSnapshot,
  reportReferenceSnapshotStore,
} from '~/util/reportReferenceSnapshot.server';
import { randomUUID } from 'node:crypto';
import { access, mkdtemp, readdir, readFile } from 'node:fs/promises';
import type { Manifest, ScheduledTimetableSourceReview } from '@mrtdown/core';
import {
  hashBytes,
  ScheduledTimetableRequestScopeSchema,
  type ScheduledTimetableRollbackOptions,
} from '@mrtdown/fs';
import type { WorkflowContext } from '@upstash/workflow';
import { drizzle } from 'drizzle-orm/node-postgres';
import { zipSync } from 'fflate';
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
import { getDb } from '~/db';
import { completePageProfileGeneration } from '~/db/pageProfileGeneration';
import { relations } from '~/db/relations';
import { ZipStore } from '~/helpers/ZipStore';
import { arrivalDepartureStore } from '~/util/arrivalDepartureStore.server';
import {
  arrivalInputSnapshotStore,
  publishArrivalInputSnapshot,
} from '~/util/arrivalInputSnapshot.server';
import { tryRepairCrowdReportSources } from '~/util/crowdReportSourceCache.server';
import { purgePublicDataCache } from '~/util/cloudflareCache';
import {
  parseArrivalInputs,
  readArrivalInputHistory,
  selectArrivalInputCoverage,
} from '~/util/dbQueries/arrivalInputs';
import { expandDeparturePartition } from '~/util/dbQueries/departurePartition';
import {
  COMBINED_DEPARTURE_PROJECTOR_VERSION,
  projectScheduledTimetable,
  SCHEDULED_DEPARTURE_PROJECTOR_VERSION,
} from '~/util/dbQueries/projectScheduledTimetable';
import { queryIndexedScheduledDepartures } from '~/util/dbQueries/queryIndexedScheduledDepartures';
import { readArrivalInputs } from '~/util/dbQueries/readArrivalInputs';
import { readDeparturePartition } from '~/util/dbQueries/readDeparturePartition';
import { readStationArrivalSource } from '~/util/dbQueries/readStationArrivalSource';
import { retainScheduledTimetable } from '~/util/dbQueries/retainScheduledTimetable';
import { retentionReview } from '~/util/dbQueries/scheduledTimetableRetention.fixture';
import { createTimetableSelectionPolicy } from '~/util/dbQueries/scheduledTimetableSelection';
import { publishSitemapSnapshot } from '~/util/dbQueries/sitemap';
import { getStationProfileReadModel } from '~/util/dbQueries/stations';
import { publishStatisticsSnapshot } from '~/util/dbQueries/statistics';
import { withSelectedScheduledTimetable } from '~/util/dbQueries/withSelectedScheduledTimetable';
import { publishNavigationCache } from '~/util/navigationCache.server';
import { assemblePublishedStationArrivals } from '~/util/publishedStationArrivals.server';
import { publishRangeReferenceCache } from '~/util/rangeReferenceCache.server';
import {
  issueProfileSnapshotStore,
  publishIssueProfileSnapshot,
} from '~/util/issueProfileSnapshot.server';
import { publishRangeSnapshot } from '~/util/rangeSnapshot.server';
import { rangeSnapshotStore } from '~/util/rangeSnapshotStore.server';
import { publishServicePathCache } from '~/util/servicePathCache.server';
import { sitemapSnapshotStore } from '~/util/sitemapSnapshot.server';
import {
  publishStationProfileSnapshot,
  stationProfileSnapshotStore,
} from '~/util/stationProfileSnapshot.server';
import { statisticsSnapshotStore } from '~/util/statisticsSnapshot.server';
import { combinedTimetableArchiveFixture } from './helpers/combinedTimetableArchive.fixture';
import { fetchArchive } from './helpers/fetchArchive';
import { fetchManifest } from './helpers/fetchManifest';
import {
  getCanonicalManifestFingerprint,
  isCanonicalManifestCurrent,
  MANIFEST_FINGERPRINT_METADATA_KEY,
  recordCanonicalManifestFingerprint,
} from './helpers/manifestFingerprint';
import { publishArrivalDepartures } from './helpers/publishArrivalDepartures';
import { fetchPublishedTimetable } from './helpers/fetchPublishedTimetable';
import type { PullParams } from './helpers/pullParams';
import { scheduledTimetableArchiveFixture } from './helpers/scheduledTimetableArchive.fixture';
import { scheduledTimetableCanonicalFixture } from './helpers/scheduledTimetableCanonical.fixture';
import { truncateStagingTables } from './helpers/stagingSync';
import { createValidatedScheduledTimetableCanonicalSnapshot } from './helpers/validateScheduledTimetableCanonicalArchive';
import {
  acquireOrRenewPullWorkflowLease,
  releasePullWorkflowLease,
} from './helpers/workflowLease';
import './index';

const state = vi.hoisted(() => ({
  execute: undefined as
    | undefined
    | ((context: WorkflowContext<PullParams>) => Promise<unknown>),
  failure: undefined as
    | undefined
    | ((args: { context: WorkflowContext<PullParams> }) => Promise<void>),
  fingerprint: undefined as string | undefined,
  arrivalHead: undefined as
    | { fingerprint: string; generation: string; sha256?: string }
    | undefined,
}));
vi.mock('~/util/arrivalDepartureStore.server', async (original) => ({
  ...(await original<typeof import('~/util/arrivalDepartureStore.server')>()),
  arrivalDepartureStore: {
    manifest: { read: vi.fn(async () => null) },
    ready: vi.fn(async () => false),
    read: vi.fn(),
  },
}));
vi.mock('./helpers/publishArrivalDepartures', () => ({
  publishArrivalDepartures: vi.fn(async () => {}),
}));
vi.mock('~/util/reportReferenceSnapshot.server', () => ({
  publishReportReferenceSnapshot: vi.fn(async () => {}),
  reportReferenceSnapshotStore: { read: vi.fn(async () => null) },
}));
vi.mock('~/util/crowdReportSourceCache.server', () => ({
  tryRepairCrowdReportSources: vi.fn(async () => {}),
  invalidateCrowdReportSources: vi.fn(async () => {}),
}));
vi.mock('~/util/issueProfileSnapshot.server', () => ({
  publishIssueProfileSnapshot: vi.fn(async () => {}),
  issueProfileSnapshotStore: { read: vi.fn(async () => null) },
}));
vi.mock('~/util/stationProfileSnapshot.server', () => ({
  publishStationProfileSnapshot: vi.fn(async () => {}),
  stationProfileSnapshotStore: {
    read: vi.fn(async () =>
      state.arrivalHead ? { value: state.arrivalHead } : null,
    ),
  },
}));
vi.mock('~/util/rangeSnapshot.server', () => ({
  publishRangeSnapshot: vi.fn(async () => {}),
}));
vi.mock('~/util/sitemapSnapshot.server', async (original) => ({
  ...(await original<typeof import('~/util/sitemapSnapshot.server')>()),
  sitemapSnapshotStore: { read: vi.fn(async () => null) },
}));
vi.mock('~/util/arrivalInputSnapshot.server', async (original) => ({
  ...(await original<typeof import('~/util/arrivalInputSnapshot.server')>()),
  publishArrivalInputSnapshot: vi.fn(async () => {}),
  arrivalInputSnapshotStore: {
    read: vi.fn(async () =>
      state.arrivalHead ? { value: state.arrivalHead } : null,
    ),
  },
}));
vi.mock('~/util/rangeSnapshotStore.server', async (original) => ({
  ...(await original<typeof import('~/util/rangeSnapshotStore.server')>()),
  rangeSnapshotStore: {
    head: vi.fn(async () => ({ raw: '', value: { generation: 'complete' } })),
    isCurrent: vi.fn(async () => false),
    complete: vi.fn(async () => {}),
    invalidateCompletion: vi.fn(async () => {}),
    markWriter: vi.fn(async () => {}),
    hasWriter: vi.fn(async () => false),
    finishWriter: vi.fn(async () => {}),
  },
}));
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>();
  return { ...actual, mkdtemp: vi.fn(actual.mkdtemp) };
});
vi.mock('@upstash/workflow/tanstack', () => ({
  createWorkflow: (
    execute: typeof state.execute,
    options: { failureFunction: typeof state.failure },
  ) => {
    state.execute = execute;
    state.failure = options.failureFunction;
    return {};
  },
}));
vi.mock('@mrtdown/fs', async (original) => ({
  ...(await original<typeof import('@mrtdown/fs')>()),
  MRTDownRepository: class {
    operators = { list: () => [] };
    towns = { list: () => [] };
    landmarks = { list: () => [] };
    lines = { list: () => [] };
    stations = { list: () => [] };
    services = { list: () => [] };
    issues = { list: () => [] };
  },
}));
vi.mock('~/db', () => ({ getDb: vi.fn() }));
vi.mock('./helpers/fetchPublishedTimetable', () => ({
  fetchPublishedTimetable: vi.fn(),
}));
vi.mock('~/db/pageProfileGeneration', async (original) => ({
  ...(await original<typeof import('~/db/pageProfileGeneration')>()),
  completePageProfileGeneration: vi.fn(async () => {}),
}));
vi.mock('~/util/servicePathCache.server', async (original) => ({
  ...(await original<typeof import('~/util/servicePathCache.server')>()),
  publishServicePathCache: vi.fn(async () => ({ published: true, bytes: 100 })),
}));
vi.mock('./helpers/fetchManifest', () => ({ fetchManifest: vi.fn() }));
vi.mock('~/util/rangeReferenceCache.server', async (original) => ({
  ...(await original<typeof import('~/util/rangeReferenceCache.server')>()),
  publishRangeReferenceCache: vi.fn(async () => ({
    published: true,
    bytes: 100,
  })),
}));
vi.mock('./helpers/fetchArchive', () => ({ fetchArchive: vi.fn() }));
vi.mock(
  './helpers/validateScheduledTimetableCanonicalArchive',
  async (original) => {
    const actual =
      await original<
        typeof import('./helpers/validateScheduledTimetableCanonicalArchive')
      >();
    return {
      createValidatedScheduledTimetableCanonicalSnapshot: vi.fn(
        actual.createValidatedScheduledTimetableCanonicalSnapshot,
      ),
    };
  },
);
vi.mock('./helpers/workflowLease', () => ({
  acquireOrRenewPullWorkflowLease: vi.fn(async () => true),
  releasePullWorkflowLease: vi.fn(async () => {}),
}));
vi.mock('./helpers/manifestFingerprint', async (original) => ({
  ...(await original<typeof import('./helpers/manifestFingerprint')>()),
  isCanonicalManifestCurrent: vi.fn(
    async (_db, hash) => state.fingerprint === hash,
  ),
  readCanonicalManifestFingerprint: vi.fn(async () => state.fingerprint),
  recordCanonicalManifestFingerprint: vi.fn(async (_db, hash) => {
    state.fingerprint = hash;
  }),
}));
vi.mock('./helpers/stagingSync', async (original) =>
  Object.fromEntries(
    Object.keys(await original<typeof import('./helpers/stagingSync')>()).map(
      (name) => [name, vi.fn(async () => 0)],
    ),
  ),
);
vi.mock('~/util/dbQueries/retainScheduledTimetable', async (original) => {
  const actual =
    await original<
      typeof import('~/util/dbQueries/retainScheduledTimetable')
    >();
  return {
    ...actual,
    retainScheduledTimetable: vi.fn(actual.retainScheduledTimetable),
  };
});
vi.mock('~/util/dbQueries/projectScheduledTimetable', async (original) => {
  const actual =
    await original<
      typeof import('~/util/dbQueries/projectScheduledTimetable')
    >();
  return {
    ...actual,
    projectScheduledTimetable: vi.fn(actual.projectScheduledTimetable),
  };
});
vi.mock('~/util/dbQueries/operationalFacts', () => ({
  rebuildOperationalFactsRange: vi.fn(async () => []),
}));
vi.mock('~/util/statisticsSnapshot.server', () => ({
  statisticsSnapshotStore: { read: vi.fn(async () => null) },
}));
vi.mock('~/util/dbQueries/statistics', () => ({
  publishStatisticsSnapshot: vi.fn(async () => {}),
  rebuildStatisticsSnapshot: vi.fn(async () => ({
    asOf: 'test',
    issueIdsDisruptionLongest: [],
  })),
}));
vi.mock('~/util/dbQueries/sitemap', () => ({
  publishSitemapSnapshot: vi.fn(async () => {}),
  rebuildSitemapSnapshot: vi.fn(async () => ({
    asOf: 'test',
    pathEntityCount: 0,
  })),
}));
vi.mock('~/util/cloudflareCache', () => ({
  purgePublicDataCache: vi.fn(async () => {}),
}));
vi.mock('~/util/navigationCache.server', async (original) => ({
  ...(await original<typeof import('~/util/navigationCache.server')>()),
  publishNavigationCache: vi.fn(async () => {}),
}));

const canonical = scheduledTimetableCanonicalFixture();
const allocation = {
  topology: canonical.topology(),
  pattern: canonical.pattern,
};
const baseline = scheduledTimetableArchiveFixture('a', allocation);
const baselineTopologyHash = JSON.parse(
  Buffer.from(baseline.files['manifest.json']).toString(),
).identity.topology.sha256;
const successor = scheduledTimetableArchiveFixture('b', allocation);
const combined = combinedTimetableArchiveFixture();
const manifest: Manifest = {
  manifestVersion: 2,
  generatedAt: '2026-10-24T00:00:00Z',
  lines: {},
  stations: {},
  towns: {},
  landmarks: {},
  operators: {},
  services: {},
  issues: {},
  rights: { licenseData: 'test', sourceRegistry: 'test' },
};
function advertise(bundle = baseline, snapshot = canonical.archive()) {
  vi.mocked(fetchPublishedTimetable).mockImplementation(
    async (_url, params) => ({
      combinedReleaseIndex: undefined,
      sourceReview: params.sourceReview,
    }),
  );
  vi.mocked(fetchManifest).mockResolvedValue({
    ...snapshot.manifest,
    scheduledTimetable: bundle.entry,
  });
  vi.mocked(fetchArchive).mockResolvedValue(
    Buffer.from(
      zipSync({
        ...snapshot.files,
        ...Object.fromEntries(
          Object.entries(bundle.files).map(([name, bytes]) => [
            `data/scheduled-timetable/${name}`,
            bytes,
          ]),
        ),
      }),
    ),
  );
}
function advertiseCombined({
  snapshot = combined.snapshot,
  releaseBytes = combined.files.releaseBytes,
} = {}) {
  vi.mocked(fetchPublishedTimetable).mockImplementation(
    async (_url, params) => ({
      combinedReleaseIndex: combined.index,
      sourceReview: params.sourceReview,
    }),
  );
  vi.mocked(fetchManifest).mockResolvedValue(snapshot.manifest);
  vi.mocked(fetchArchive).mockResolvedValue(
    Buffer.from(
      zipSync({
        ...snapshot.files,
        'data/combined-timetable/manifest.json': combined.files.manifestBytes,
        'data/combined-timetable/timetable.json': combined.files.timetableBytes,
        'data/combined-timetable/release.json': releaseBytes,
        'data/combined-timetable/release-index.json': Buffer.from(
          JSON.stringify(combined.index),
        ),
      }),
    ),
  );
}
function workflow(requestPayload?: unknown) {
  const outputs = new Map<string, unknown>();
  const context = {
    requestPayload,
    workflowRunId: randomUUID(),
    run: vi.fn(async (name: string, callback: () => Promise<unknown>) => {
      if (!outputs.has(name)) {
        const value = await callback();
        // Simulate the durable JSON handoff; no timetable bytes belong here.
        outputs.set(
          name,
          value === undefined ? undefined : JSON.parse(JSON.stringify(value)),
        );
      }
      return outputs.get(name);
    }),
  } as unknown as WorkflowContext<PullParams>;
  const execute = state.execute;
  if (!execute) {
    throw new Error('Workflow was not registered');
  }
  return { outputs, context, run: () => execute(context) };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('MRTDOWN_DATA_URL', 'https://data.example.com');
  vi.stubEnv('REDIS_URL', undefined);
  vi.mocked(sitemapSnapshotStore.read).mockResolvedValue(null);
  vi.mocked(issueProfileSnapshotStore.read).mockResolvedValue(null);
  vi.mocked(reportReferenceSnapshotStore.read).mockResolvedValue(null);
  vi.mocked(statisticsSnapshotStore.read).mockResolvedValue(null);
  vi.mocked(rangeSnapshotStore.isCurrent).mockResolvedValue(false);
  vi.mocked(rangeSnapshotStore.hasWriter).mockResolvedValue(false);
  state.fingerprint = undefined;
  state.arrivalHead = undefined;
  vi.mocked(arrivalDepartureStore.manifest.read).mockResolvedValue(null);
  vi.mocked(arrivalDepartureStore.ready).mockResolvedValue(false);
  vi.mocked(getDb).mockReturnValue({} as ReturnType<typeof getDb>);
  vi.mocked(fetchManifest).mockResolvedValue(manifest);
  vi.mocked(fetchPublishedTimetable).mockImplementation(
    async (_url, params) => ({
      combinedReleaseIndex: undefined,
      sourceReview: params.sourceReview,
    }),
  );
  vi.mocked(fetchArchive).mockResolvedValue(Buffer.from(zipSync({})));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const result of vi.mocked(mkdtemp).mock.results) {
    await expect(access(await result.value)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  }
});

describe('published zero-SQL range inputs', () => {
  function healthyArrivalHeads(
    fingerprint = getCanonicalManifestFingerprint(manifest),
  ) {
    vi.mocked(reportReferenceSnapshotStore.read).mockResolvedValue({
      value: { fingerprint, generation: 'complete' },
    } as never);
    vi.mocked(issueProfileSnapshotStore.read).mockResolvedValue({
      value: { fingerprint, generation: 'complete' },
    } as never);
    state.arrivalHead = {
      fingerprint,
      generation: 'complete',
      sha256: 'a'.repeat(64),
    };
    vi.mocked(statisticsSnapshotStore.read).mockResolvedValue({
      value: { fingerprint, generation: 'complete' },
    } as never);
    vi.mocked(sitemapSnapshotStore.read).mockResolvedValue({
      value: { fingerprint, generation: 'complete' },
    } as never);
    vi.mocked(arrivalDepartureStore.manifest.read).mockResolvedValue({
      value: { fingerprint, generation: 'complete' },
      inputs: { arrivalInputsSha256: 'a'.repeat(64), partitions: [] },
    } as never);
    vi.mocked(arrivalDepartureStore.ready).mockResolvedValue(true);
  }
  it('returns the discovered release on a healthy empty pull without SQL', async () => {
    vi.stubEnv('REDIS_URL', 'redis://unused');
    advertiseCombined();
    const fingerprint = getCanonicalManifestFingerprint(
      combined.snapshot.manifest,
      combined.index,
    );
    healthyArrivalHeads(fingerprint);
    vi.mocked(rangeSnapshotStore.isCurrent).mockResolvedValue(true);
    vi.mocked(getDb).mockImplementation(() => {
      throw Error('SQL must stay asleep');
    });
    expect(await workflow('').run()).toEqual({
      combinedReleaseIndex: combined.index,
    });
    expect(fetchArchive).not.toHaveBeenCalled();
    expect(getDb).not.toHaveBeenCalled();
  });
  it('preserves an older saved boolean preflight result', async () => {
    vi.stubEnv('REDIS_URL', 'redis://unused');
    const pull = workflow({ combinedReleaseIndex: combined.index });
    pull.outputs.set('check-published-range-inputs', true);
    expect(await pull.run()).toEqual({
      combinedReleaseIndex: combined.index,
    });
    expect(fetchPublishedTimetable).not.toHaveBeenCalled();
    expect(getDb).not.toHaveBeenCalled();
  });
  it('keeps unchanged polls SQL-free when cold verifications cannot share a command deadline', async () => {
    vi.stubEnv('REDIS_URL', 'redis://unused');
    vi.mocked(rangeSnapshotStore.isCurrent).mockResolvedValue(true);
    healthyArrivalHeads();
    let verifying = false;
    for (const store of [
      sitemapSnapshotStore,
      arrivalInputSnapshotStore,
      stationProfileSnapshotStore,
      statisticsSnapshotStore,
      issueProfileSnapshotStore,
      reportReferenceSnapshotStore,
    ]) {
      const healthy = await store.read({ verifyPayload: true });
      vi.mocked(store.read).mockImplementationOnce(async () => {
        // Model a cold decode exhausting the deadline of a queued command.
        if (verifying) return null;
        verifying = true;
        await Promise.resolve();
        verifying = false;
        return healthy as never;
      });
    }
    vi.mocked(getDb).mockImplementation(() => {
      throw Error('SQL must stay asleep');
    });
    await workflow().run();
    expect(getDb).not.toHaveBeenCalled();
    expect(publishReportReferenceSnapshot).not.toHaveBeenCalled();
  });
  it('repairs required report references before checkpointing and skips healthy unchanged polls without SQL', async () => {
    vi.stubEnv('REDIS_URL', 'redis://unused');
    vi.mocked(rangeSnapshotStore.isCurrent).mockResolvedValue(true);
    state.fingerprint = getCanonicalManifestFingerprint(manifest);
    healthyArrivalHeads();
    vi.mocked(reportReferenceSnapshotStore.read).mockResolvedValueOnce(null);
    vi.mocked(publishReportReferenceSnapshot).mockRejectedValueOnce(
      Error('report references failed'),
    );
    const repair = workflow();
    await expect(repair.run()).rejects.toThrow('report references failed');
    expect(rangeSnapshotStore.complete).not.toHaveBeenCalled();
    expect(purgePublicDataCache).not.toHaveBeenCalled();
    await repair.run();
    expect(publishReportReferenceSnapshot).toHaveBeenLastCalledWith(
      state.fingerprint,
    );
    expect(rangeSnapshotStore.complete).toHaveBeenCalledWith(state.fingerprint);
    expect(fetchArchive).not.toHaveBeenCalled();
    vi.mocked(reportReferenceSnapshotStore.read).mockResolvedValueOnce({
      value: { fingerprint: state.fingerprint, generation: 'old' },
    } as never);
    vi.clearAllMocks();
    await workflow().run();
    expect(publishReportReferenceSnapshot).toHaveBeenCalledOnce();
    vi.mocked(getDb).mockImplementation(() => {
      throw Error('SQL must stay asleep');
    });
    vi.clearAllMocks();
    await workflow().run();
    expect(getDb).not.toHaveBeenCalled();
    expect(publishReportReferenceSnapshot).not.toHaveBeenCalled();
    expect(reportReferenceSnapshotStore.read).toHaveBeenCalledWith({
      verifyPayload: true,
    });
  });
  it('repairs sitemap inputs before completion and keeps healthy unchanged polls SQL-free', async () => {
    vi.stubEnv('REDIS_URL', 'redis://unused');
    vi.mocked(rangeSnapshotStore.isCurrent).mockResolvedValue(true);
    state.fingerprint = getCanonicalManifestFingerprint(manifest);
    vi.mocked(publishSitemapSnapshot).mockRejectedValueOnce(
      Error('sitemap publication failed'),
    );
    const repair = workflow();
    await expect(repair.run()).rejects.toThrow('sitemap publication failed');
    expect(purgePublicDataCache).not.toHaveBeenCalled();
    expect(rangeSnapshotStore.complete).not.toHaveBeenCalled();
    await repair.run();
    expect(publishSitemapSnapshot).toHaveBeenLastCalledWith(state.fingerprint);
    expect(rangeSnapshotStore.complete).toHaveBeenCalledWith(state.fingerprint);
    expect(fetchArchive).not.toHaveBeenCalled();
    healthyArrivalHeads();
    vi.mocked(getDb).mockImplementation(() => {
      throw Error('SQL must stay asleep');
    });
    vi.clearAllMocks();
    await workflow().run();
    expect(getDb).not.toHaveBeenCalled();
    expect(publishSitemapSnapshot).not.toHaveBeenCalled();
  });
  it('requires healthy Issue Profile inputs and completes publication before certifying an unchanged pull', async () => {
    vi.stubEnv('REDIS_URL', 'redis://unused');
    vi.mocked(rangeSnapshotStore.isCurrent).mockResolvedValue(true);
    state.fingerprint = getCanonicalManifestFingerprint(manifest);
    healthyArrivalHeads();
    vi.mocked(issueProfileSnapshotStore.read).mockResolvedValueOnce(null);
    vi.mocked(publishIssueProfileSnapshot).mockRejectedValueOnce(
      Error('issue publication failed'),
    );
    const repair = workflow();
    await expect(repair.run()).rejects.toThrow('issue publication failed');
    expect(rangeSnapshotStore.complete).not.toHaveBeenCalled();
    expect(purgePublicDataCache).not.toHaveBeenCalled();
    await repair.run();
    expect(publishIssueProfileSnapshot).toHaveBeenLastCalledWith(
      state.fingerprint,
    );
    expect(rangeSnapshotStore.complete).toHaveBeenCalledWith(state.fingerprint);
    vi.clearAllMocks();
    vi.mocked(getDb).mockImplementation(() => {
      throw Error('SQL must stay asleep');
    });
    await workflow().run();
    expect(getDb).not.toHaveBeenCalled();
    expect(publishIssueProfileSnapshot).not.toHaveBeenCalled();
  });
  it('repairs missing or mismatched statistics before checkpointing, then skips SQL on healthy polls', async () => {
    vi.stubEnv('REDIS_URL', 'redis://unused');
    vi.mocked(rangeSnapshotStore.isCurrent).mockResolvedValue(true);
    healthyArrivalHeads();
    state.fingerprint = getCanonicalManifestFingerprint(manifest);
    vi.mocked(statisticsSnapshotStore.read).mockResolvedValueOnce(null);
    vi.mocked(publishStatisticsSnapshot).mockRejectedValueOnce(
      Error('statistics publication failed'),
    );
    const repair = workflow();
    await expect(repair.run()).rejects.toThrow('statistics publication failed');
    expect(purgePublicDataCache).not.toHaveBeenCalled();
    expect(rangeSnapshotStore.complete).not.toHaveBeenCalled();
    await repair.run();
    expect(publishStatisticsSnapshot).toHaveBeenLastCalledWith(
      state.fingerprint,
    );
    expect(rangeSnapshotStore.complete).toHaveBeenCalledWith(state.fingerprint);
    expect(fetchArchive).not.toHaveBeenCalled();
    vi.mocked(statisticsSnapshotStore.read).mockResolvedValueOnce({
      value: { fingerprint: state.fingerprint, generation: 'old' },
    } as never);
    vi.clearAllMocks();
    await workflow().run();
    expect(publishStatisticsSnapshot).toHaveBeenCalled();
    vi.mocked(getDb).mockImplementation(() => {
      throw Error('SQL must stay asleep');
    });
    vi.clearAllMocks();
    await workflow().run();
    expect(getDb).not.toHaveBeenCalled();
    expect(publishStatisticsSnapshot).not.toHaveBeenCalled();
  });
  it('repairs missing station inputs before purge and completion, then rejects mismatched generations', async () => {
    vi.stubEnv('REDIS_URL', 'redis://unused');
    vi.mocked(rangeSnapshotStore.isCurrent).mockResolvedValue(true);
    healthyArrivalHeads();
    vi.mocked(stationProfileSnapshotStore.read).mockResolvedValueOnce(null);
    state.fingerprint = getCanonicalManifestFingerprint(manifest);
    vi.mocked(publishStationProfileSnapshot).mockRejectedValueOnce(
      Error('station publication failed'),
    );
    const run = workflow();
    await expect(run.run()).rejects.toThrow('station publication failed');
    expect(purgePublicDataCache).not.toHaveBeenCalled();
    expect(rangeSnapshotStore.complete).not.toHaveBeenCalled();
    await run.run();
    expect(publishStationProfileSnapshot).toHaveBeenLastCalledWith(
      state.fingerprint,
    );
    expect(
      vi.mocked(publishStationProfileSnapshot).mock.invocationCallOrder.at(-1),
    ).toBeLessThan(vi.mocked(purgePublicDataCache).mock.invocationCallOrder[0]);
    vi.clearAllMocks();
    vi.mocked(stationProfileSnapshotStore.read).mockResolvedValueOnce({
      value: { fingerprint: state.fingerprint, generation: 'old' },
    } as never);
    await workflow().run();
    expect(publishStationProfileSnapshot).toHaveBeenCalledOnce();
  });
  it('holds purge and checkpoint completion until departure publication succeeds', async () => {
    vi.stubEnv('REDIS_URL', 'redis://unused');
    state.fingerprint = getCanonicalManifestFingerprint(manifest);
    vi.mocked(publishArrivalDepartures).mockRejectedValueOnce(
      Error('partition publication failed'),
    );
    const run = workflow();
    await expect(run.run()).rejects.toThrow('partition publication failed');
    expect(purgePublicDataCache).not.toHaveBeenCalled();
    expect(rangeSnapshotStore.complete).not.toHaveBeenCalled();
    await run.run();
    expect(publishArrivalDepartures).toHaveBeenCalledTimes(2);
    expect(
      vi.mocked(publishArrivalDepartures).mock.invocationCallOrder[1],
    ).toBeLessThan(vi.mocked(purgePublicDataCache).mock.invocationCallOrder[0]);
    expect(
      vi.mocked(purgePublicDataCache).mock.invocationCallOrder[0],
    ).toBeLessThan(
      vi.mocked(rangeSnapshotStore.complete).mock.invocationCallOrder[0],
    );
  });

  it('repairs missing arrival metadata before restoring the range checkpoint', async () => {
    vi.stubEnv('REDIS_URL', 'redis://unused');
    vi.mocked(rangeSnapshotStore.isCurrent).mockResolvedValue(true);
    healthyArrivalHeads();
    state.arrivalHead = undefined;
    state.fingerprint = getCanonicalManifestFingerprint(manifest);
    vi.mocked(publishArrivalInputSnapshot).mockRejectedValueOnce(
      Error('arrival publication unavailable'),
    );
    const run = workflow();
    await expect(run.run()).rejects.toThrow('arrival publication unavailable');
    expect(purgePublicDataCache).not.toHaveBeenCalled();
    expect(rangeSnapshotStore.complete).not.toHaveBeenCalled();
    await run.run();
    expect(publishArrivalInputSnapshot).toHaveBeenCalledTimes(2);
    expect(publishArrivalInputSnapshot).toHaveBeenNthCalledWith(
      2,
      state.fingerprint,
    );
    expect(rangeSnapshotStore.complete).toHaveBeenCalledWith(state.fingerprint);
    expect(
      vi.mocked(publishArrivalInputSnapshot).mock.invocationCallOrder[1],
    ).toBeLessThan(
      vi.mocked(rangeSnapshotStore.complete).mock.invocationCallOrder[0],
    );
    expect(fetchArchive).not.toHaveBeenCalled();
  });

  it('keeps a completed arrival metadata publication on the SQL-free unchanged path', async () => {
    vi.stubEnv('REDIS_URL', 'redis://unused');
    vi.mocked(rangeSnapshotStore.isCurrent).mockResolvedValue(true);
    healthyArrivalHeads();
    vi.mocked(getDb).mockImplementation(() => {
      throw Error('SQL must stay asleep');
    });
    await workflow().run();
    expect(getDb).not.toHaveBeenCalled();
    expect(publishArrivalInputSnapshot).not.toHaveBeenCalled();
  });
  it('keeps matching departures SQL-free and repairs absent parts before checkpoint completion', async () => {
    vi.stubEnv('REDIS_URL', 'redis://unused');
    vi.mocked(rangeSnapshotStore.isCurrent).mockResolvedValue(true);
    const fingerprint = getCanonicalManifestFingerprint(manifest);
    healthyArrivalHeads();
    const healthy = workflow();
    await healthy.run();
    expect(getDb).not.toHaveBeenCalled();
    expect(acquireOrRenewPullWorkflowLease).not.toHaveBeenCalled();
    vi.mocked(arrivalDepartureStore.ready).mockResolvedValue(false);
    state.fingerprint = fingerprint;
    await workflow().run();
    expect(acquireOrRenewPullWorkflowLease).toHaveBeenCalled();
    expect(publishArrivalDepartures).toHaveBeenCalledOnce();
    expect(rangeSnapshotStore.complete).toHaveBeenCalledWith(fingerprint);
  });

  it('finishes an unchanged scheduled poll before getDb or lease acquisition', async () => {
    vi.stubEnv('REDIS_URL', 'redis://unused');
    vi.mocked(rangeSnapshotStore.isCurrent).mockResolvedValue(true);
    healthyArrivalHeads();
    vi.mocked(getDb).mockImplementation(() => {
      throw Error('SQL must stay asleep');
    });
    await workflow().run();
    expect(getDb).not.toHaveBeenCalled();
    expect(acquireOrRenewPullWorkflowLease).not.toHaveBeenCalled();
    expect(releasePullWorkflowLease).not.toHaveBeenCalled();
    expect(fetchArchive).not.toHaveBeenCalled();
  });

  it('does not wake SQL during failure cleanup if preflight never acquired a writer marker', async () => {
    vi.stubEnv('REDIS_URL', 'redis://unused');
    vi.mocked(fetchManifest).mockRejectedValueOnce(
      Error('upstream unavailable'),
    );
    const run = workflow();
    await expect(run.run()).rejects.toThrow('upstream unavailable');
    await state.failure?.({ context: run.context });
    expect(getDb).not.toHaveBeenCalled();
    expect(releasePullWorkflowLease).not.toHaveBeenCalled();
  });

  it('repairs a missing snapshot on unchanged SQL inputs, then checkpoints only after publication/purge', async () => {
    vi.stubEnv('REDIS_URL', 'redis://unused');
    state.fingerprint = getCanonicalManifestFingerprint(manifest);
    vi.mocked(publishRangeSnapshot).mockRejectedValueOnce(
      Error('publication unavailable'),
    );
    const run = workflow();
    await expect(run.run()).rejects.toThrow('publication unavailable');
    expect(rangeSnapshotStore.complete).not.toHaveBeenCalled();
    expect(purgePublicDataCache).not.toHaveBeenCalled();
    await run.run();
    expect(rangeSnapshotStore.complete).toHaveBeenCalledWith(state.fingerprint);
    expect(purgePublicDataCache).toHaveBeenCalled();
    expect(fetchArchive).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'completes canonical publication despite detail repair overflow (unchanged: %s)',
    async (unchanged) => {
      vi.stubEnv('REDIS_URL', 'redis://unused');
      const fingerprint = getCanonicalManifestFingerprint(manifest);
      if (unchanged) state.fingerprint = fingerprint;
      // Exercise the real best-effort wrapper; the separate Redis/SQL scenario
      // verifies that actual overflow keeps detail state dirty and falls back.
      const actual = await vi.importActual<
        typeof import('~/util/crowdReportSourceCache.server')
      >('~/util/crowdReportSourceCache.server');
      vi.mocked(tryRepairCrowdReportSources).mockImplementationOnce(
        actual.tryRepairCrowdReportSources,
      );
      vi.mocked(getDb).mockReturnValue({
        transaction: vi
          .fn()
          .mockRejectedValue(Error('Too many public report sources')),
      } as never);
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        await workflow().run();
        expect(tryRepairCrowdReportSources).toHaveBeenCalledOnce();
        expect(log).toHaveBeenCalledWith(
          'Community report source publication failed',
          expect.anything(),
        );
        expect(publishReportReferenceSnapshot).toHaveBeenCalledWith(
          fingerprint,
        );
        expect(publishArrivalDepartures).toHaveBeenCalledOnce();
        expect(rangeSnapshotStore.complete).toHaveBeenCalledWith(fingerprint);
        if (!unchanged)
          expect(recordCanonicalManifestFingerprint).toHaveBeenCalled();
      } finally {
        log.mockRestore();
      }
    },
  );

  it('publishes changed inputs before purge and checkpoints after the SQL fingerprint', async () => {
    vi.stubEnv('REDIS_URL', 'redis://unused');
    const run = workflow();
    await run.run();
    expect(publishRangeSnapshot).toHaveBeenCalledWith(
      getCanonicalManifestFingerprint(manifest),
    );
    expect(publishReportReferenceSnapshot).toHaveBeenCalledWith(
      getCanonicalManifestFingerprint(manifest),
    );
    expect(publishArrivalInputSnapshot).toHaveBeenCalledWith(
      getCanonicalManifestFingerprint(manifest),
    );
    expect(
      vi.mocked(publishArrivalInputSnapshot).mock.invocationCallOrder[0],
    ).toBeLessThan(vi.mocked(purgePublicDataCache).mock.invocationCallOrder[0]);
    expect(
      vi.mocked(publishRangeSnapshot).mock.invocationCallOrder[0],
    ).toBeLessThan(vi.mocked(purgePublicDataCache).mock.invocationCallOrder[0]);
    expect(
      vi.mocked(recordCanonicalManifestFingerprint).mock.invocationCallOrder[0],
    ).toBeLessThan(
      vi.mocked(rangeSnapshotStore.complete).mock.invocationCallOrder[0],
    );
    expect(rangeSnapshotStore.finishWriter).toHaveBeenCalledWith(
      run.context.workflowRunId,
    );
  });
});

describe('service-path publication workflow', () => {
  it('publishes all cache families and retries before purge and fingerprint completion', async () => {
    vi.stubEnv('REDIS_URL', 'redis://unused');
    vi.mocked(publishServicePathCache).mockRejectedValueOnce(
      Error('Redis unavailable'),
    );
    const run = workflow();
    await expect(run.run()).rejects.toThrow('Redis unavailable');
    expect(purgePublicDataCache).not.toHaveBeenCalled();
    expect(recordCanonicalManifestFingerprint).not.toHaveBeenCalled();
    await run.run();
    expect(publishServicePathCache).toHaveBeenCalledTimes(2);
    expect(publishServicePathCache).toHaveBeenLastCalledWith(
      run.context.workflowRunId,
    );
    expect(completePageProfileGeneration).toHaveBeenCalledWith(
      expect.anything(),
      run.context.workflowRunId,
    );
    expect(publishNavigationCache).toHaveBeenCalledOnce();
    expect(purgePublicDataCache).toHaveBeenCalledOnce();
    expect(recordCanonicalManifestFingerprint).toHaveBeenCalledOnce();
  });

  it('renews retention on an unchanged manifest without advancing the generation', async () => {
    vi.stubEnv('REDIS_URL', 'redis://unused');
    state.fingerprint = getCanonicalManifestFingerprint(manifest);
    await workflow().run();
    expect(publishServicePathCache).toHaveBeenCalledExactlyOnceWith();
    expect(completePageProfileGeneration).not.toHaveBeenCalled();
    expect(purgePublicDataCache).toHaveBeenCalledOnce();
    expect(fetchArchive).not.toHaveBeenCalled();
  });

  it('seeds an existing completed generation without touching timetable selection or other caches', async () => {
    vi.stubEnv('REDIS_URL', 'redis://unused');
    state.fingerprint = 'completed';
    await workflow({ seedServicePathCache: true }).run();
    expect(publishServicePathCache).toHaveBeenCalledExactlyOnceWith();
    expect(completePageProfileGeneration).not.toHaveBeenCalled();
    expect(fetchManifest).not.toHaveBeenCalled();
    expect(fetchArchive).not.toHaveBeenCalled();
    expect(publishNavigationCache).not.toHaveBeenCalled();
  });
});

describe('range-reference publication workflow', () => {
  it('publishes references and retries before purge/fingerprint completion', async () => {
    vi.stubEnv('REDIS_URL', 'redis://unused');
    vi.mocked(publishRangeReferenceCache).mockRejectedValueOnce(
      Error('Redis unavailable'),
    );
    const run = workflow();
    await expect(run.run()).rejects.toThrow('Redis unavailable');
    expect(purgePublicDataCache).not.toHaveBeenCalled();
    expect(recordCanonicalManifestFingerprint).not.toHaveBeenCalled();
    await run.run();
    expect(publishRangeReferenceCache).toHaveBeenCalledTimes(2);
    expect(publishRangeReferenceCache).toHaveBeenLastCalledWith(
      run.context.workflowRunId,
    );
    expect(publishServicePathCache).toHaveBeenCalledTimes(2);
    expect(publishNavigationCache).toHaveBeenCalledOnce();
    expect(purgePublicDataCache).toHaveBeenCalledOnce();
    expect(recordCanonicalManifestFingerprint).toHaveBeenCalledOnce();
  });

  it('renews unchanged manifests without a generation advance', async () => {
    vi.stubEnv('REDIS_URL', 'redis://unused');
    state.fingerprint = getCanonicalManifestFingerprint(manifest);
    await workflow().run();
    expect(publishRangeReferenceCache).toHaveBeenCalledExactlyOnceWith();
    expect(completePageProfileGeneration).not.toHaveBeenCalled();
    expect(purgePublicDataCache).toHaveBeenCalledOnce();
    expect(fetchArchive).not.toHaveBeenCalled();
  });

  it('seeds the completed generation without importing or republishing other caches', async () => {
    vi.stubEnv('REDIS_URL', 'redis://unused');
    state.fingerprint = 'complete';
    await workflow({ seedRangeReferenceCache: true }).run();
    expect(publishRangeReferenceCache).toHaveBeenCalledExactlyOnceWith();
    expect(completePageProfileGeneration).not.toHaveBeenCalled();
    expect(fetchManifest).not.toHaveBeenCalled();
    expect(publishServicePathCache).not.toHaveBeenCalled();
    expect(publishNavigationCache).not.toHaveBeenCalled();
  });

  it.each(['unconfigured', 'incomplete'] as const)(
    'refuses a %s seed',
    async (stateName) => {
      vi.stubEnv(
        'REDIS_URL',
        stateName === 'unconfigured' ? undefined : 'redis://unused',
      );
      state.fingerprint = stateName === 'incomplete' ? undefined : 'complete';
      await expect(
        workflow({ seedRangeReferenceCache: true }).run(),
      ).rejects.toThrow(
        stateName === 'unconfigured' ? 'REDIS_URL' : 'completed pull',
      );
      expect(publishRangeReferenceCache).not.toHaveBeenCalled();
    },
  );

  it('publishes references when Navigation seeding advances the shared generation', async () => {
    vi.stubEnv('REDIS_URL', 'redis://unused');
    state.fingerprint = 'complete';
    const run = workflow({ seedNavigationCache: true });
    await run.run();
    expect(completePageProfileGeneration).toHaveBeenCalledWith(
      expect.anything(),
      run.context.workflowRunId,
    );
    expect(publishRangeReferenceCache).toHaveBeenCalledExactlyOnceWith(
      run.context.workflowRunId,
    );
    expect(publishServicePathCache).toHaveBeenCalledExactlyOnceWith(
      run.context.workflowRunId,
    );
    expect(publishNavigationCache).toHaveBeenCalledExactlyOnceWith(
      run.context.workflowRunId,
    );
  });
});

describe('pull timetable admission', () => {
  it('resumes an older canonical-only manifest step without a persisted pin', async () => {
    const pull = workflow('');
    pull.outputs.set('manifest', {
      manifest,
      dataUrl: 'https://data.example.com',
      importInstant: '2026-11-28T00:00:00Z',
    });
    state.fingerprint = getCanonicalManifestFingerprint(manifest);
    vi.mocked(fetchPublishedTimetable).mockRejectedValue(
      Error('Must not select a newer public release'),
    );
    expect(await pull.run()).toEqual({ combinedReleaseIndex: null });
    expect(fetchManifest).not.toHaveBeenCalled();
    expect(fetchPublishedTimetable).not.toHaveBeenCalled();
    expect(fetchArchive).not.toHaveBeenCalled();
  });

  it('resumes an older saved manifest step with its original release index', async () => {
    advertiseCombined();
    const pull = workflow('');
    pull.outputs.set('manifest', {
      manifest: combined.snapshot.manifest,
      dataUrl: 'https://data.example.com',
      importInstant: '2026-11-28T00:00:00Z',
      pinnedIndex: combined.index,
    });
    state.fingerprint = getCanonicalManifestFingerprint(
      combined.snapshot.manifest,
      combined.index,
    );
    vi.mocked(fetchPublishedTimetable).mockRejectedValue(
      Error('Must not select a newer public release'),
    );
    expect(await pull.run()).toEqual({ combinedReleaseIndex: combined.index });
    expect(fetchPublishedTimetable).not.toHaveBeenCalled();
    expect(fetchArchive).not.toHaveBeenCalled();
  });

  it('requires a trusted index even when the combined archive contains its own index', async () => {
    advertiseCombined();
    vi.mocked(fetchPublishedTimetable).mockResolvedValue({
      combinedReleaseIndex: undefined,
      sourceReview: undefined,
    });
    await expect(workflow().run()).rejects.toThrow(
      'independently trusted release index',
    );
    expect(truncateStagingTables).not.toHaveBeenCalled();
  });

  it('rejects changed evidence and a different canonical topology before staging', async () => {
    const payload = { combinedReleaseIndex: combined.index };
    advertiseCombined({ releaseBytes: Buffer.from('{}') });
    await expect(workflow(payload).run()).rejects.toThrow('expected SHA-256');
    advertiseCombined({ snapshot: canonical.archive() });
    await expect(workflow(payload).run()).rejects.toThrow(
      'topology differs from canonical data',
    );
    expect(truncateStagingTables).not.toHaveBeenCalled();
    expect(recordCanonicalManifestFingerprint).not.toHaveBeenCalled();
  });

  it('keeps the discovered release across callbacks and checks changed public evidence', async () => {
    advertiseCombined();
    state.fingerprint = getCanonicalManifestFingerprint(
      combined.snapshot.manifest,
    );
    const pull = workflow('');
    vi.mocked(fetchArchive).mockRejectedValueOnce(new Error('download failed'));
    await expect(pull.run()).rejects.toThrow('download failed');

    const releaseBytes = Buffer.concat([
      combined.files.releaseBytes,
      Buffer.from('\n'),
    ]);
    const rotated = {
      ...combined.index,
      releaseSha256: hashBytes(releaseBytes),
    };
    advertiseCombined({ releaseBytes });
    vi.mocked(fetchPublishedTimetable).mockResolvedValue({
      combinedReleaseIndex: rotated,
      sourceReview: undefined,
    });
    await expect(pull.run()).rejects.toThrow('expected SHA-256');
    expect(fetchManifest).toHaveBeenCalledOnce();

    // A new run sees the publisher's current index. A successful old
    // fingerprint cannot make changed release evidence acceptable.
    advertiseCombined();
    vi.mocked(fetchPublishedTimetable).mockResolvedValue({
      combinedReleaseIndex: rotated,
      sourceReview: undefined,
    });
    state.fingerprint = getCanonicalManifestFingerprint(
      combined.snapshot.manifest,
      combined.index,
    );
    await expect(workflow('').run()).rejects.toThrow('expected SHA-256');
    expect(fetchManifest).toHaveBeenCalledTimes(2);
    expect(truncateStagingTables).not.toHaveBeenCalled();
    expect(recordCanonicalManifestFingerprint).not.toHaveBeenCalled();
  });

  it.each([undefined, '', {}])(
    'keeps empty GTFS-free pulls working: %s',
    async (payload) => {
      const pull = workflow(payload);
      await pull.run();
      expect(truncateStagingTables).toHaveBeenCalledOnce();
      expect(retainScheduledTimetable).not.toHaveBeenCalled();
      expect(projectScheduledTimetable).not.toHaveBeenCalled();
      expect(
        createValidatedScheduledTimetableCanonicalSnapshot,
      ).not.toHaveBeenCalled();
      expect(mkdtemp).not.toHaveBeenCalled();
      expect(publishNavigationCache).not.toHaveBeenCalled();
      expect(publishRangeSnapshot).not.toHaveBeenCalled();
      expect(publishArrivalDepartures).not.toHaveBeenCalled();
      expect(rangeSnapshotStore.markWriter).not.toHaveBeenCalled();
      expect(purgePublicDataCache).toHaveBeenCalledOnce();
      expect(recordCanonicalManifestFingerprint).toHaveBeenCalledOnce();
      expect(releasePullWorkflowLease).toHaveBeenCalledWith(
        expect.anything(),
        pull.context.workflowRunId,
      );
      await workflow().run();
      expect(fetchArchive).toHaveBeenCalledOnce();
    },
  );

  it('rejects invalid signed payloads before acquiring a lease', async () => {
    await expect(workflow({ sourceReview: {} }).run()).rejects.toThrow(
      'Invalid canonical pull request',
    );
    expect(acquireOrRenewPullWorkflowLease).not.toHaveBeenCalled();
  });

  it('retries Redis publication and edge purge under the same generation before recording success', async () => {
    vi.stubEnv('REDIS_URL', 'redis://unused');
    vi.mocked(publishNavigationCache).mockRejectedValueOnce(
      new Error('Redis timed out'),
    );
    vi.mocked(purgePublicDataCache).mockRejectedValueOnce(
      new Error('Cloudflare timed out'),
    );
    const pull = workflow();

    await expect(pull.run()).rejects.toThrow('Redis timed out');
    expect(purgePublicDataCache).not.toHaveBeenCalled();
    expect(recordCanonicalManifestFingerprint).not.toHaveBeenCalled();

    await expect(pull.run()).rejects.toThrow('Cloudflare timed out');
    expect(recordCanonicalManifestFingerprint).not.toHaveBeenCalled();

    await pull.run();
    expect(truncateStagingTables).toHaveBeenCalledOnce();
    const generation = pull.context.workflowRunId;
    expect(
      vi.mocked(completePageProfileGeneration).mock.calls.map(([, id]) => id),
    ).toEqual([generation, generation]);
    expect(vi.mocked(publishNavigationCache).mock.calls).toEqual([
      [generation],
      [generation],
    ]);
    expect(purgePublicDataCache).toHaveBeenCalledTimes(2);
    expect(recordCanonicalManifestFingerprint).toHaveBeenCalledOnce();
  });

  it('rejects an advertised incomplete bundle before staging or recording success', async () => {
    advertise();
    vi.mocked(fetchArchive).mockResolvedValue(Buffer.from(zipSync({})));
    const pull = workflow({ sourceReview: retentionReview(baseline) });
    await expect(pull.run()).rejects.toThrow('ENOENT');
    expect(truncateStagingTables).not.toHaveBeenCalled();
    expect(recordCanonicalManifestFingerprint).not.toHaveBeenCalled();
    expect(retainScheduledTimetable).not.toHaveBeenCalled();
    expect(projectScheduledTimetable).not.toHaveBeenCalled();
    await state.failure?.({ context: pull.context });
    expect(releasePullWorkflowLease).toHaveBeenCalledWith(
      expect.anything(),
      pull.context.workflowRunId,
    );
  });

  it.each([
    ['topology', 'topology fingerprint'],
    ['root hash', 'older @mrtdown/core schema'],
    ['file set', 'files in archive.zip differ from manifest.json'],
    ['path', 'ordered path'],
    ['platform', 'boarding status'],
    ['date', 'inactive on 2026-10-24'],
  ])(
    'rejects incompatible %s before retention or staging',
    async (kind, message) => {
      const fixture = scheduledTimetableCanonicalFixture();
      if (kind === 'topology' || kind === 'root hash') {
        fixture.canonical.lines[0].serviceIds.push('other-service');
      } else if (kind === 'path') {
        fixture.canonical.services[0].revisions[0].path.stations.reverse();
      } else if (kind === 'platform') {
        const platform = fixture.canonical.stations[0].layout?.platforms?.[0];
        if (!platform) {
          throw new Error('Missing fixture platform');
        }
        platform.boardingStatus = 'not_in_service';
      } else if (kind === 'date') {
        fixture.canonical.services[0].revisions[0].startAt = '2026-10-25';
      }
      const snapshot = fixture.archive();
      if (kind === 'root hash') {
        snapshot.manifest = canonical.archive().manifest;
      } else if (kind === 'file set') {
        snapshot.files['data/line/extra.json'] =
          snapshot.files['data/line/line.json'];
      }
      const bundle =
        kind === 'topology' || kind === 'root hash' || kind === 'file set'
          ? baseline
          : scheduledTimetableArchiveFixture('a', {
              topology: fixture.topology(),
              pattern: fixture.pattern,
            });
      advertise(bundle, snapshot);
      await expect(
        workflow({ sourceReview: retentionReview(bundle) }).run(),
      ).rejects.toThrow(message);
      expect(retainScheduledTimetable).not.toHaveBeenCalled();
      expect(projectScheduledTimetable).not.toHaveBeenCalled();
      expect(truncateStagingTables).not.toHaveBeenCalled();
      expect(recordCanonicalManifestFingerprint).not.toHaveBeenCalled();
    },
  );
});

const url = process.env.TEST_TIMETABLE_DATABASE_URL;
const schema = `gtfs_pull_test_${randomUUID().replaceAll('-', '')}`;
describe.skipIf(!url)('pull PostgreSQL admission and projection', () => {
  let admin: Pool;
  let pool: Pool;
  beforeAll(async () => {
    admin = new Pool({ connectionString: url });
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({
      connectionString: url,
      options: `-c search_path=${schema},public`,
    });
    const migrations = new URL('../../../drizzle/', import.meta.url);
    for (const migration of (await readdir(migrations, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map(({ name }) => name)
      .sort()) {
      const sql = await readFile(
        new URL(`${migration}/migration.sql`, migrations),
        'utf8',
      );
      await pool.query(sql.replaceAll('"public".', `"${schema}".`));
    }
  });
  beforeEach(async () => {
    await pool.query('TRUNCATE scheduled_timetables CASCADE');
    vi.mocked(getDb).mockReturnValue(drizzle({ client: pool, relations }));
    advertise();
  });
  afterAll(async () => {
    await pool?.end();
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    }
  });
  const rows = async () =>
    (
      await pool.query(
        'SELECT * FROM scheduled_timetables ORDER BY manifest_sha256',
      )
    ).rows;

  const projections = async () =>
    (
      await pool.query(
        'SELECT * FROM scheduled_departure_projections ORDER BY manifest_sha256',
      )
    ).rows;

  it('finishes an empty pull using the published, previously projected release without rewriting departures', async () => {
    advertiseCombined();
    await expect(workflow('').run()).rejects.toThrow('source-review-required');
    expect(await rows()).toEqual([]);

    const sourceReview: ScheduledTimetableSourceReview = {
      ...retentionReview(baseline),
      successor: {
        manifestSha256: combined.index.manifestSha256,
        snapshotSha256: combined.capture.sha256,
      },
      reviewedAt: '2026-11-03T00:00:00Z',
    };
    vi.mocked(truncateStagingTables).mockRejectedValueOnce(
      new Error('callback did not finish'),
    );
    const firstPull = workflow({
      combinedReleaseIndex: combined.index,
      sourceReview,
    });
    firstPull.outputs.set('manifest', {
      manifest: combined.snapshot.manifest,
      dataUrl: 'https://data.example.com',
      importInstant: '2026-11-03T00:00:00Z',
      pinnedIndex: combined.index,
    });
    await expect(firstPull.run()).rejects.toThrow('callback did not finish');
    const retained = await rows();
    const completed = await projections();
    expect(completed).toHaveLength(1);
    expect(completed[0].completed_at).not.toBeNull();
    expect(state.fingerprint).toBeUndefined();

    const tables = [
      'combined_departure_occurrences',
      'combined_departure_memberships',
    ];
    await pool.query(`CREATE FUNCTION reject_departure_write()
      RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        RAISE EXCEPTION 'unexpected departure rewrite';
      END $$`);
    for (const table of tables) {
      await pool.query(`CREATE TRIGGER reject_departure_write
        BEFORE INSERT OR UPDATE OR DELETE ON ${table}
        FOR EACH STATEMENT EXECUTE FUNCTION reject_departure_write()`);
    }
    const actual = await vi.importActual<
      typeof import('./helpers/manifestFingerprint')
    >('./helpers/manifestFingerprint');
    vi.mocked(recordCanonicalManifestFingerprint).mockImplementationOnce(
      actual.recordCanonicalManifestFingerprint,
    );
    // The public index supplies the identity for an empty recurring pull.
    const replay = workflow('');
    try {
      expect(await replay.run()).toEqual({
        combinedReleaseIndex: combined.index,
      });
    } finally {
      await pool.query('DROP FUNCTION reject_departure_write() CASCADE');
    }
    expect(await rows()).toEqual(retained);
    expect(await projections()).toEqual(completed);
    expect(replay.outputs.has('release-pull-lease')).toBe(true);
    const fingerprint = getCanonicalManifestFingerprint(
      combined.snapshot.manifest,
      combined.index,
    );
    expect(await actual.isCanonicalManifestCurrent(getDb(), fingerprint)).toBe(
      true,
    );

    // A second valid release-evidence encoding for the same manifest cannot
    // silently reuse the receipt and projection under a different release pin.
    const releaseBytes = Buffer.concat([
      combined.files.releaseBytes,
      Buffer.from('\n'),
    ]);
    const changedEvidence = {
      ...combined.index,
      releaseSha256: hashBytes(releaseBytes),
    };
    advertiseCombined({ releaseBytes });
    vi.mocked(fetchPublishedTimetable).mockResolvedValue({
      combinedReleaseIndex: changedEvidence,
      sourceReview: undefined,
    });
    await expect(workflow('').run()).rejects.toThrow(
      'retained-combined-release-index-mismatch',
    );
    expect(await projections()).toEqual(completed);
    expect(await rows()).toEqual(retained);
    expect(await actual.isCanonicalManifestCurrent(getDb(), fingerprint)).toBe(
      true,
    );
    await pool.query('DELETE FROM metadata WHERE key = $1', [
      MANIFEST_FINGERPRINT_METADATA_KEY,
    ]);
  });

  it('indexes an admitted combined successor against live topology and retains the legacy rollback target', async () => {
    const legacy = scheduledTimetableArchiveFixture('a', {
      topology: combined.topology,
      pattern: combined.canonical.pattern,
      customize(timetable, metadata) {
        const date = '2026-11-30';
        metadata.feedRange = { startDate: date, endDate: date };
        metadata.sourceFeedInfo[0].feed_start_date = '20261130';
        metadata.sourceFeedInfo[0].feed_end_date = '20261130';
        timetable.timetable.calendars[0].exceptions[0].date = date;
        timetable.assignments[0].dateRanges = [metadata.feedRange];
      },
    });
    advertise(legacy, combined.snapshot);
    await workflow({ sourceReview: retentionReview(legacy) }).run();
    const first = await rows();
    const [legacyProjection] = await projections();

    advertiseCombined();
    const combinedReleaseIndex = combined.index;
    await expect(workflow({ combinedReleaseIndex }).run()).rejects.toThrow(
      'source-review-required',
    );
    expect(await rows()).toEqual(first);

    const sourceReview: ScheduledTimetableSourceReview = {
      ...retentionReview(successor, legacy),
      successor: {
        manifestSha256: combined.index.manifestSha256,
        snapshotSha256: combined.capture.sha256,
      },
      reviewedAt: '2026-11-03T00:00:00Z',
    };
    vi.mocked(fetchPublishedTimetable).mockResolvedValue({
      combinedReleaseIndex,
      sourceReview,
    });
    expect(await workflow('').run()).toEqual({
      combinedReleaseIndex,
    });
    const retained = await rows();
    expect(retained).toHaveLength(2);
    const row = retained.find(
      ({ manifest_sha256 }) =>
        manifest_sha256 === combined.index.manifestSha256,
    );
    expect(row).toMatchObject({
      predecessor_sha256: legacy.entry.manifestSha256,
      combined_release: { index: combined.index },
      manifest_bytes: combined.files.manifestBytes,
      timetable_bytes: combined.files.timetableBytes,
      release_bytes: combined.files.releaseBytes,
      pages_entry: null,
      notice_bytes: null,
      import_record: { sourceReview },
    });
    const projected = await projections();
    expect(projected).toContainEqual(legacyProjection);
    const projection = projected.find(
      (row) => row.manifest_sha256 === combined.index.manifestSha256,
    );
    expect(projection).toMatchObject({
      projector_version: COMBINED_DEPARTURE_PROJECTOR_VERSION,
      maximum_departure_seconds: '90060',
    });
    expect(projection.completed_at).not.toBeNull();
    expect(
      (
        await pool.query(
          'SELECT stop_sequence FROM combined_departure_occurrences ORDER BY occurrence_index',
        )
      ).rows,
    ).toEqual(
      combined.sequences
        .slice(0, 3)
        .map((stop_sequence) => ({ stop_sequence })),
    );
    expect(
      (
        await pool.query(
          'SELECT platform_ids FROM combined_departure_memberships ORDER BY service_id, stop_sequence',
        )
      ).rows,
    ).toHaveLength(6);

    // Promote the synthetic archive into the isolated live schema. The
    // workflow harness mocks staging; the reader uses its real default loader.
    const staging = await vi.importActual<
      typeof import('./helpers/stagingSync')
    >('./helpers/stagingSync');
    const database = getDb();
    const { operators, lines, stations, services } =
      combined.canonical.canonical;
    const hashed = <T extends { id: string }>(entities: T[]) =>
      entities.map((entity) => ({
        ...entity,
        hash: hashBytes(Buffer.from(JSON.stringify(entity))),
      }));
    await staging.insertOperatorsStaging(database, hashed(operators));
    await staging.insertTownsStaging(
      database,
      hashed([{ id: 'town', name: operators[0].name }]),
    );
    const stagedLines = await staging.insertLinesStaging(
      database,
      hashed(lines),
    );
    await staging.insertStationsStaging(database, hashed(stations));
    await staging.insertServicesStaging(database, hashed(services));
    await staging.syncOperatorsTownsLandmarksUpserts(database);
    await staging.syncLines(database);
    await staging.syncStations(database);
    await staging.syncServices(database);
    await staging.syncStationPlatformServices(database);
    await staging.finalizePull(database, {
      canonicalTopologyComplete: stagedLines === lines.length,
    });

    const scope = {
      stationId: 'station-1',
      lineId: 'line',
      destinationStationId: 'station-2',
    };
    const multi = { ...scope, serviceIds: ['service-shared', 'service'] };
    const exact = { ...scope, serviceId: 'service' };
    const window = {
      startInstant: '2026-12-01T00:59:59+08:00',
      endInstant: '2026-12-01T01:00:01+08:00',
    };
    const selectDate = (serviceDate: string) =>
      withSelectedScheduledTimetable(
        database,
        { scope: multi, serviceDate },
        async (_tx, selection) => selection,
      );
    const metadata = parseArrivalInputs(
      JSON.parse(
        JSON.stringify(
          await database.transaction(readArrivalInputs, {
            isolationLevel: 'repeatable read',
            accessMode: 'read only',
          }),
        ),
      ),
    );
    const validatedScope = ScheduledTimetableRequestScopeSchema.parse(multi);
    const metadataPolicy = createTimetableSelectionPolicy({
      scope: validatedScope,
      topology: metadata.topology,
      history: readArrivalInputHistory(metadata),
      indexed: metadata.projections,
      loopRevisions: [],
    });
    for (const date of [
      '2026-11-28',
      '2026-11-29',
      '2026-11-30',
      '2026-12-01',
    ]) {
      expect(
        metadataPolicy.select(
          date,
          selectArrivalInputCoverage(metadata, validatedScope, date),
        ),
      ).toEqual(await selectDate(date));
    }
    const empty = await selectDate('2026-11-29');
    expect(empty.selected?.coverage).toMatchObject({ activeTripCount: 0 });
    expect((await selectDate('2026-11-28')).attempts[0].reason).toBe(
      'outside-feed-range',
    );
    expect((await selectDate('2026-12-01')).attempts[0].reason).toBe(
      'outside-feed-range',
    );

    expect(
      await queryIndexedScheduledDepartures(database, {
        startInstant: '2026-11-29T12:00:00+08:00',
        endInstant: '2026-11-29T13:00:00+08:00',
        scope: multi,
      }),
    ).toMatchObject({
      complete: true,
      untimedDepartureCount: 0,
      departures: [],
    });

    const overnight = await queryIndexedScheduledDepartures(database, {
      ...window,
      scope: multi,
    });
    expect(overnight.untimedDepartureCount).toBe(1);
    expect(overnight.departures).toMatchObject([
      {
        manifestSha256: combined.index.manifestSha256,
        providerTripId: 'trip',
        stopSequence: combined.sequences[0],
        serviceDate: '2026-11-30',
        departureSeconds: 90_000,
        departureInstant: '2026-11-30T17:00:00Z',
        precision: 'exact',
        platformSemantics: 'distinct-platform-associations',
        platformIds: ['platform-1', 'platform-shared'],
        boardingByService: [
          {
            serviceId: 'service',
            revisionId: 'revision',
            platformIds: ['platform-1'],
          },
          {
            serviceId: 'service-shared',
            revisionId: 'shared-revision',
            platformIds: ['platform-1', 'platform-shared'],
          },
        ],
      },
      {
        stopSequence: combined.sequences[1],
        precision: 'approximate',
        platformSemantics: 'complete-source-alternatives',
        platformIds: ['platform-common'],
      },
    ]);
    const partition = await database.transaction((tx) =>
      readDeparturePartition(
        tx,
        { projectionId: projection.id, stationId: scope.stationId },
        projection.projector_version,
      ),
    );
    const expanded = [...expandDeparturePartition(partition)];
    const timed = expanded.filter((row) => row.departure_seconds !== null);
    expect(timed).toHaveLength(overnight.departures.length);
    expect(
      expanded.filter((row) => row.departure_seconds === null),
    ).toHaveLength(overnight.untimedDepartureCount);
    for (const departure of overnight.departures) {
      expect(timed).toContainEqual(
        expect.objectContaining({
          service_date: departure.serviceDate,
          stop_sequence: departure.stopSequence,
          departure_seconds: departure.departureSeconds,
          platform_semantics: departure.platformSemantics,
          boardingByService: departure.boardingByService,
        }),
      );
    }
    const common = await queryIndexedScheduledDepartures(database, {
      ...window,
      scope: { ...multi, platformId: 'platform-common' },
    });
    expect(common.departures.map(({ stopSequence }) => stopSequence)).toEqual([
      combined.sequences[1],
    ]);
    expect(common.untimedDepartureCount).toBe(1);
    const single = await queryIndexedScheduledDepartures(database, {
      ...window,
      scope: { ...exact, platformId: 'platform-1' },
    });
    expect(
      single.departures.map(({ serviceId, stopSequence }) => [
        serviceId,
        stopSequence,
      ]),
    ).toEqual([['service', combined.sequences[0]]]);
    expect(single.untimedDepartureCount).toBe(0);
    const reviewed = await queryIndexedScheduledDepartures(database, {
      ...window,
      scope: {
        ...scope,
        serviceId: 'service-shared',
        platformId: 'platform-1',
      },
    });
    expect(reviewed.departures).toMatchObject([
      { serviceId: 'service-shared', stopSequence: combined.sequences[0] },
    ]);
    const loopScope = {
      ...scope,
      serviceId: 'service-shared',
      destinationStationId: scope.stationId,
    };
    const profile = await getStationProfileReadModel(scope.stationId);
    expect(profile.data.arrivalLines[0].arrivalTimings).toContainEqual(
      expect.objectContaining({
        serviceId: loopScope.serviceId,
        destinationStationId: loopScope.destinationStationId,
        isLoop: true,
      }),
    );
    expect(
      await queryIndexedScheduledDepartures(database, {
        ...window,
        scope: loopScope,
      }),
    ).toMatchObject({ departures: [], complete: false });
    const loop = await queryIndexedScheduledDepartures(database, {
      ...window,
      scope: loopScope,
      loop: true,
    });
    expect(
      await queryIndexedScheduledDepartures(database, {
        ...window,
        scope: loopScope,
        loop: true,
      }),
    ).toEqual(loop);
    expect(loop.departures).toMatchObject([
      {
        serviceId: 'service-shared',
        destinationStationId: 'station-2',
        stopSequence: combined.sequences[0],
      },
      { stopSequence: combined.sequences[1] },
    ]);
    expect(loop.untimedDepartureCount).toBe(1);
    // Reuse the combined fixture's shared boarding, reviewed nondefault platform,
    // loop termini and 25h tail to compare the published assembler with SQL.
    vi.mocked(arrivalDepartureStore.read).mockResolvedValue(partition);
    const refs = [
      {
        projectionId: partition.projectionId,
        stationId: partition.stationId,
        sha256: 'a'.repeat(64),
        bytes: 1,
      },
    ];
    for (const request of [
      { scope: { ...exact, platformId: 'platform-common' } },
      {
        scope: {
          ...scope,
          serviceId: 'service-shared',
          platformId: 'platform-1',
        },
      },
      { scope: loopScope, loop: true as const },
    ]) {
      const options = {
        ...request,
        referenceInstant: window.startInstant,
        endInstant: window.endInstant,
        limit: 20,
      };
      expect(
        (await assemblePublishedStationArrivals(options, metadata, refs))
          .decision,
      ).toEqual(await readStationArrivalSource(database, options));
    }
    const emptyLoop = await queryIndexedScheduledDepartures(database, {
      startInstant: '2026-11-29T12:00:00+08:00',
      endInstant: '2026-11-29T13:00:00+08:00',
      scope: loopScope,
      loop: true,
    });
    expect(emptyLoop).toMatchObject({ departures: [], complete: true });
    await expect(
      queryIndexedScheduledDepartures(database, {
        ...window,
        scope: exact,
        loop: true,
      }),
    ).rejects.toThrow('Loop timetable requests require a canonical loop');
    await expect(
      queryIndexedScheduledDepartures(database, {
        ...window,
        scope: { ...exact, platformId: 'platform-shared' },
      }),
    ).rejects.toThrow('Timetable request platform does not belong');

    expect(
      (
        await queryIndexedScheduledDepartures(database, {
          ...window,
          scope: { ...multi, platformId: 'platform-closed' },
        })
      ).departures,
    ).toEqual([]);

    const exactSelection = (rollback?: ScheduledTimetableRollbackOptions) =>
      withSelectedScheduledTimetable(
        database,
        {
          scope: exact,
          serviceDate: '2026-11-30',
          rollback,
        },
        async (_tx, selection) => selection,
      );
    expect((await exactSelection()).selected?.version.format).toBe('combined');
    const rollback: ScheduledTimetableRollbackOptions = {
      selectionInstant: row.import_record.importInstant,
      review: {
        schemaVersion: 1,
        documentKind: 'scheduled-timetable-rollback-review',
        from: sourceReview.successor,
        to: {
          manifestSha256: legacy.entry.manifestSha256,
          snapshotSha256: legacy.entry.capture.sha256,
        },
        dateRange: { startDate: '2026-11-30', endDate: '2026-11-30' },
        scope: exact,
        reviewedAt: row.import_record.importInstant,
        reviewer: 'Synthetic rollback reviewer',
        reason: 'Verify legacy rollback',
      },
    };
    expect(await exactSelection(rollback)).toMatchObject({
      selected: { version: { format: 'legacy' } },
      rollback: { status: 'applied' },
    });
    const rollbackPolicy = createTimetableSelectionPolicy({
      scope: exact,
      topology: metadata.topology,
      history: readArrivalInputHistory(metadata),
      indexed: metadata.projections,
      loopRevisions: [],
      rollback,
    });
    expect(
      rollbackPolicy.select(
        '2026-11-30',
        selectArrivalInputCoverage(metadata, exact, '2026-11-30'),
      ),
    ).toEqual(await exactSelection(rollback));

    const multiRollback = await withSelectedScheduledTimetable(
      database,
      {
        scope: multi,
        serviceDate: '2026-11-30',
        rollback: { ...rollback, review: { ...rollback.review, scope: multi } },
      },
      async (_tx, selection) => selection,
    );
    expect(multiRollback).toMatchObject({
      selected: null,
      rollback: {
        status: 'rejected',
        blockers: ['rollback-target-is-not-eligible'],
      },
    });

    await pool.query(
      'DELETE FROM scheduled_departure_days WHERE projection_id = $1 AND service_date = $2',
      [projection.id, '2026-11-30'],
    );
    expect((await selectDate('2026-11-30')).attempts[0].reason).toBe(
      'day-not-indexed',
    );

    state.fingerprint = undefined;
    await workflow({ combinedReleaseIndex }).run();
    expect(await rows()).toEqual(retained);
    expect((await selectDate('2026-11-30')).selected?.projectionId).toBe(
      projection.id,
    );
    // An intentional rebuild bypasses even the successful same-input fingerprint.
    await pool.query(
      "UPDATE scheduled_departure_projections SET completed_at = '2000-01-01 00:00:00+00' WHERE id = $1",
      [projection.id],
    );
    const beforeRebuild = await projections();
    await workflow({
      combinedReleaseIndex,
      rebuildScheduledTimetableProjection: true,
    }).run();
    expect(await projections()).not.toEqual(beforeRebuild);
    expect((await selectDate('2026-11-30')).selected?.projectionId).toBe(
      projection.id,
    );
    await staging.syncOperatorsTownsLandmarksUpserts(database);
    await pool.query(
      "UPDATE station_platforms SET label = 'Different canonical label' WHERE platform_id = 'platform-1'",
    );
    await staging.finalizePull(database, { canonicalTopologyComplete: true });
    expect((await selectDate('2026-11-30')).attempts[0].reason).toBe(
      'topology-mismatch',
    );
    await staging.syncOperatorsTownsLandmarksUpserts(database);
    await pool.query(
      "UPDATE station_platforms SET label = 'A' WHERE platform_id = 'platform-1'",
    );
    await staging.finalizePull(database, { canonicalTopologyComplete: true });

    const snapshot = await createValidatedScheduledTimetableCanonicalSnapshot(
      combined.snapshot.manifest,
      new ZipStore(Buffer.from(zipSync(combined.snapshot.files))),
    );
    try {
      await pool.query(
        'UPDATE scheduled_timetables SET release_bytes = $1 WHERE manifest_sha256 = $2',
        [
          Buffer.alloc(combined.files.releaseBytes.length),
          combined.index.manifestSha256,
        ],
      );
      await expect(
        projectScheduledTimetable(database, {
          manifestSha256: combined.index.manifestSha256,
          projectorVersion: COMBINED_DEPARTURE_PROJECTOR_VERSION,
          canonicalDataDir: snapshot.canonicalDataDir,
        }),
      ).rejects.toThrow('expected SHA-256');
      expect(await exactSelection()).toMatchObject({
        selected: { version: { format: 'legacy' } },
        attempts: [{ reason: 'projection-incomplete' }, { reason: 'eligible' }],
      });
    } finally {
      await snapshot.dispose();
    }
  });

  it('projects before staging, replays admission and preserves historical projections', async () => {
    const pull = workflow({ sourceReview: retentionReview(baseline) });
    await pull.run();
    const first = await rows();
    const [projection] = await projections();
    expect(projection).toMatchObject({
      manifest_sha256: baseline.entry.manifestSha256,
      projector_version: SCHEDULED_DEPARTURE_PROJECTOR_VERSION,
      topology_sha256: baselineTopologyHash,
    });
    expect(projection.completed_at).not.toBeNull();
    expect(
      (await pool.query('SELECT * FROM scheduled_departure_days')).rows,
    ).toHaveLength(1);
    expect(
      (await pool.query('SELECT * FROM scheduled_departure_scopes')).rows,
    ).toHaveLength(1);
    expect(
      (await pool.query('SELECT * FROM scheduled_departure_occurrences')).rows,
    ).toHaveLength(1);
    expect(
      vi.mocked(projectScheduledTimetable).mock.invocationCallOrder[0],
    ).toBeLessThan(
      vi.mocked(truncateStagingTables).mock.invocationCallOrder[0],
    );
    expect(first).toHaveLength(1);
    expect(first[0].import_record.importInstant).toBe(
      (pull.outputs.get('manifest') as { importInstant: string }).importInstant,
    );
    expect(first[0].timetable_bytes).toEqual(baseline.files['timetable.json']);
    expect(
      [...pull.outputs.values()].every(
        (value) => JSON.stringify(value ?? null).length < 10_000,
      ),
    ).toBe(true);
    await workflow().run();
    expect(fetchArchive).toHaveBeenCalledOnce();
    expect(projectScheduledTimetable).toHaveBeenCalledOnce();
    // Force another parse (e.g. a pipeline rebuild) without a fresh review.
    state.fingerprint = undefined;
    await workflow().run();
    expect(await rows()).toEqual(first);
    expect(retainScheduledTimetable).toHaveBeenCalledTimes(2);
    const [reused] = await projections();
    expect(reused).toEqual(projection);
    advertise(successor);
    await workflow({
      sourceReview: retentionReview(successor, baseline),
    }).run();
    expect(await rows()).toHaveLength(2);
    expect(await projections()).toHaveLength(2);
    expect(await projections()).toContainEqual(reused);
    expect(projectScheduledTimetable).toHaveBeenCalledTimes(3);
    expect(fetchArchive).toHaveBeenCalledTimes(3);
    expect(truncateStagingTables).toHaveBeenCalledTimes(3);
  });

  it('blocks missing or wrong source review while preserving retained data and the successful fingerprint', async () => {
    await workflow({ sourceReview: retentionReview(baseline) }).run();
    const first = await rows();
    const previousProjections = await projections();
    const fingerprint = state.fingerprint;
    vi.clearAllMocks();
    advertise(successor);
    for (const sourceReview of [
      undefined,
      retentionReview(baseline),
      retentionReview(successor),
    ]) {
      await expect(workflow({ sourceReview }).run()).rejects.toThrow(
        /retention blocked: source-review-(required|mismatch)/,
      );
      expect(await rows()).toEqual(first);
    }
    expect(await projections()).toEqual(previousProjections);
    expect(state.fingerprint).toBe(fingerprint);
    expect(projectScheduledTimetable).not.toHaveBeenCalled();
    expect(truncateStagingTables).not.toHaveBeenCalled();
    expect(recordCanonicalManifestFingerprint).not.toHaveBeenCalled();
  });

  it('revalidates retained history against changed canonical data without rewriting rows or success', async () => {
    await workflow({ sourceReview: retentionReview(baseline) }).run();
    const first = await rows();
    const previousProjections = await projections();
    const fingerprint = state.fingerprint;
    vi.clearAllMocks();
    const changed = scheduledTimetableCanonicalFixture();
    changed.canonical.lines[0].serviceIds.push('other-service');
    advertise(baseline, changed.archive());
    await expect(workflow().run()).rejects.toThrow('topology fingerprint');
    expect(await rows()).toEqual(first);
    expect(await projections()).toEqual(previousProjections);
    expect(state.fingerprint).toBe(fingerprint);
    expect(retainScheduledTimetable).not.toHaveBeenCalled();
    expect(projectScheduledTimetable).not.toHaveBeenCalled();
    expect(truncateStagingTables).not.toHaveBeenCalled();
    expect(recordCanonicalManifestFingerprint).not.toHaveBeenCalled();
  });

  it('lets an ordinary pull repair a failed explicit rebuild of a current manifest', async () => {
    vi.stubEnv('REDIS_URL', 'redis://unused');
    let completedFingerprint: string | undefined;
    vi.mocked(rangeSnapshotStore.isCurrent).mockImplementation(
      async (fingerprint) => completedFingerprint === fingerprint,
    );
    vi.mocked(rangeSnapshotStore.complete).mockImplementation(
      async (fingerprint) => {
        completedFingerprint = fingerprint;
      },
    );
    vi.mocked(rangeSnapshotStore.invalidateCompletion).mockImplementation(
      async () => {
        completedFingerprint = undefined;
      },
    );
    const actual = await vi.importActual<
      typeof import('./helpers/manifestFingerprint')
    >('./helpers/manifestFingerprint');
    const fingerprint = getCanonicalManifestFingerprint({
      ...canonical.archive().manifest,
      scheduledTimetable: baseline.entry,
    });
    vi.mocked(recordCanonicalManifestFingerprint).mockImplementationOnce(
      actual.recordCanonicalManifestFingerprint,
    );
    await workflow({ sourceReview: retentionReview(baseline) }).run();
    expect(await actual.isCanonicalManifestCurrent(getDb(), fingerprint)).toBe(
      true,
    );
    expect(completedFingerprint).toBe(fingerprint);
    const [projection] = await projections();

    await pool.query(`ALTER TABLE scheduled_departure_days
      ADD CONSTRAINT synthetic_projection_failure CHECK (active_trip_count = 0) NOT VALID`);
    try {
      vi.mocked(isCanonicalManifestCurrent).mockImplementationOnce(
        actual.isCanonicalManifestCurrent,
      );
      await expect(
        workflow({ rebuildScheduledTimetableProjection: true }).run(),
      ).rejects.toThrow('Failed query');
    } finally {
      await pool.query(`ALTER TABLE scheduled_departure_days
        DROP CONSTRAINT synthetic_projection_failure`);
    }
    expect(await projections()).toEqual([
      { ...projection, completed_at: null },
    ]);
    expect(await actual.isCanonicalManifestCurrent(getDb(), fingerprint)).toBe(
      false,
    );
    expect(recordCanonicalManifestFingerprint).toHaveBeenCalledOnce();
    expect(completedFingerprint).toBeUndefined();

    vi.mocked(isCanonicalManifestCurrent).mockImplementationOnce(
      actual.isCanonicalManifestCurrent,
    );
    vi.mocked(recordCanonicalManifestFingerprint).mockImplementationOnce(
      actual.recordCanonicalManifestFingerprint,
    );
    await workflow().run();
    const [repaired] = await projections();
    expect(repaired.id).toBe(projection.id);
    expect(repaired.completed_at).not.toBeNull();
    expect(await actual.isCanonicalManifestCurrent(getDb(), fingerprint)).toBe(
      true,
    );
    expect(fetchArchive).toHaveBeenCalledTimes(3);
    await pool.query('DELETE FROM metadata WHERE key = $1', [
      MANIFEST_FINGERPRINT_METADATA_KEY,
    ]);
  });

  it('leaves admission replayable after projection failure without staging or recording success', async () => {
    await workflow({ sourceReview: retentionReview(baseline) }).run();
    const previousProjections = await projections();
    const fingerprint = state.fingerprint;
    vi.clearAllMocks();
    advertise(successor);
    await pool.query(`ALTER TABLE scheduled_departure_days
      ADD CONSTRAINT synthetic_projection_failure CHECK (active_trip_count = 0) NOT VALID`);
    const pull = workflow({
      sourceReview: retentionReview(successor, baseline),
    });
    try {
      await expect(pull.run()).rejects.toThrow('Failed query');
    } finally {
      await pool.query(`ALTER TABLE scheduled_departure_days
        DROP CONSTRAINT synthetic_projection_failure`);
    }
    const first = await rows();
    expect(first).toHaveLength(2);
    expect(await projections()).toEqual(previousProjections);
    expect(state.fingerprint).toBe(fingerprint);
    expect(truncateStagingTables).not.toHaveBeenCalled();
    expect(recordCanonicalManifestFingerprint).not.toHaveBeenCalled();
    await state.failure?.({ context: pull.context });
    expect(releasePullWorkflowLease).toHaveBeenCalledWith(
      expect.anything(),
      pull.context.workflowRunId,
    );
    // A fresh invocation has no review, but reuses the committed admission.
    await workflow().run();
    expect(await rows()).toEqual(first);
    const completed = await projections();
    expect(completed).toHaveLength(2);
    expect(completed.every((row) => row.completed_at !== null)).toBe(true);
    expect(truncateStagingTables).toHaveBeenCalledOnce();
    expect(recordCanonicalManifestFingerprint).toHaveBeenCalledOnce();
    expect(fetchArchive).toHaveBeenCalledTimes(2);
  });

  it('retries with the original root and clock, rejects a swapped bundle and keeps the first receipt after a staging failure', async () => {
    const pull = workflow({ sourceReview: retentionReview(baseline) });
    vi.mocked(fetchArchive).mockRejectedValueOnce(
      new Error('temporary download failure'),
    );
    await expect(pull.run()).rejects.toThrow('temporary download failure');
    const pinned = pull.outputs.get('manifest');
    advertise(successor);
    vi.stubEnv('MRTDOWN_DATA_URL', 'https://other.example.com');
    await expect(pull.run()).rejects.toThrow();
    expect(await rows()).toEqual([]);
    expect(truncateStagingTables).not.toHaveBeenCalled();
    advertise(baseline);
    vi.mocked(truncateStagingTables).mockRejectedValueOnce(
      new Error('temporary staging failure'),
    );
    await expect(pull.run()).rejects.toThrow('temporary staging failure');
    const first = await rows();
    expect(first).toHaveLength(1);
    expect(state.fingerprint).toBeUndefined();
    await pull.run();
    expect(await rows()).toEqual(first);
    expect(pull.outputs.get('manifest')).toEqual(pinned);
    expect(fetchManifest).toHaveBeenCalledOnce();
    expect(fetchArchive).toHaveBeenLastCalledWith('https://data.example.com');
    expect(recordCanonicalManifestFingerprint).toHaveBeenCalledOnce();
  });
});
