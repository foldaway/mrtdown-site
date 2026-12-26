/**
 * Promotes data from `*_next` staging tables (filled during the workflow `parse` step)
 * into live Drizzle tables. Each sync runs in its own transaction and uses
 * manifest hashes to skip unchanged rows; orphan deletes use `NOT EXISTS` anti-joins
 * against `*_next` so we avoid huge `IN (...)` parameter lists.
 */
import { randomUUID } from 'node:crypto';
import {
  type Evidence,
  type ImpactEvent,
  type Issue,
  type Landmark,
  type Line,
  type Operator,
  resolvePeriods,
  type Service,
  type Station,
  type Town,
} from '@mrtdown/core';
import { hashBytes } from '@mrtdown/fs';
import {
  asc,
  eq,
  type InferInsertModel,
  inArray,
  isNull,
  ne,
  notExists,
  or,
  sql,
} from 'drizzle-orm';
import {
  CANONICAL_TOPOLOGY_ATTESTATION_KEY,
  CANONICAL_TOPOLOGY_LAST_PULL_KEY,
  CANONICAL_TOPOLOGY_PROMOTION_KEY,
  CanonicalTopologyAttestationSchema,
} from '../../../db/canonicalTopologyPromotion.js';
import type { getDb } from '../../../db/index.js';
import { markPageProfilesUpdating } from '../../../db/pageProfileGeneration.js';
import {
  evidencesTable,
  impactEventBasisEvidencesTable,
  impactEventCausesTable,
  impactEventEntityFacilitiesTable,
  impactEventEntityServicesTable,
  impactEventFacilityEffectsTable,
  impactEventPeriodsTable,
  impactEventServiceEffectsTable,
  impactEventServiceScopesTable,
  impactEventsTable,
  issueDayFactsTable,
  issuesNextTable,
  issuesTable,
  landmarksNextTable,
  landmarksTable,
  lineDayFactsTable,
  lineOperatorsTable,
  lineServiceGroupsTable,
  lineServicesTable,
  linesNextTable,
  linesTable,
  metadataTable,
  operatorsNextTable,
  operatorsTable,
  serviceRevisionPathStationEntriesTable,
  serviceRevisionsTable,
  servicesNextTable,
  servicesTable,
  stationCodesTable,
  stationExitsTable,
  stationLandmarksTable,
  stationPlatformServicesTable,
  stationPlatformsTable,
  stationsNextTable,
  stationsTable,
  townsNextTable,
  townsTable,
} from '../../../db/schema.js';
import { invalidateCrowdReportSources } from '../../../util/crowdReportSourceCache.server';
import {
  type DbDiagnosticContext,
  withDbDiagnostics as withSharedDbDiagnostics,
} from '../../../util/dbDiagnostics.js';
import { readLiveScheduleTopology } from '../../../util/dbQueries/readLiveScheduleTopology.js';
import { MANIFEST_FINGERPRINT_METADATA_KEY } from './manifestFingerprint.js';

/** Max rows per `insert().values()` batch to stay within driver/param limits. */
const BATCH = 500;
/** Max ids per `IN (...)` cleanup query. Keep below proxy/driver bind limits. */
const DELETE_BATCH = 50;

type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
type ServiceRevision = Service['revisions'][number];

function serviceRevisionEndAt(revision: ServiceRevision): string | null {
  return revision.endAt;
}

function serviceRevisionStartAt(revision: ServiceRevision): string {
  return revision.startAt;
}

function assertUnreachable(value: never, message: string): never {
  throw new Error(`${message}: ${String(value)}`);
}

async function withDbDiagnostics<T>(
  context: Omit<DbDiagnosticContext, 'prefix'>,
  operation: () => Promise<T>,
): Promise<T> {
  return withSharedDbDiagnostics(
    { prefix: 'PULL_DB_ERROR', ...context },
    operation,
    { errorName: 'PullDbDiagnosticError' },
  );
}

function sampleRows<T>(
  rows: readonly T[],
  format: (row: T) => string,
): string[] {
  return rows.slice(0, 5).map(format);
}

/** Splits an array into fixed-size chunks for batched inserts. */
function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    out.push(arr.slice(i, i + size));
  }
  return out;
}

/** Clears all pull staging tables before a new parse run. */
export async function truncateStagingTables(db: Db): Promise<void> {
  // Multi-table TRUNCATE is DDL; Drizzle has no builder — use `sql` with table refs.
  await db.execute(
    sql`TRUNCATE ${operatorsNextTable}, ${townsNextTable}, ${landmarksNextTable}, ${linesNextTable}, ${stationsNextTable}, ${servicesNextTable}, ${issuesNextTable} RESTART IDENTITY`,
  );
}

export async function insertOperatorsStaging(
  db: Db,
  operators: readonly (Operator & { hash: string })[],
): Promise<void> {
  const opRows = operators.map((o) => ({
    id: o.id,
    hash: o.hash,
    name: o.name,
    founded_at: o.foundedAt,
    url: o.url,
  }));
  for (const c of chunk(opRows, BATCH)) {
    if (c.length === 0) continue;
    await db.insert(operatorsNextTable).values(c);
  }
}

export async function insertTownsStaging(
  db: Db,
  towns: readonly (Town & { hash: string })[],
): Promise<void> {
  const townRows = towns.map((t) => ({
    id: t.id,
    hash: t.hash,
    name: t.name,
  }));
  for (const c of chunk(townRows, BATCH)) {
    if (c.length === 0) continue;
    await db.insert(townsNextTable).values(c);
  }
}

export async function insertLandmarksStaging(
  db: Db,
  landmarks: readonly (Landmark & { hash: string })[],
): Promise<void> {
  const lmRows = landmarks.map((l) => ({
    id: l.id,
    hash: l.hash,
    name: l.name,
  }));
  for (const c of chunk(lmRows, BATCH)) {
    if (c.length === 0) continue;
    await db.insert(landmarksNextTable).values(c);
  }
}

/** Returns the staged count so finalization can reject incomplete canonical topology. */
export async function insertLinesStaging(
  db: Db,
  lines: readonly (Line & { hash: string; endedAt?: string | null })[],
): Promise<number> {
  const lineRows = lines.map((line) => ({
    id: line.id,
    hash: line.hash,
    name: line.name,
    service_groups: line.serviceGroups ?? [],
    type: line.type,
    color: line.color,
    started_at: line.startedAt,
    platform_door_count: line.platformDoorCount,
    train_car_counts: line.trainCarCounts,
    ended_at: line.endedAt ?? null,
    operating_hours: line.operatingHours ?? null,
    operators: line.operators,
  }));
  for (const c of chunk(lineRows, BATCH)) {
    if (c.length === 0) continue;
    await db.insert(linesNextTable).values(c);
  }
  return lineRows.length;
}

export async function insertStationsStaging(
  db: Db,
  stations: readonly (Station & { hash: string })[],
): Promise<void> {
  const stationRows = stations.map((s) => ({
    id: s.id,
    hash: s.hash,
    name: s.name,
    // Drizzle/PostGIS: [longitude, latitude] tuple for SRID 4326 point
    geo: [s.geo.longitude, s.geo.latitude] as [number, number],
    town_id: s.townId,
    station_codes: s.stationCodes,
    landmark_ids: s.landmarkIds,
    first_last_train: s.firstLastTrain ?? null,
    layout_exit_source_id: s.layout?.exitSourceId ?? null,
    layout_exits: s.layout?.exits ?? [],
    layout_platforms: s.layout?.platforms ?? [],
  }));
  for (const c of chunk(stationRows, BATCH)) {
    if (c.length === 0) continue;
    await db.insert(stationsNextTable).values(c);
  }
}

export async function insertServicesStaging(
  db: Db,
  services: readonly (Service & { hash: string })[],
): Promise<void> {
  const serviceRows = services.map((s) => ({
    id: s.id,
    hash: s.hash,
    name: s.name,
    group_id: s.groupId ?? null,
    line_id: s.lineId,
    revisions: s.revisions,
  }));
  for (const c of chunk(serviceRows, BATCH)) {
    if (c.length === 0) continue;
    await db.insert(servicesNextTable).values(c);
  }
}

type IssueBundle = {
  issue: Issue & { hash: string };
  evidence: Evidence[];
  impactEvents: ImpactEvent[];
};

export async function insertIssuesStaging(
  db: Db,
  issues: readonly IssueBundle[],
): Promise<void> {
  const issueRows = issues.map(({ issue, evidence, impactEvents }) => ({
    id: issue.id,
    hash: issue.hash,
    type: issue.type,
    title: issue.title,
    title_meta: issue.titleMeta,
    evidences: evidence,
    impact_events: impactEvents,
  }));
  for (const c of chunk(issueRows, BATCH)) {
    if (c.length === 0) continue;
    await db.insert(issuesNextTable).values(c);
  }
}

/**
 * Deletes all rows in impact-event child tables for the given impact event ids.
 * Order matches FK dependencies (children before `impact_events` is deleted elsewhere).
 */
async function deleteImpactEventChildren(
  tx: Tx,
  impactEventIds: string[],
): Promise<void> {
  if (impactEventIds.length === 0) return;
  for (const ids of chunk(impactEventIds, DELETE_BATCH)) {
    const context = {
      operation: 'delete impact-event children',
      rowCount: ids.length,
      sample: ids.slice(0, 5),
    };
    await withDbDiagnostics({ ...context, table: 'impact_event_periods' }, () =>
      tx
        .delete(impactEventPeriodsTable)
        .where(inArray(impactEventPeriodsTable.impact_event_id, ids)),
    );
    await withDbDiagnostics(
      { ...context, table: 'impact_event_basis_evidences' },
      () =>
        tx
          .delete(impactEventBasisEvidencesTable)
          .where(inArray(impactEventBasisEvidencesTable.impact_event_id, ids)),
    );
    await withDbDiagnostics(
      { ...context, table: 'impact_event_service_scopes' },
      () =>
        tx
          .delete(impactEventServiceScopesTable)
          .where(inArray(impactEventServiceScopesTable.impact_event_id, ids)),
    );
    await withDbDiagnostics(
      { ...context, table: 'impact_event_service_effects' },
      () =>
        tx
          .delete(impactEventServiceEffectsTable)
          .where(inArray(impactEventServiceEffectsTable.impact_event_id, ids)),
    );
    await withDbDiagnostics(
      { ...context, table: 'impact_event_facility_effects' },
      () =>
        tx
          .delete(impactEventFacilityEffectsTable)
          .where(inArray(impactEventFacilityEffectsTable.impact_event_id, ids)),
    );
    await withDbDiagnostics({ ...context, table: 'impact_event_causes' }, () =>
      tx
        .delete(impactEventCausesTable)
        .where(inArray(impactEventCausesTable.impact_event_id, ids)),
    );
    await withDbDiagnostics(
      { ...context, table: 'impact_event_entity_services' },
      () =>
        tx
          .delete(impactEventEntityServicesTable)
          .where(inArray(impactEventEntityServicesTable.impact_event_id, ids)),
    );
    await withDbDiagnostics(
      { ...context, table: 'impact_event_entity_facilities' },
      () =>
        tx
          .delete(impactEventEntityFacilitiesTable)
          .where(
            inArray(impactEventEntityFacilitiesTable.impact_event_id, ids),
          ),
    );
  }
}

function uniqueBy<T>(rows: T[], keyForRow: (row: T) => string): T[] {
  return Array.from(new Map(rows.map((row) => [keyForRow(row), row])).values());
}

/** Hash diff staging vs live; upsert changed rows. */
async function upsertChangedOperators(
  tx: Parameters<Parameters<Db['transaction']>[0]>[0],
): Promise<void> {
  const rows = await tx
    .select({
      id: operatorsNextTable.id,
      nextHash: operatorsNextTable.hash,
      liveHash: operatorsTable.hash,
    })
    .from(operatorsNextTable)
    .leftJoin(operatorsTable, eq(operatorsNextTable.id, operatorsTable.id));

  const toUpsert = rows.filter(
    (r) => r.liveHash == null || r.liveHash !== r.nextHash,
  );

  for (const ch of chunk(toUpsert, BATCH)) {
    const ids = ch.map((r) => r.id);
    if (ids.length === 0) continue;
    const full = await tx
      .select()
      .from(operatorsNextTable)
      .where(inArray(operatorsNextTable.id, ids));
    if (full.length === 0) continue;
    await tx
      .insert(operatorsTable)
      .values(
        full.map((row) => ({
          id: row.id,
          hash: row.hash,
          name: row.name,
          founded_at: row.founded_at,
          url: row.url,
        })),
      )
      .onConflictDoUpdate({
        target: [operatorsTable.id],
        set: {
          hash: sql.raw(`excluded.${operatorsTable.hash.name}`),
          name: sql.raw(`excluded.${operatorsTable.name.name}`),
          founded_at: sql.raw(`excluded.${operatorsTable.founded_at.name}`),
          url: sql.raw(`excluded.${operatorsTable.url.name}`),
          updated_at: new Date(),
        },
      });
  }
}

async function deleteOrphanOperators(
  tx: Parameters<Parameters<Db['transaction']>[0]>[0],
): Promise<void> {
  await tx
    .delete(lineOperatorsTable)
    .where(
      notExists(
        tx
          .select()
          .from(operatorsNextTable)
          .where(eq(operatorsNextTable.id, lineOperatorsTable.operator_id)),
      ),
    );
  await tx
    .delete(operatorsTable)
    .where(
      notExists(
        tx
          .select()
          .from(operatorsNextTable)
          .where(eq(operatorsNextTable.id, operatorsTable.id)),
      ),
    );
}

/** @see upsertChangedOperators */
async function upsertChangedTowns(
  tx: Parameters<Parameters<Db['transaction']>[0]>[0],
): Promise<void> {
  const rows = await tx
    .select({
      id: townsNextTable.id,
      nextHash: townsNextTable.hash,
      liveHash: townsTable.hash,
    })
    .from(townsNextTable)
    .leftJoin(townsTable, eq(townsNextTable.id, townsTable.id));

  const toUpsert = rows.filter(
    (r) => r.liveHash == null || r.liveHash !== r.nextHash,
  );

  for (const ch of chunk(toUpsert, BATCH)) {
    const ids = ch.map((r) => r.id);
    if (ids.length === 0) continue;
    const full = await tx
      .select()
      .from(townsNextTable)
      .where(inArray(townsNextTable.id, ids));
    for (const row of full) {
      await tx
        .insert(townsTable)
        .values({ id: row.id, hash: row.hash, name: row.name })
        .onConflictDoUpdate({
          target: [townsTable.id],
          set: {
            hash: row.hash,
            name: row.name,
            updated_at: new Date(),
          },
        });
    }
  }
}

async function deleteOrphanTowns(
  tx: Parameters<Parameters<Db['transaction']>[0]>[0],
): Promise<void> {
  await tx
    .delete(townsTable)
    .where(
      notExists(
        tx
          .select()
          .from(townsNextTable)
          .where(eq(townsNextTable.id, townsTable.id)),
      ),
    );
}

/** @see upsertChangedOperators */
async function upsertChangedLandmarks(
  tx: Parameters<Parameters<Db['transaction']>[0]>[0],
): Promise<void> {
  const rows = await tx
    .select({
      id: landmarksNextTable.id,
      nextHash: landmarksNextTable.hash,
      liveHash: landmarksTable.hash,
    })
    .from(landmarksNextTable)
    .leftJoin(landmarksTable, eq(landmarksNextTable.id, landmarksTable.id));

  const toUpsert = rows.filter(
    (r) => r.liveHash == null || r.liveHash !== r.nextHash,
  );

  for (const ch of chunk(toUpsert, BATCH)) {
    const ids = ch.map((r) => r.id);
    if (ids.length === 0) continue;
    const full = await tx
      .select()
      .from(landmarksNextTable)
      .where(inArray(landmarksNextTable.id, ids));
    for (const row of full) {
      await tx
        .insert(landmarksTable)
        .values({ id: row.id, hash: row.hash, name: row.name })
        .onConflictDoUpdate({
          target: [landmarksTable.id],
          set: {
            hash: row.hash,
            name: row.name,
            updated_at: new Date(),
          },
        });
    }
  }
}

async function deleteOrphanLandmarks(
  tx: Parameters<Parameters<Db['transaction']>[0]>[0],
): Promise<void> {
  await tx
    .delete(stationLandmarksTable)
    .where(
      notExists(
        tx
          .select()
          .from(landmarksNextTable)
          .where(eq(landmarksNextTable.id, stationLandmarksTable.landmark_id)),
      ),
    );
  await tx
    .delete(landmarksTable)
    .where(
      notExists(
        tx
          .select()
          .from(landmarksNextTable)
          .where(eq(landmarksNextTable.id, landmarksTable.id)),
      ),
    );
}

/** Upsert parent tables before child syncs so new FK targets are available. */
export async function syncOperatorsTownsLandmarksUpserts(
  db: Db,
): Promise<void> {
  await db.transaction(async (tx) => {
    await markPageProfilesUpdating(tx);
    // A partial promotion must not serve topology or skip recovery to the previous manifest.
    await tx
      .delete(metadataTable)
      .where(
        inArray(metadataTable.key, [
          CANONICAL_TOPOLOGY_PROMOTION_KEY,
          CANONICAL_TOPOLOGY_ATTESTATION_KEY,
          MANIFEST_FINGERPRINT_METADATA_KEY,
        ]),
      );
    await upsertChangedOperators(tx);
    await upsertChangedTowns(tx);
    await upsertChangedLandmarks(tx);
  });
}

/** Delete parent-table orphans after dependent tables have been reconciled. */
export async function deleteOperatorsTownsLandmarksOrphans(
  db: Db,
): Promise<void> {
  await db.transaction(async (tx) => {
    await deleteOrphanOperators(tx);
    await deleteOrphanTowns(tx);
    await deleteOrphanLandmarks(tx);
  });
}

/** Convenience full sync for callers that are not orchestrating FK-safe phases. */
export async function syncOperatorsTownsLandmarks(db: Db): Promise<void> {
  await syncOperatorsTownsLandmarksUpserts(db);
  await deleteOperatorsTownsLandmarksOrphans(db);
}

/**
 * Lines plus `line_operators`. For changed lines: replace operator rows for those
 * line ids. Orphan deletes run later after services/stations/issues are reconciled.
 */
export async function syncLines(db: Db): Promise<void> {
  await db.transaction(async (tx) => {
    const rows = await tx
      .select({
        id: linesNextTable.id,
        nextHash: linesNextTable.hash,
        liveHash: linesTable.hash,
      })
      .from(linesNextTable)
      .leftJoin(linesTable, eq(linesNextTable.id, linesTable.id));

    const changedIds = rows
      .filter((r) => r.liveHash == null || r.liveHash !== r.nextHash)
      .map((r) => r.id);

    for (const ch of chunk(changedIds, BATCH)) {
      if (ch.length === 0) continue;
      const full = await tx
        .select()
        .from(linesNextTable)
        .where(inArray(linesNextTable.id, ch));
      for (const row of full) {
        await tx
          .insert(linesTable)
          .values({
            id: row.id,
            hash: row.hash,
            name: row.name,
            type: row.type,
            color: row.color,
            started_at: row.started_at,
            platform_door_count: row.platform_door_count,
            train_car_counts: row.train_car_counts,
            ended_at: row.ended_at,
            operating_hours: row.operating_hours,
          })
          .onConflictDoUpdate({
            target: [linesTable.id],
            set: {
              hash: row.hash,
              name: row.name,
              type: row.type,
              color: row.color,
              started_at: row.started_at,
              platform_door_count: row.platform_door_count,
              train_car_counts: row.train_car_counts,
              ended_at: row.ended_at,
              operating_hours: row.operating_hours,
              updated_at: new Date(),
            },
          });
      }
      await tx
        .delete(lineOperatorsTable)
        .where(inArray(lineOperatorsTable.line_id, ch));
      for (const row of full) {
        if (row.operators.length > 0) {
          await tx.insert(lineOperatorsTable).values(
            row.operators.map((operator) => {
              return {
                line_id: row.id,
                operator_id: operator.operatorId,
                started_at: operator.startedAt,
                ended_at: operator.endedAt,
                hash: row.hash,
              } satisfies InferInsertModel<typeof lineOperatorsTable>;
            }),
          );
        }
      }
    }
    const stagedLines = await tx.select().from(linesNextTable);
    const stagedGroups = stagedLines.flatMap((row) =>
      row.service_groups.map((group, sort_order) => ({
        line_id: row.id,
        id: group.id,
        name: group.name,
        sort_order,
        hash: row.hash,
      })),
    );
    for (const batch of chunk(stagedGroups, BATCH)) {
      await tx
        .insert(lineServiceGroupsTable)
        .values(batch)
        .onConflictDoUpdate({
          target: [lineServiceGroupsTable.line_id, lineServiceGroupsTable.id],
          set: {
            name: sql`excluded.name`,
            sort_order: sql`excluded.sort_order`,
            hash: sql`excluded.hash`,
            updated_at: new Date(),
          },
        });
    }
    await invalidateCrowdReportSources(tx);
  });
}

/** Remove groups absent from canonical staging after services have been reconciled. */
export async function deleteLineServiceGroupOrphans(db: Db): Promise<void> {
  await db.transaction(async (tx) => {
    const stagedLines = await tx
      .select({ id: linesNextTable.id, groups: linesNextTable.service_groups })
      .from(linesNextTable);
    const stagedGroupKeys = new Set(
      stagedLines.flatMap(({ id, groups }) =>
        groups.map((group) => `${id}\u0000${group.id}`),
      ),
    );
    const liveGroups = await tx
      .select({
        line_id: lineServiceGroupsTable.line_id,
        id: lineServiceGroupsTable.id,
      })
      .from(lineServiceGroupsTable);
    const orphanKeys = liveGroups
      .filter(
        ({ line_id, id }) => !stagedGroupKeys.has(`${line_id}\u0000${id}`),
      )
      .map(({ line_id, id }) => [line_id, id] as const);
    for (const batch of chunk(orphanKeys, DELETE_BATCH)) {
      for (const [lineId, groupId] of batch) {
        await tx
          .delete(lineServiceGroupsTable)
          .where(
            sql`${lineServiceGroupsTable.line_id} = ${lineId} AND ${lineServiceGroupsTable.id} = ${groupId}`,
          );
      }
    }
  });
}

export async function deleteLineOrphans(db: Db): Promise<void> {
  await db.transaction(async (tx) => {
    await tx
      .delete(lineOperatorsTable)
      .where(
        notExists(
          tx
            .select()
            .from(linesNextTable)
            .where(eq(linesNextTable.id, lineOperatorsTable.line_id)),
        ),
      );
    await tx
      .delete(stationCodesTable)
      .where(
        notExists(
          tx
            .select()
            .from(linesNextTable)
            .where(eq(linesNextTable.id, stationCodesTable.line_id)),
        ),
      );
    await tx
      .delete(lineServicesTable)
      .where(
        notExists(
          tx
            .select()
            .from(linesNextTable)
            .where(eq(linesNextTable.id, lineServicesTable.line_id)),
        ),
      );
    await tx
      .delete(lineDayFactsTable)
      .where(
        notExists(
          tx
            .select()
            .from(linesNextTable)
            .where(eq(linesNextTable.id, lineDayFactsTable.line_id)),
        ),
      );
    await tx
      .update(impactEventEntityFacilitiesTable)
      .set({ line_id: null })
      .where(sql`
        ${impactEventEntityFacilitiesTable.line_id} IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM ${linesNextTable}
          WHERE ${linesNextTable.id} = ${impactEventEntityFacilitiesTable.line_id}
        )
      `);
    await tx
      .delete(linesTable)
      .where(
        notExists(
          tx
            .select()
            .from(linesNextTable)
            .where(eq(linesNextTable.id, linesTable.id)),
        ),
      );
    await invalidateCrowdReportSources(tx);
  });
}

/**
 * Stations plus `station_codes` / `station_landmarks`. For changed stations:
 * child rows are removed and reinserted from staging JSON.
 */
export async function syncStations(db: Db): Promise<void> {
  await db.transaction(async (tx) => {
    const rows = await tx
      .select({
        id: stationsNextTable.id,
        nextHash: stationsNextTable.hash,
        liveHash: stationsTable.hash,
        nextFirstLastTrain: stationsNextTable.first_last_train,
        liveFirstLastTrain: stationsTable.first_last_train,
      })
      .from(stationsNextTable)
      .leftJoin(stationsTable, eq(stationsNextTable.id, stationsTable.id));

    const changedIds = rows
      .filter(
        (row) =>
          row.liveHash == null ||
          row.liveHash !== row.nextHash ||
          JSON.stringify(row.liveFirstLastTrain) !==
            JSON.stringify(row.nextFirstLastTrain),
      )
      .map((r) => r.id);
    // A newly added normalized child table starts empty even when a station's
    // manifest hash has not changed since the last pull. Promote those rows
    // once so migrations can be deployed without requiring archive churn.
    const stationIdsWithMissingExits = await tx
      .select({ id: stationsNextTable.id })
      .from(stationsNextTable)
      .where(sql`
        ${stationsNextTable.layout_exits} != '[]'::jsonb
        AND NOT EXISTS (
          SELECT 1 FROM ${stationExitsTable}
          WHERE ${stationExitsTable.station_id} = ${stationsNextTable.id}
        )
      `);
    changedIds.push(...stationIdsWithMissingExits.map((row) => row.id));

    for (const ch of chunk([...new Set(changedIds)], BATCH)) {
      if (ch.length === 0) continue;
      const full = await tx
        .select()
        .from(stationsNextTable)
        .where(inArray(stationsNextTable.id, ch));
      for (const row of full) {
        await tx
          .insert(stationsTable)
          .values({
            id: row.id,
            hash: row.hash,
            name: row.name,
            geo: row.geo,
            townId: row.town_id,
            first_last_train: row.first_last_train,
          })
          .onConflictDoUpdate({
            target: [stationsTable.id],
            set: {
              hash: row.hash,
              name: row.name,
              geo: row.geo,
              townId: row.town_id,
              first_last_train: row.first_last_train,
            },
          });
      }
      await tx
        .delete(stationCodesTable)
        .where(inArray(stationCodesTable.station_id, ch));
      await tx
        .delete(stationLandmarksTable)
        .where(inArray(stationLandmarksTable.station_id, ch));
      await tx
        .delete(stationExitsTable)
        .where(inArray(stationExitsTable.station_id, ch));
      await tx
        .delete(stationPlatformsTable)
        .where(inArray(stationPlatformsTable.station_id, ch));
      for (const row of full) {
        if (row.station_codes.length > 0) {
          await tx.insert(stationCodesTable).values(
            row.station_codes.map((stationCode) => {
              return {
                station_id: row.id,
                line_id: stationCode.lineId,
                code: stationCode.code,
                structure_type: stationCode.structureType,
                started_at: stationCode.startedAt,
                ended_at: stationCode.endedAt,
              } satisfies InferInsertModel<typeof stationCodesTable>;
            }),
          );
        }
        if (row.landmark_ids.length > 0) {
          await tx.insert(stationLandmarksTable).values(
            row.landmark_ids.map((landmarkId) => {
              return {
                station_id: row.id,
                landmark_id: landmarkId,
              } satisfies InferInsertModel<typeof stationLandmarksTable>;
            }),
          );
        }
        if (row.layout_exits.length > 0) {
          const exitSourceId = row.layout_exit_source_id;
          if (exitSourceId == null) {
            throw new Error(
              `Station ${row.id} has layout exits without an exit source ID`,
            );
          }
          await tx.insert(stationExitsTable).values(
            row.layout_exits.map((exit) => {
              return {
                station_id: row.id,
                source_id: exitSourceId,
                source_object_id: exit.sourceObjectId,
                source_checksum: exit.sourceChecksum,
                label: exit.label,
                last_updated: exit.lastUpdated,
                geo: [exit.geo.longitude, exit.geo.latitude] as [
                  number,
                  number,
                ],
              } satisfies InferInsertModel<typeof stationExitsTable>;
            }),
          );
        }
        if (row.layout_platforms.length > 0) {
          await tx.insert(stationPlatformsTable).values(
            row.layout_platforms.map((platform) => {
              return {
                station_id: row.id,
                platform_id: platform.id,
                label: platform.label,
                last_updated: platform.lastUpdated,
                line_id: platform.lineId,
                boarding_status: platform.boardingStatus ?? null,
                inference: platform.inference ?? null,
              } satisfies InferInsertModel<typeof stationPlatformsTable>;
            }),
          );
        }
      }
    }
    await invalidateCrowdReportSources(tx);
  });
}

export async function deleteStationOrphans(db: Db): Promise<void> {
  await db.transaction(async (tx) => {
    await tx
      .delete(stationCodesTable)
      .where(
        notExists(
          tx
            .select()
            .from(stationsNextTable)
            .where(eq(stationsNextTable.id, stationCodesTable.station_id)),
        ),
      );
    await tx
      .delete(stationLandmarksTable)
      .where(
        notExists(
          tx
            .select()
            .from(stationsNextTable)
            .where(eq(stationsNextTable.id, stationLandmarksTable.station_id)),
        ),
      );
    await tx
      .delete(stationExitsTable)
      .where(
        notExists(
          tx
            .select()
            .from(stationsNextTable)
            .where(eq(stationsNextTable.id, stationExitsTable.station_id)),
        ),
      );
    await tx
      .delete(stationPlatformsTable)
      .where(
        notExists(
          tx
            .select()
            .from(stationsNextTable)
            .where(eq(stationsNextTable.id, stationPlatformsTable.station_id)),
        ),
      );
    await tx
      .delete(serviceRevisionPathStationEntriesTable)
      .where(
        notExists(
          tx
            .select()
            .from(stationsNextTable)
            .where(
              eq(
                stationsNextTable.id,
                serviceRevisionPathStationEntriesTable.station_id,
              ),
            ),
        ),
      );
    await tx.delete(impactEventServiceScopesTable).where(sql`
        (${impactEventServiceScopesTable.station_id} IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM ${stationsNextTable}
          WHERE ${stationsNextTable.id} = ${impactEventServiceScopesTable.station_id}
        ))
        OR (${impactEventServiceScopesTable.from_station_id} IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM ${stationsNextTable}
          WHERE ${stationsNextTable.id} = ${impactEventServiceScopesTable.from_station_id}
        ))
        OR (${impactEventServiceScopesTable.to_station_id} IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM ${stationsNextTable}
          WHERE ${stationsNextTable.id} = ${impactEventServiceScopesTable.to_station_id}
        ))
      `);
    await tx
      .delete(impactEventEntityFacilitiesTable)
      .where(
        notExists(
          tx
            .select()
            .from(stationsNextTable)
            .where(
              eq(
                stationsNextTable.id,
                impactEventEntityFacilitiesTable.station_id,
              ),
            ),
        ),
      );
    await tx
      .delete(stationsTable)
      .where(
        notExists(
          tx
            .select()
            .from(stationsNextTable)
            .where(eq(stationsNextTable.id, stationsTable.id)),
        ),
      );
    await invalidateCrowdReportSources(tx);
  });
}

/**
 * Platform service links depend on both station platforms and services, so they
 * are rebuilt after their respective promotion steps. The table is small and a
 * full rebuild keeps memberships exact when either parent domain changes.
 */
export async function syncStationPlatformServices(db: Db): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.delete(stationPlatformServicesTable);
    const rows = await tx
      .select({
        station_id: stationsNextTable.id,
        layout_platforms: stationsNextTable.layout_platforms,
      })
      .from(stationsNextTable);
    const platformServices = rows.flatMap((row) =>
      row.layout_platforms.flatMap((platform) =>
        (platform.serviceIds ?? []).map((serviceId) => ({
          station_id: row.station_id,
          platform_id: platform.id,
          service_id: serviceId,
        })),
      ),
    );
    for (const batch of chunk(platformServices, BATCH)) {
      if (batch.length === 0) continue;
      await tx.insert(stationPlatformServicesTable).values(batch);
    }
  });
}

/**
 * Services, `line_services`, revisions, and path station entries. Changed services
 * get revisions/path wiped before reinsert (FK order: path entries → revisions → line_services).
 */
export async function syncServices(db: Db): Promise<void> {
  await db.transaction(async (tx) => {
    const rows = await tx
      .select({
        id: servicesNextTable.id,
        nextHash: servicesNextTable.hash,
        liveHash: servicesTable.hash,
        nextGroupId: servicesNextTable.group_id,
        liveGroupId: servicesTable.group_id,
        revisions: servicesNextTable.revisions,
      })
      .from(servicesNextTable)
      .leftJoin(servicesTable, eq(servicesNextTable.id, servicesTable.id));

    const serviceIds = rows.map((row) => row.id);
    const liveRevisionDatesByKey = new Map<
      string,
      {
        startAt: string | null;
        endAt: string | null;
        estimatedFrequency: Service['revisions'][number]['estimatedFrequency'];
      }
    >();
    const liveRevisionIdsByServiceId = new Map<string, Set<string>>();
    for (const serviceIdChunk of chunk(serviceIds, BATCH)) {
      if (serviceIdChunk.length === 0) continue;
      const revisionRows = await tx
        .select({
          id: serviceRevisionsTable.id,
          service_id: serviceRevisionsTable.service_id,
          start_at: serviceRevisionsTable.start_at,
          end_at: serviceRevisionsTable.end_at,
          estimated_frequency: serviceRevisionsTable.estimated_frequency,
        })
        .from(serviceRevisionsTable)
        .where(inArray(serviceRevisionsTable.service_id, serviceIdChunk));
      for (const revisionRow of revisionRows) {
        liveRevisionDatesByKey.set(
          `${revisionRow.service_id}::${revisionRow.id}`,
          {
            startAt: revisionRow.start_at,
            endAt: revisionRow.end_at,
            estimatedFrequency: revisionRow.estimated_frequency ?? undefined,
          },
        );
        const liveRevisionIds =
          liveRevisionIdsByServiceId.get(revisionRow.service_id) ?? new Set();
        liveRevisionIds.add(revisionRow.id);
        liveRevisionIdsByServiceId.set(revisionRow.service_id, liveRevisionIds);
      }
    }

    const changedIds = rows
      .filter((row) => {
        if (
          row.liveHash == null ||
          row.liveHash !== row.nextHash ||
          row.liveGroupId !== row.nextGroupId
        ) {
          return true;
        }

        const stagedRevisionIds = new Set(
          row.revisions.map((revision) => revision.id),
        );
        const liveRevisionIds =
          liveRevisionIdsByServiceId.get(row.id) ?? new Set();
        if (stagedRevisionIds.size !== liveRevisionIds.size) {
          return true;
        }

        return row.revisions.some((revision) => {
          const key = `${row.id}::${revision.id}`;
          const liveDates = liveRevisionDatesByKey.get(key);
          return (
            !liveRevisionIds.has(revision.id) ||
            liveDates == null ||
            liveDates.startAt !== serviceRevisionStartAt(revision) ||
            liveDates.endAt !== serviceRevisionEndAt(revision) ||
            JSON.stringify(liveDates.estimatedFrequency) !==
              JSON.stringify(revision.estimatedFrequency ?? null)
          );
        });
      })
      .map((r) => r.id);

    for (const ch of chunk(changedIds, BATCH)) {
      if (ch.length === 0) continue;
      await tx
        .delete(serviceRevisionPathStationEntriesTable)
        .where(inArray(serviceRevisionPathStationEntriesTable.service_id, ch));
      await tx
        .delete(serviceRevisionsTable)
        .where(inArray(serviceRevisionsTable.service_id, ch));
      await tx
        .delete(lineServicesTable)
        .where(inArray(lineServicesTable.service_id, ch));

      const full = await tx
        .select()
        .from(servicesNextTable)
        .where(inArray(servicesNextTable.id, ch));
      for (const row of full) {
        await tx
          .insert(servicesTable)
          .values({
            id: row.id,
            hash: row.hash,
            name: row.name,
            group_id: row.group_id,
            line_id: row.line_id,
          })
          .onConflictDoUpdate({
            target: [servicesTable.id],
            set: {
              hash: row.hash,
              name: row.name,
              group_id: row.group_id,
              line_id: row.line_id,
            },
          });
        await tx
          .insert(lineServicesTable)
          .values({
            service_id: row.id,
            line_id: row.line_id,
          } satisfies InferInsertModel<typeof lineServicesTable>)
          .onConflictDoNothing();

        for (const revisionData of row.revisions) {
          await tx
            .insert(serviceRevisionsTable)
            .values({
              id: revisionData.id,
              service_id: row.id,
              start_at: serviceRevisionStartAt(revisionData),
              end_at: serviceRevisionEndAt(revisionData),
              operating_hours: revisionData.operatingHours,
              estimated_frequency: revisionData.estimatedFrequency ?? null,
            } satisfies InferInsertModel<typeof serviceRevisionsTable>)
            .onConflictDoUpdate({
              target: [
                serviceRevisionsTable.id,
                serviceRevisionsTable.service_id,
              ],
              set: {
                start_at: serviceRevisionStartAt(revisionData),
                end_at: serviceRevisionEndAt(revisionData),
                operating_hours: revisionData.operatingHours,
                estimated_frequency: revisionData.estimatedFrequency ?? null,
                updated_at: new Date(),
              },
            });

          await tx
            .insert(serviceRevisionPathStationEntriesTable)
            .values(
              revisionData.path.stations.map((station, index) => {
                return {
                  service_revision_id: revisionData.id,
                  service_id: row.id,
                  station_id: station.stationId,
                  display_code: station.displayCode,
                  path_index: index,
                } satisfies InferInsertModel<
                  typeof serviceRevisionPathStationEntriesTable
                >;
              }),
            )
            // Postgres `excluded.*` — update display_code/path_index on conflict
            .onConflictDoUpdate({
              target: [
                serviceRevisionPathStationEntriesTable.service_revision_id,
                serviceRevisionPathStationEntriesTable.service_id,
                serviceRevisionPathStationEntriesTable.station_id,
                serviceRevisionPathStationEntriesTable.path_index,
              ],
              set: {
                display_code: sql.raw(
                  `excluded.${serviceRevisionPathStationEntriesTable.display_code.name}`,
                ),
                path_index: sql.raw(
                  `excluded.${serviceRevisionPathStationEntriesTable.path_index.name}`,
                ),
              },
            });
        }
      }
    }
  });
}

export async function deleteServiceOrphans(db: Db): Promise<void> {
  await db.transaction(async (tx) => {
    await tx
      .delete(impactEventEntityServicesTable)
      .where(
        notExists(
          tx
            .select()
            .from(servicesNextTable)
            .where(
              eq(
                servicesNextTable.id,
                impactEventEntityServicesTable.service_id,
              ),
            ),
        ),
      );
    await tx
      .delete(serviceRevisionPathStationEntriesTable)
      .where(
        notExists(
          tx
            .select()
            .from(servicesNextTable)
            .where(
              eq(
                servicesNextTable.id,
                serviceRevisionPathStationEntriesTable.service_id,
              ),
            ),
        ),
      );
    await tx
      .delete(serviceRevisionsTable)
      .where(
        notExists(
          tx
            .select()
            .from(servicesNextTable)
            .where(eq(servicesNextTable.id, serviceRevisionsTable.service_id)),
        ),
      );
    await tx
      .delete(lineServicesTable)
      .where(
        notExists(
          tx
            .select()
            .from(servicesNextTable)
            .where(eq(servicesNextTable.id, lineServicesTable.service_id)),
        ),
      );
    await tx
      .delete(servicesTable)
      .where(
        notExists(
          tx
            .select()
            .from(servicesNextTable)
            .where(eq(servicesNextTable.id, servicesTable.id)),
        ),
      );
  });
}

async function syncIssueIds(tx: Tx, issueIds: string[]): Promise<void> {
  for (const ch of chunk(issueIds, DELETE_BATCH)) {
    if (ch.length === 0) continue;
    const impactRows = await tx
      .select({ id: impactEventsTable.id })
      .from(impactEventsTable)
      .where(inArray(impactEventsTable.issue_id, ch));
    const impactEventIds = impactRows.map((r) => r.id);
    await deleteImpactEventChildren(tx, impactEventIds);
    await withDbDiagnostics(
      {
        operation: 'delete changed issue impact events',
        table: 'impact_events',
        rowCount: ch.length,
        sample: ch,
      },
      () =>
        tx
          .delete(impactEventsTable)
          .where(inArray(impactEventsTable.issue_id, ch)),
    );
    await withDbDiagnostics(
      {
        operation: 'delete changed issue evidences',
        table: 'evidences',
        rowCount: ch.length,
        sample: ch,
      },
      () =>
        tx.delete(evidencesTable).where(inArray(evidencesTable.issue_id, ch)),
    );

    const full = await tx
      .select()
      .from(issuesNextTable)
      .where(inArray(issuesNextTable.id, ch));

    const issueRows: InferInsertModel<typeof issuesTable>[] = [];
    const evidenceRows: InferInsertModel<typeof evidencesTable>[] = [];
    const impactEventRows: InferInsertModel<typeof impactEventsTable>[] = [];
    const basisEvidenceRows: InferInsertModel<
      typeof impactEventBasisEvidencesTable
    >[] = [];
    const entityServiceRows: InferInsertModel<
      typeof impactEventEntityServicesTable
    >[] = [];
    const entityFacilityRows: InferInsertModel<
      typeof impactEventEntityFacilitiesTable
    >[] = [];
    const periodRows: InferInsertModel<typeof impactEventPeriodsTable>[] = [];
    const causeRows: InferInsertModel<typeof impactEventCausesTable>[] = [];
    const serviceScopeRows: InferInsertModel<
      typeof impactEventServiceScopesTable
    >[] = [];
    const serviceEffectRows: InferInsertModel<
      typeof impactEventServiceEffectsTable
    >[] = [];
    const facilityEffectRows: InferInsertModel<
      typeof impactEventFacilityEffectsTable
    >[] = [];

    for (const row of full) {
      issueRows.push({
        id: row.id,
        hash: row.hash,
        type: row.type,
        title: row.title,
        title_meta: row.title_meta,
      });

      for (const evidence of row.evidences) {
        evidenceRows.push({
          id: evidence.id,
          ts: evidence.ts,
          text: evidence.text,
          type: evidence.type,
          render: evidence.render,
          source_url: evidence.sourceUrl,
          issue_id: row.id,
        });
      }

      for (const impactEvent of row.impact_events) {
        impactEventRows.push({
          id: impactEvent.id,
          ts: impactEvent.ts,
          type: impactEvent.type,
          issue_id: row.id,
        });
        basisEvidenceRows.push({
          impact_event_id: impactEvent.id,
          evidence_id: impactEvent.basis.evidenceId,
        });

        switch (impactEvent.entity.type) {
          case 'service': {
            entityServiceRows.push({
              impact_event_id: impactEvent.id,
              service_id: impactEvent.entity.serviceId,
            });
            break;
          }
          case 'facility': {
            const entity = impactEvent.entity as ImpactEvent['entity'] & {
              lineId?: string | null;
            };

            entityFacilityRows.push({
              impact_event_id: impactEvent.id,
              station_id: impactEvent.entity.stationId,
              line_id: entity.lineId ?? null,
              kind: impactEvent.entity.kind,
            });
            break;
          }
          default: {
            assertUnreachable(
              impactEvent.entity,
              'Unexpected impact event entity',
            );
          }
        }

        switch (impactEvent.type) {
          case 'periods.set': {
            const resolvedPeriodsCanonical = resolvePeriods({
              mode: {
                kind: 'canonical',
              },
              periods: impactEvent.periods,
              asOf: impactEvent.ts,
            });
            for (const [index, period] of resolvedPeriodsCanonical.entries()) {
              periodRows.push({
                impact_event_id: impactEvent.id,
                index,
                start_at: period.startAt,
                end_at: period.endAt,
              });
            }
            break;
          }
          case 'causes.set': {
            for (const cause of impactEvent.causes) {
              causeRows.push({
                impact_event_id: impactEvent.id,
                type: cause,
              });
            }
            break;
          }
          case 'service_scopes.set': {
            for (const [
              index,
              serviceScope,
            ] of impactEvent.serviceScopes.entries()) {
              const scopeBase = {
                impact_event_id: impactEvent.id,
                type: serviceScope.type,
                index,
              } satisfies InferInsertModel<
                typeof impactEventServiceScopesTable
              >;

              switch (serviceScope.type) {
                case 'service.whole':
                  serviceScopeRows.push(scopeBase);
                  break;
                case 'service.point':
                  serviceScopeRows.push({
                    ...scopeBase,
                    station_id: serviceScope.stationId,
                  });
                  break;
                case 'service.segment':
                  serviceScopeRows.push({
                    ...scopeBase,
                    from_station_id: serviceScope.fromStationId,
                    to_station_id: serviceScope.toStationId,
                  });
                  break;
                default:
                  assertUnreachable(
                    serviceScope,
                    'Unhandled service scope type',
                  );
              }
            }
            break;
          }
          case 'service_effects.set': {
            serviceEffectRows.push({
              impact_event_id: impactEvent.id,
              kind: impactEvent.effect.kind,
              duration:
                impactEvent.effect.kind === 'delay'
                  ? impactEvent.effect.duration
                  : null,
            });
            break;
          }
          case 'facility_effects.set': {
            facilityEffectRows.push({
              impact_event_id: impactEvent.id,
              kind: impactEvent.effect.kind,
            });
            break;
          }
          default: {
            assertUnreachable(impactEvent, 'Unexpected impact event type');
          }
        }
      }
    }

    if (issueRows.length > 0) {
      await tx
        .insert(issuesTable)
        .values(issueRows)
        .onConflictDoUpdate({
          target: [issuesTable.id],
          set: {
            hash: sql.raw(`excluded.${issuesTable.hash.name}`),
            type: sql.raw(`excluded.${issuesTable.type.name}`),
            title: sql.raw(`excluded.${issuesTable.title.name}`),
            title_meta: sql.raw(`excluded.${issuesTable.title_meta.name}`),
            updated_at: new Date(),
          },
        });
    }
    if (evidenceRows.length > 0) {
      const dedupedEvidenceRows = uniqueBy(
        evidenceRows,
        (evidence) => evidence.id,
      );
      const evidenceIds = dedupedEvidenceRows.map((evidence) => evidence.id);
      for (const ids of chunk(evidenceIds, DELETE_BATCH)) {
        await withDbDiagnostics(
          {
            operation: 'delete replaced evidence basis links',
            table: 'impact_event_basis_evidences',
            rowCount: ids.length,
            sample: ids,
          },
          () =>
            tx
              .delete(impactEventBasisEvidencesTable)
              .where(inArray(impactEventBasisEvidencesTable.evidence_id, ids)),
        );
        await withDbDiagnostics(
          {
            operation: 'delete replaced evidences',
            table: 'evidences',
            rowCount: ids.length,
            sample: ids,
          },
          () =>
            tx.delete(evidencesTable).where(inArray(evidencesTable.id, ids)),
        );
      }
      for (const rows of chunk(dedupedEvidenceRows, BATCH)) {
        await withDbDiagnostics(
          {
            operation: 'insert changed issue evidences',
            table: 'evidences',
            rowCount: rows.length,
            sample: sampleRows(
              rows,
              (row) => `${row.id} issue=${row.issue_id}`,
            ),
          },
          () => tx.insert(evidencesTable).values(rows),
        );
      }
    }
    const dedupedImpactEventRows = uniqueBy(
      impactEventRows,
      (impactEvent) => impactEvent.id,
    );
    if (dedupedImpactEventRows.length > 0) {
      const impactEventIds = dedupedImpactEventRows.map(
        (impactEvent) => impactEvent.id,
      );
      for (const ids of chunk(impactEventIds, DELETE_BATCH)) {
        await withDbDiagnostics(
          {
            operation: 'delete replaced impact events',
            table: 'impact_events',
            rowCount: ids.length,
            sample: ids,
          },
          () =>
            tx
              .delete(impactEventsTable)
              .where(inArray(impactEventsTable.id, ids)),
        );
      }
      for (const rows of chunk(dedupedImpactEventRows, BATCH)) {
        await withDbDiagnostics(
          {
            operation: 'insert changed issue impact events',
            table: 'impact_events',
            rowCount: rows.length,
            sample: sampleRows(
              rows,
              (row) => `${row.id} issue=${row.issue_id}`,
            ),
          },
          () => tx.insert(impactEventsTable).values(rows),
        );
      }
    }
    if (basisEvidenceRows.length > 0) {
      const dedupedRows = uniqueBy(
        basisEvidenceRows,
        (row) => `${row.impact_event_id}\0${row.evidence_id}`,
      );
      for (const rows of chunk(dedupedRows, BATCH)) {
        await withDbDiagnostics(
          {
            operation: 'insert impact-event basis evidences',
            table: 'impact_event_basis_evidences',
            rowCount: rows.length,
            sample: sampleRows(
              rows,
              (row) => `${row.impact_event_id} evidence=${row.evidence_id}`,
            ),
          },
          () => tx.insert(impactEventBasisEvidencesTable).values(rows),
        );
      }
    }
    if (entityServiceRows.length > 0) {
      const dedupedRows = uniqueBy(
        entityServiceRows,
        (row) => `${row.impact_event_id}\0${row.service_id}`,
      );
      for (const rows of chunk(dedupedRows, BATCH)) {
        await withDbDiagnostics(
          {
            operation: 'insert impact-event entity services',
            table: 'impact_event_entity_services',
            rowCount: rows.length,
            sample: sampleRows(
              rows,
              (row) => `${row.impact_event_id} service=${row.service_id}`,
            ),
          },
          () => tx.insert(impactEventEntityServicesTable).values(rows),
        );
      }
    }
    if (entityFacilityRows.length > 0) {
      const dedupedRows = uniqueBy(
        entityFacilityRows,
        (row) => `${row.impact_event_id}\0${row.station_id}\0${row.kind}`,
      );
      for (const rows of chunk(dedupedRows, BATCH)) {
        await withDbDiagnostics(
          {
            operation: 'insert impact-event entity facilities',
            table: 'impact_event_entity_facilities',
            rowCount: rows.length,
            sample: sampleRows(
              rows,
              (row) =>
                `${row.impact_event_id} station=${row.station_id} kind=${row.kind}`,
            ),
          },
          () => tx.insert(impactEventEntityFacilitiesTable).values(rows),
        );
      }
    }
    if (periodRows.length > 0) {
      const dedupedRows = uniqueBy(
        periodRows,
        (row) => `${row.impact_event_id}\0${row.index}`,
      );
      for (const rows of chunk(dedupedRows, BATCH)) {
        await withDbDiagnostics(
          {
            operation: 'insert impact-event periods',
            table: 'impact_event_periods',
            rowCount: rows.length,
            sample: sampleRows(
              rows,
              (row) =>
                `${row.impact_event_id} index=${row.index} start=${row.start_at} end=${row.end_at}`,
            ),
          },
          () => tx.insert(impactEventPeriodsTable).values(rows),
        );
      }
    }
    if (causeRows.length > 0) {
      const dedupedRows = uniqueBy(
        causeRows,
        (row) => `${row.impact_event_id}\0${row.type}`,
      );
      for (const rows of chunk(dedupedRows, BATCH)) {
        await withDbDiagnostics(
          {
            operation: 'insert impact-event causes',
            table: 'impact_event_causes',
            rowCount: rows.length,
            sample: sampleRows(
              rows,
              (row) => `${row.impact_event_id} type=${row.type}`,
            ),
          },
          () => tx.insert(impactEventCausesTable).values(rows),
        );
      }
    }
    if (serviceScopeRows.length > 0) {
      const dedupedRows = uniqueBy(
        serviceScopeRows,
        (row) => `${row.impact_event_id}\0${row.index}`,
      );
      for (const rows of chunk(dedupedRows, BATCH)) {
        await withDbDiagnostics(
          {
            operation: 'insert impact-event service scopes',
            table: 'impact_event_service_scopes',
            rowCount: rows.length,
            sample: sampleRows(
              rows,
              (row) =>
                `${row.impact_event_id} index=${row.index} type=${row.type}`,
            ),
          },
          () => tx.insert(impactEventServiceScopesTable).values(rows),
        );
      }
    }
    if (serviceEffectRows.length > 0) {
      const dedupedRows = uniqueBy(
        serviceEffectRows,
        (row) => `${row.impact_event_id}\0${row.kind}`,
      );
      for (const rows of chunk(dedupedRows, BATCH)) {
        await withDbDiagnostics(
          {
            operation: 'insert impact-event service effects',
            table: 'impact_event_service_effects',
            rowCount: rows.length,
            sample: sampleRows(
              rows,
              (row) => `${row.impact_event_id} kind=${row.kind}`,
            ),
          },
          () => tx.insert(impactEventServiceEffectsTable).values(rows),
        );
      }
    }
    if (facilityEffectRows.length > 0) {
      const dedupedRows = uniqueBy(
        facilityEffectRows,
        (row) => `${row.impact_event_id}\0${row.kind}`,
      );
      for (const rows of chunk(dedupedRows, BATCH)) {
        await withDbDiagnostics(
          {
            operation: 'insert impact-event facility effects',
            table: 'impact_event_facility_effects',
            rowCount: rows.length,
            sample: sampleRows(
              rows,
              (row) => `${row.impact_event_id} kind=${row.kind}`,
            ),
          },
          () => tx.insert(impactEventFacilityEffectsTable).values(rows),
        );
      }
    }
  }
}

async function deleteIssueIds(tx: Tx, issueIds: string[]): Promise<void> {
  for (const ch of chunk(issueIds, DELETE_BATCH)) {
    if (ch.length === 0) continue;
    const impRows = await tx
      .select({ id: impactEventsTable.id })
      .from(impactEventsTable)
      .where(inArray(impactEventsTable.issue_id, ch));
    const orphanImpactIds = impRows.map((r) => r.id);
    await deleteImpactEventChildren(tx, orphanImpactIds);
    await tx
      .delete(issueDayFactsTable)
      .where(inArray(issueDayFactsTable.issue_id, ch));
    await tx
      .delete(impactEventsTable)
      .where(inArray(impactEventsTable.issue_id, ch));
    await tx.delete(evidencesTable).where(inArray(evidencesTable.issue_id, ch));
    await tx.delete(issuesTable).where(inArray(issuesTable.id, ch));
  }
}

/**
 * Promotes up to `limit` changed issues from staging to live.
 * Returns the number of issues processed so the workflow can schedule another
 * bounded step without keeping the full changed-id set in workflow state.
 */
export async function syncChangedIssuesBatch(
  db: Db,
  limit = BATCH,
): Promise<number> {
  return db.transaction((tx) => syncChangedIssuesBatchTx(tx, limit));
}

async function syncChangedIssuesBatchTx(
  tx: Tx,
  limit = BATCH,
): Promise<number> {
  const rows = await tx
    .select({ id: issuesNextTable.id })
    .from(issuesNextTable)
    .leftJoin(issuesTable, eq(issuesNextTable.id, issuesTable.id))
    .where(
      or(isNull(issuesTable.hash), ne(issuesNextTable.hash, issuesTable.hash)),
    )
    .orderBy(asc(issuesNextTable.id))
    .limit(limit);
  const issueIds = rows.map((r) => r.id);
  await syncIssueIds(tx, issueIds);
  return issueIds.length;
}

/**
 * Deletes up to `limit` live issues missing from staging.
 * Split from changed issue promotion so large orphan cleanup cannot make the
 * final issue step hit the workflow timeout.
 */
export async function deleteOrphanIssuesBatch(
  db: Db,
  limit = BATCH,
): Promise<number> {
  return db.transaction((tx) => deleteOrphanIssuesBatchTx(tx, limit));
}

async function deleteOrphanIssuesBatchTx(
  tx: Tx,
  limit = BATCH,
): Promise<number> {
  const orphanIssueRows = await tx
    .select({ id: issuesTable.id })
    .from(issuesTable)
    .where(
      notExists(
        tx
          .select()
          .from(issuesNextTable)
          .where(eq(issuesNextTable.id, issuesTable.id)),
      ),
    )
    .orderBy(asc(issuesTable.id))
    .limit(limit);
  const orphanIds = orphanIssueRows.map((r) => r.id);
  await deleteIssueIds(tx, orphanIds);
  return orphanIds.length;
}
/**
 * Issues, evidences, impact events and all impact child tables. For changed issues:
 * remove impact subtree + evidences, reinsert from staging. Then remove issues
 * missing from `issues_next` (with full subtree cleanup).
 */
export async function syncIssues(db: Db): Promise<void> {
  while ((await syncChangedIssuesBatch(db)) > 0) {
    // Keep syncing until staging and live issue hashes converge.
  }
  while ((await deleteOrphanIssuesBatch(db)) > 0) {
    // Keep deleting until there are no live issues absent from staging.
  }
}

/** Records pull completion; scheduled topology requires all canonical lines to have staged. */
export async function finalizePull(
  db: Db,
  options: { canonicalTopologyComplete?: boolean } = {},
): Promise<void> {
  await db.transaction(
    async (tx) => {
      await tx.execute(
        sql`TRUNCATE ${operatorsNextTable}, ${townsNextTable}, ${landmarksNextTable}, ${linesNextTable}, ${stationsNextTable}, ${servicesNextTable}, ${issuesNextTable} RESTART IDENTITY`,
      );
      const lastPulledAt = new Date().toISOString();
      await tx
        .insert(metadataTable)
        .values({ key: CANONICAL_TOPOLOGY_LAST_PULL_KEY, value: lastPulledAt })
        .onConflictDoUpdate({
          target: [metadataTable.key],
          set: { value: lastPulledAt },
        });
      await tx
        .delete(metadataTable)
        .where(
          inArray(metadataTable.key, [
            CANONICAL_TOPOLOGY_PROMOTION_KEY,
            CANONICAL_TOPOLOGY_ATTESTATION_KEY,
          ]),
        );
      if (options.canonicalTopologyComplete === true) {
        await tx
          .insert(metadataTable)
          .values({ key: CANONICAL_TOPOLOGY_PROMOTION_KEY, value: '1' });
        // The marker is visible only inside this transaction until live SQL
        // topology has passed validation. Never attest a candidate's digest.
        const topology = await readLiveScheduleTopology(tx);
        const attestation = CanonicalTopologyAttestationSchema.parse({
          encodingVersion: 1,
          projectionVersion: topology.projectionVersion,
          sha256: hashBytes(Buffer.from(JSON.stringify(topology))),
          promotionToken: randomUUID(),
          lastPulledAt,
        });
        await tx.insert(metadataTable).values({
          key: CANONICAL_TOPOLOGY_ATTESTATION_KEY,
          value: JSON.stringify(attestation),
        });
      }
    },
    { isolationLevel: 'repeatable read' },
  );
}
