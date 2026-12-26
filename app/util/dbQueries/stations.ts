import { setResponseHeader } from '@tanstack/react-start/server';
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  gt as isAfter,
  isNull,
  or,
  sql,
} from 'drizzle-orm';
import { DateTime } from 'luxon';
import {
  impactEventEntityFacilitiesTable,
  impactEventEntityServicesTable,
  impactEventsTable,
  issueDayFactsTable,
  linesTable,
  servicesTable,
  stationCodesTable,
  stationExitsTable,
  stationIssueFactsTable,
  stationLandmarksTable,
  stationPlatformServicesTable,
  stationPlatformsTable,
  stationsTable,
  townsTable,
} from '~/db/schema';
import type { Issue, LineSummaryStatus, Station } from '~/types';
import {
  DEFAULT_PUBLIC_SIGNAL_MAX_AGE_MINUTES,
  type PublicCrowdReportSignal,
} from '~/util/crowdReports';
import {
  arrivalNextStops,
  isLoopPath,
  loopViaStationId,
  loopVisitDirections,
  nonLoopViaStationIds,
  type StationArrivalBranch,
} from '~/util/stationArrivalBranches';
import { stationProfileSnapshotStore } from '~/util/stationProfileSnapshot.server';
import {
  type CommunitySignalOptions,
  getPageCommunitySignals,
} from './communitySignals';
import { getDefaultDb, timeDbQuery } from './database';
import { buildDataset, parseTranslations } from './dataset';
import { isoDate, nowSg, parseDateTime } from './dateTime';
import { assembleDirectorySnapshot } from './directorySnapshotInputs';
import { selectIncludedEntities } from './includedEntities';
import { pickIssueTypes } from './issueAnalytics';
import {
  type IssueWithOperationalEffects,
  issueActiveNow,
  sortIssuesByLatestActivity,
} from './issueIntervals';
import { getIssueStaticScope } from './readModelScope';
import {
  compareStationProfileIds,
  selectStationProfileSnapshot,
} from './stationProfileSnapshotInputs';

export function resolveStationProfileStationId(
  included: { stations: Record<string, Pick<Station, 'id' | 'memberships'>> },
  stationIdOrCode: string,
) {
  if (included.stations[stationIdOrCode] != null) {
    return stationIdOrCode;
  }

  const aliasMatches = Object.values(included.stations)
    .flatMap((station) =>
      station.memberships
        .filter((membership) => membership.code === stationIdOrCode)
        .map((membership) => ({
          lineId: membership.lineId,
          stationId: station.id,
        })),
    )
    .sort((a, b) => {
      const lineDiff = compareStationProfileIds(a.lineId, b.lineId);
      if (lineDiff !== 0) {
        return lineDiff;
      }
      return compareStationProfileIds(a.stationId, b.stationId);
    });

  return aliasMatches[0]?.stationId ?? null;
}

async function resolveStationProfileStationIdFromDb(stationIdOrCode: string) {
  const db = await getDefaultDb();
  const [stationRow] = await timeDbQuery('station_profile_q_root', () =>
    db
      .select({ id: stationsTable.id })
      .from(stationsTable)
      .where(eq(stationsTable.id, stationIdOrCode))
      .limit(1),
  );
  if (stationRow != null) {
    return { db, stationId: stationRow.id };
  }

  const [stationCodeRow] = await timeDbQuery(
    'station_profile_q_root_by_code',
    () =>
      db
        .select({ stationId: stationCodesTable.station_id })
        .from(stationCodesTable)
        .where(eq(stationCodesTable.code, stationIdOrCode))
        .orderBy(
          asc(sql`${stationCodesTable.line_id} COLLATE "C"`),
          asc(sql`${stationCodesTable.station_id} COLLATE "C"`),
        )
        .limit(1),
  );
  return { db, stationId: stationCodeRow?.stationId ?? null };
}

async function getStationCandidateIssueIds(
  stationId: string,
  serviceIds: readonly string[],
  db: Awaited<ReturnType<typeof getDefaultDb>>,
) {
  const [facilityIssueRows, serviceIssueRows] = await Promise.all([
    timeDbQuery('station_profile_q_facility_issues', () =>
      db
        .selectDistinct({ issueId: impactEventsTable.issue_id })
        .from(impactEventsTable)
        .innerJoin(
          impactEventEntityFacilitiesTable,
          eq(
            impactEventEntityFacilitiesTable.impact_event_id,
            impactEventsTable.id,
          ),
        )
        .where(eq(impactEventEntityFacilitiesTable.station_id, stationId)),
    ),
    serviceIds.length > 0
      ? timeDbQuery('station_profile_q_service_issues', () =>
          db
            .selectDistinct({ issueId: impactEventsTable.issue_id })
            .from(impactEventsTable)
            .innerJoin(
              impactEventEntityServicesTable,
              eq(
                impactEventEntityServicesTable.impact_event_id,
                impactEventsTable.id,
              ),
            )
            .where(
              inArray(impactEventEntityServicesTable.service_id, serviceIds),
            ),
        )
      : [],
  ]);

  return [
    ...new Set(
      [...facilityIssueRows, ...serviceIssueRows].map((row) => row.issueId),
    ),
  ];
}

export function mergeStationReadModelScope(input: {
  stationId: string;
  stationLineIds: readonly string[];
  stationServiceIds: readonly string[];
  communityLineIds: readonly string[];
  communityStationIds: readonly string[];
  issueScope: {
    lineIds: readonly string[];
    serviceIds: readonly string[];
    stationIds: readonly string[];
  };
}) {
  return {
    lineIds: [
      ...new Set([
        ...input.stationLineIds,
        ...input.communityLineIds,
        ...input.issueScope.lineIds,
      ]),
    ],
    serviceIds: [
      ...new Set([...input.stationServiceIds, ...input.issueScope.serviceIds]),
    ],
    stationIds: [
      ...new Set([
        input.stationId,
        ...input.communityStationIds,
        ...input.issueScope.stationIds,
      ]),
    ],
  };
}

export function getStationProfileFreshUntil(
  referenceNow: DateTime,
  horizon: DateTime,
  issues: readonly Pick<Issue, 'intervals'>[],
  communitySignals: readonly Pick<PublicCrowdReportSignal, 'windowEndAt'>[],
) {
  let freshUntil = horizon.toMillis();
  for (const issue of issues) {
    for (const interval of issue.intervals) {
      for (const boundary of [interval.startAt, interval.endAt]) {
        if (boundary == null) continue;
        const at = parseDateTime(boundary);
        if (at > referenceNow) freshUntil = Math.min(freshUntil, at.toMillis());
      }
    }
  }
  for (const signal of communitySignals) {
    const expiresAt = parseDateTime(signal.windowEndAt).plus({
      minutes: DEFAULT_PUBLIC_SIGNAL_MAX_AGE_MINUTES,
    });
    freshUntil = Math.min(freshUntil, expiresAt.toMillis());
  }
  return freshUntil;
}

async function loadSqlStationProfile(
  stationId: string,
  options: CommunitySignalOptions,
  referenceNow: DateTime,
  cacheHorizon: DateTime,
) {
  const { db, stationId: resolvedStationId } =
    await resolveStationProfileStationIdFromDb(stationId);
  if (resolvedStationId == null) {
    throw new Response('Station not found', {
      status: 404,
      statusText: 'Not Found',
    });
  }

  const stationCodeRows = await timeDbQuery(
    'station_profile_q_membership_lines',
    () =>
      db
        .select({ lineId: stationCodesTable.line_id })
        .from(stationCodesTable)
        .where(eq(stationCodesTable.station_id, resolvedStationId)),
  );
  const stationLineIds = [...new Set(stationCodeRows.map((row) => row.lineId))];
  const stationServiceRows =
    stationLineIds.length > 0
      ? await timeDbQuery('station_profile_q_line_services', () =>
          db
            .select({ id: servicesTable.id })
            .from(servicesTable)
            .where(inArray(servicesTable.line_id, stationLineIds)),
        )
      : [];
  const stationServiceIds = stationServiceRows.map((row) => row.id);
  const [candidateIssueIds, communitySignals] = await Promise.all([
    getStationCandidateIssueIds(resolvedStationId, stationServiceIds, db),
    getPageCommunitySignals(options, {
      stationId: resolvedStationId,
      now: referenceNow,
    }),
  ]);
  const issueScope = await getIssueStaticScope(
    candidateIssueIds,
    db,
    'station_profile',
  );
  const initialScope = mergeStationReadModelScope({
    stationId: resolvedStationId,
    stationLineIds,
    stationServiceIds,
    communityLineIds: communitySignals.flatMap((signal) => signal.lineIds),
    communityStationIds: communitySignals.flatMap(
      (signal) => signal.stationIds,
    ),
    issueScope,
  });
  const [scopedStationCodeRows, scopedStationRows, stationLandmarkRows] =
    await Promise.all([
      timeDbQuery('station_profile_q_scoped_membership_lines', () =>
        db
          .select({ lineId: stationCodesTable.line_id })
          .from(stationCodesTable)
          .where(
            inArray(stationCodesTable.station_id, initialScope.stationIds),
          ),
      ),
      timeDbQuery('station_profile_q_scoped_towns', () =>
        db
          .select({ townId: stationsTable.townId })
          .from(stationsTable)
          .where(inArray(stationsTable.id, initialScope.stationIds)),
      ),
      timeDbQuery('station_profile_q_scoped_landmarks', () =>
        db
          .select({ landmarkId: stationLandmarksTable.landmark_id })
          .from(stationLandmarksTable)
          .where(
            inArray(stationLandmarksTable.station_id, initialScope.stationIds),
          ),
      ),
    ]);
  const lineIds = [
    ...new Set([
      ...initialScope.lineIds,
      ...scopedStationCodeRows.map((row) => row.lineId),
    ]),
  ];
  const scopedServiceRows =
    lineIds.length > 0
      ? await timeDbQuery('station_profile_q_scoped_services', () =>
          db
            .select({ id: servicesTable.id })
            .from(servicesTable)
            .where(inArray(servicesTable.line_id, lineIds)),
        )
      : [];
  const dataset = await buildDataset(referenceNow, db, candidateIssueIds, {
    lineIds,
    serviceIds: [
      ...new Set([
        ...initialScope.serviceIds,
        ...scopedServiceRows.map((row) => row.id),
      ]),
    ],
    stationIds: initialScope.stationIds,
    townIds: [...new Set(scopedStationRows.map((row) => row.townId))],
    landmarkIds: [...new Set(stationLandmarkRows.map((row) => row.landmarkId))],
    includePublicHolidays: true,
    issueTransitionHorizon: cacheHorizon,
  });
  const platformRows = await timeDbQuery('station_profile_q_platforms', () =>
    db
      .select({
        id: stationPlatformsTable.platform_id,
        label: stationPlatformsTable.label,
        lineId: stationPlatformsTable.line_id,
        boardingStatus: stationPlatformsTable.boarding_status,
        serviceId: stationPlatformServicesTable.service_id,
      })
      .from(stationPlatformsTable)
      .leftJoin(
        stationPlatformServicesTable,
        and(
          eq(
            stationPlatformServicesTable.station_id,
            stationPlatformsTable.station_id,
          ),
          eq(
            stationPlatformServicesTable.platform_id,
            stationPlatformsTable.platform_id,
          ),
        ),
      )
      .where(eq(stationPlatformsTable.station_id, resolvedStationId)),
  );
  const exitRows = await timeDbQuery('station_profile_q_exits', () =>
    db
      .select({
        id: stationExitsTable.source_object_id,
        label: stationExitsTable.label,
      })
      .from(stationExitsTable)
      .where(eq(stationExitsTable.station_id, resolvedStationId))
      // Duplicate labels keep the final row; break ties the same way in
      // scoped SQL and whole-network publication, independent of query plans.
      .orderBy(
        asc(stationExitsTable.label),
        asc(stationExitsTable.source_object_id),
        asc(stationExitsTable.source_id),
      ),
  );
  return {
    dataset,
    resolvedStationId,
    communitySignals,
    platformRows,
    exitRows,
    loadArrivalStationNames: async (
      ids: string[],
    ): Promise<Array<{ id: string; name: Record<string, string | null> }>> =>
      ids.length > 0
        ? timeDbQuery('station_profile_q_arrival_destinations', () =>
            db
              .select({ id: stationsTable.id, name: stationsTable.name })
              .from(stationsTable)
              .where(inArray(stationsTable.id, ids)),
          )
        : [],
  };
}

export async function getStationProfileReadModel(
  stationId: string,
  options: CommunitySignalOptions = {},
) {
  const referenceNow = nowSg();
  // Recompute date-based memberships and service revisions on every request.
  const cacheHorizon = DateTime.min(
    referenceNow.plus({ hours: 1 }),
    referenceNow.startOf('day').plus({ days: 1 }),
  );
  const snapshot = process.env.REDIS_URL
    ? await stationProfileSnapshotStore.read()
    : null;
  let loaded: Awaited<ReturnType<typeof loadSqlStationProfile>>;
  if (snapshot) {
    const selected = selectStationProfileSnapshot(snapshot.inputs, stationId);
    if (!selected)
      throw new Response('Station not found', {
        status: 404,
        statusText: 'Not Found',
      });
    const communitySignals = await getPageCommunitySignals(options, {
      stationId: selected.resolvedStationId,
      now: referenceNow,
    });
    loaded = {
      ...selected.assemble(referenceNow, cacheHorizon, communitySignals),
      communitySignals,
      loadArrivalStationNames: async (ids) =>
        snapshot.inputs.dataset.stationRows.filter((row) =>
          ids.includes(row.id),
        ),
    };
  } else {
    if (process.env.REDIS_URL) {
      // Recovery must not leave a shared response cached after inputs are repaired.
      try {
        setResponseHeader('Cache-Control', 'no-store');
      } catch {
        /* no request context */
      }
    }
    loaded = await loadSqlStationProfile(
      stationId,
      options,
      referenceNow,
      cacheHorizon,
    );
  }
  const {
    dataset,
    resolvedStationId,
    communitySignals,
    platformRows,
    exitRows,
    loadArrivalStationNames,
  } = loaded;
  const station = dataset.included.stations[resolvedStationId];
  if (station == null) {
    throw new Error(
      `Station ${resolvedStationId} disappeared while building its read model`,
    );
  }

  const issues = Object.values(dataset.allIssues).filter((issue) =>
    issue.branchesAffected.some((branch) =>
      branch.stationIds.includes(resolvedStationId),
    ),
  );
  const activeNow = issues.filter((issue) =>
    issueActiveNow(issue, referenceNow),
  );

  let status: LineSummaryStatus = 'normal';
  if (activeNow.some((issue) => issue.type === 'disruption')) {
    status = 'ongoing_disruption';
  } else if (activeNow.some((issue) => issue.type === 'maintenance')) {
    status = 'ongoing_maintenance';
  } else if (activeNow.some((issue) => issue.type === 'infra')) {
    status = 'ongoing_infra';
  }

  const issueIdsRecent = sortIssuesByLatestActivity(
    issues.map((issue) => issue.id),
    dataset.allIssues,
  ).slice(0, 15);
  // A loop can serve the station before returning to it as the final stop.
  const arrivalBranches = Object.values(dataset.branchByServiceId).filter(
    (branch) =>
      branch.startedAt != null &&
      branch.endedAt == null &&
      branch.entries
        .slice(0, -1)
        .some((entry) => entry.stationId === station.id),
  );
  const exitsByLabel = new Map(
    exitRows.map((exit) => [exit.label, exit] as const),
  );
  const platformsById = new Map<
    string,
    {
      id: string;
      label: string;
      lineId: string;
      boardingStatus: 'alighting_only' | 'not_in_service' | null;
      serviceIds: string[];
    }
  >();
  for (const row of platformRows) {
    const platform = platformsById.get(row.id) ?? {
      id: row.id,
      label: row.label,
      lineId: row.lineId,
      boardingStatus: row.boardingStatus,
      serviceIds: [],
    };
    if (row.serviceId != null) {
      platform.serviceIds.push(row.serviceId);
    }
    platformsById.set(row.id, platform);
  }
  const platforms = [...platformsById.values()].sort((a, b) => {
    const lineDiff = a.lineId.localeCompare(b.lineId);
    if (lineDiff !== 0) {
      return lineDiff;
    }
    const labelDiff = a.label.localeCompare(b.label, undefined, {
      numeric: true,
    });
    return labelDiff !== 0 ? labelDiff : a.id.localeCompare(b.id);
  });
  const boardablePlatformLabelsByServiceId = new Map<string, string[]>();
  for (const platform of platforms) {
    if (platform.boardingStatus != null) {
      continue;
    }
    for (const serviceId of platform.serviceIds) {
      const labels = boardablePlatformLabelsByServiceId.get(serviceId) ?? [];
      labels.push(platform.label);
      boardablePlatformLabelsByServiceId.set(serviceId, labels);
    }
  }
  const nonLoopVias = nonLoopViaStationIds(arrivalBranches, station.id);
  const loopVisitsByService = loopVisitDirections(arrivalBranches, station.id);
  const arrivalDirections = arrivalBranches.map((branch) => {
    const destination = branch.entries.at(-1);
    const isLoop =
      destination != null && isLoopPath(branch.entries, destination.stationId);
    const viaStationId = isLoop
      ? loopViaStationId(branch.entries, station.id)
      : nonLoopVias.get(branch.id);
    const loopVisits = loopVisitsByService.get(branch.id) ?? [];
    const nextStops = arrivalNextStops(branch.entries, station.id);
    return {
      branch,
      destination,
      isLoop,
      viaStationId,
      loopVisits,
      nextStops,
    };
  });
  const arrivalStationIds = [
    ...new Set(
      arrivalDirections.flatMap(
        ({ destination, viaStationId, loopVisits, nextStops }) =>
          [
            destination?.stationId,
            viaStationId,
            nextStops.nextStopStationId,
            ...loopVisits.map(({ viaStationId }) => viaStationId),
            ...loopVisits.map(({ nextStopStationId }) => nextStopStationId),
          ].filter((stationId): stationId is string => stationId != null),
      ),
    ),
  ];
  const arrivalStationRows = await loadArrivalStationNames(arrivalStationIds);
  const arrivalStationNames = new Map(
    arrivalStationRows.map(({ id, name }) => [id, parseTranslations(name)]),
  );
  const arrivalServices = arrivalDirections.map(
    ({ branch, destination, isLoop, viaStationId, loopVisits, nextStops }) => {
      const serviceGroup = dataset.included.lines[
        branch.lineId
      ]?.serviceGroups?.find(({ id }) => id === branch.groupId);
      const viaStationName = viaStationId
        ? arrivalStationNames.get(viaStationId)
        : undefined;
      return {
        serviceId: branch.id,
        lineId: branch.lineId,
        ...(serviceGroup
          ? {
              serviceGroupId: serviceGroup.id,
              serviceGroupName: serviceGroup.name,
            }
          : {}),
        serviceName: branch.name,
        destinationStationId: destination?.stationId ?? null,
        destinationCode: destination?.displayCode ?? branch.id,
        destinationName: destination
          ? (arrivalStationNames.get(destination.stationId) ?? null)
          : null,
        ...nextStops,
        ...(nextStops.nextStopStationId &&
        arrivalStationNames.get(nextStops.nextStopStationId)
          ? {
              nextStopStationName: arrivalStationNames.get(
                nextStops.nextStopStationId,
              ),
            }
          : {}),
        ...(isLoop ? { isLoop: true as const } : {}),
        ...(viaStationId && viaStationName
          ? { viaStationId, viaStationName }
          : {}),
        ...(loopVisits.length
          ? {
              loopVisits: loopVisits.map((visit) => ({
                nextStopStationId: visit.nextStopStationId,
                nextStopStationName: arrivalStationNames.get(
                  visit.nextStopStationId,
                ),
                ...(visit.viaStationId &&
                arrivalStationNames.get(visit.viaStationId)
                  ? {
                      viaStationId: visit.viaStationId,
                      viaStationName: arrivalStationNames.get(
                        visit.viaStationId,
                      ),
                    }
                  : {}),
              })),
            }
          : {}),
      };
    },
  );
  const arrivalLinesById = new Map<string, StationArrivalBranch[]>();
  for (const service of arrivalServices) {
    const timings = arrivalLinesById.get(service.lineId) ?? [];
    timings.push({
      ...service,
      platformLabels: [
        ...new Set(
          boardablePlatformLabelsByServiceId.get(service.serviceId) ?? [],
        ),
      ].sort((a, b) => a.localeCompare(b)),
    });
    arrivalLinesById.set(service.lineId, timings);
  }
  const arrivalLines = [...arrivalLinesById]
    .map(([lineId, arrivalTimings]) => ({
      lineId,
      arrivalTimings: arrivalTimings.toSorted(
        (a, b) =>
          a.destinationCode.localeCompare(b.destinationCode) ||
          a.serviceId.localeCompare(b.serviceId),
      ),
    }))
    .sort((a, b) => a.lineId.localeCompare(b.lineId));
  return {
    freshUntil: getStationProfileFreshUntil(
      referenceNow,
      dataset.issueFreshUntil ?? cacheHorizon,
      issues,
      communitySignals,
    ),
    data: {
      stationId: resolvedStationId,
      status,
      issueIdsRecent,
      issueCountByType: pickIssueTypes(issues),
      communitySignals,
      arrivalLines,
      exits: [...exitsByLabel.values()],
    },
    included: selectIncludedEntities(dataset.included, dataset.allIssues, {
      issueIds: issueIdsRecent,
      lineIds: [
        ...new Set(communitySignals.flatMap((signal) => signal.lineIds)),
      ],
      stationIds: [
        resolvedStationId,
        ...new Set(communitySignals.flatMap((signal) => signal.stationIds)),
      ],
      includeStationDetailEntities: true,
      includeStationMembershipLines: true,
    }),
  };
}

/** @deprecated Use the explicitly scoped read-model name. */
export const getStationProfileData = getStationProfileReadModel;

export function deriveStationDirectoryStatus(
  stationIssues: readonly IssueWithOperationalEffects[],
  referenceNow = nowSg(),
): LineSummaryStatus {
  const activeIssues = stationIssues.filter((issue) =>
    issueActiveNow(issue, referenceNow),
  );

  if (activeIssues.some((issue) => issue.type === 'disruption')) {
    return 'ongoing_disruption';
  }
  if (activeIssues.some((issue) => issue.type === 'maintenance')) {
    return 'ongoing_maintenance';
  }
  if (activeIssues.some((issue) => issue.type === 'infra')) {
    return 'ongoing_infra';
  }
  return 'normal';
}

export function deriveStationDirectoryOperationalState(
  memberships: readonly Pick<Station['memberships'][number], 'startedAt'>[],
  referenceDate: string,
) {
  if (memberships.some((membership) => membership.startedAt <= referenceDate)) {
    return 'open' as const;
  }
  return memberships.length > 0 ? ('future' as const) : ('closed' as const);
}

async function loadSqlStationsDirectory(referenceNow: DateTime) {
  const referenceDate = isoDate(referenceNow);
  const db = await getDefaultDb();
  const [stationRows, membershipRows, townRows, activeIssueRows, latestRows] =
    await Promise.all([
      timeDbQuery('stations_directory_q_stations', () =>
        db
          .select({
            id: stationsTable.id,
            name: stationsTable.name,
            townId: stationsTable.townId,
          })
          .from(stationsTable),
      ),
      timeDbQuery('stations_directory_q_memberships', () =>
        db
          .select({
            stationId: stationCodesTable.station_id,
            lineId: stationCodesTable.line_id,
            code: stationCodesTable.code,
            startedAt: stationCodesTable.started_at,
            structureType: stationCodesTable.structure_type,
          })
          .from(stationCodesTable)
          .where(
            or(
              isNull(stationCodesTable.ended_at),
              isAfter(stationCodesTable.ended_at, referenceDate),
            ),
          ),
      ),
      timeDbQuery('stations_directory_q_towns', () =>
        db
          .select({ id: townsTable.id, name: townsTable.name })
          .from(townsTable),
      ),
      timeDbQuery('stations_directory_q_active_issues', () =>
        db
          .select({ issueId: issueDayFactsTable.issue_id })
          .from(issueDayFactsTable)
          .where(
            and(
              eq(issueDayFactsTable.date, referenceDate),
              eq(issueDayFactsTable.active_anytime, true),
            ),
          ),
      ),
      timeDbQuery('stations_directory_q_latest_disruptions', () =>
        db
          .selectDistinctOn([stationIssueFactsTable.station_id], {
            stationId: stationIssueFactsTable.station_id,
            issueId: stationIssueFactsTable.issue_id,
            latestActivityAt: stationIssueFactsTable.latest_activity_at,
          })
          .from(stationIssueFactsTable)
          .where(eq(stationIssueFactsTable.issue_type, 'disruption'))
          .orderBy(
            asc(stationIssueFactsTable.station_id),
            desc(stationIssueFactsTable.latest_activity_at),
            desc(stationIssueFactsTable.issue_id),
          ),
      ),
    ]);
  const activeIssueIds = activeIssueRows.map((row) => row.issueId);
  const activeDataset =
    activeIssueIds.length > 0
      ? await buildDataset(referenceNow, db, activeIssueIds)
      : null;
  return {
    stationRows,
    membershipRows,
    townRows,
    latestRows,
    activeDataset,
    loadLines: async (ids: string[]) =>
      ids.length > 0
        ? timeDbQuery('stations_directory_q_lines', () =>
            db
              .select({
                id: linesTable.id,
                name: linesTable.name,
                color: linesTable.color,
                type: linesTable.type,
              })
              .from(linesTable)
              .where(inArray(linesTable.id, ids)),
          )
        : [],
  };
}

export async function getStationsDirectoryData() {
  const referenceNow = nowSg();
  const referenceDate = isoDate(referenceNow);
  const snapshot = process.env.REDIS_URL
    ? await stationProfileSnapshotStore.read()
    : null;
  let loaded: Awaited<ReturnType<typeof loadSqlStationsDirectory>>;
  if (snapshot) {
    const rows = snapshot.inputs.dataset;
    loaded = {
      stationRows: rows.stationRows.map((row) => ({
        ...row,
        name: parseTranslations(row.name),
      })),
      townRows: rows.townsRows,
      membershipRows: rows.stationCodesRows
        .filter((row) => row.ended_at == null || row.ended_at > referenceDate)
        .map((row) => ({
          stationId: row.station_id,
          lineId: row.line_id,
          code: row.code,
          startedAt: row.started_at,
          structureType: row.structure_type,
        })),
      latestRows: snapshot.inputs.latestStationDisruptions,
      activeDataset: assembleDirectorySnapshot(snapshot.inputs, referenceNow),
      loadLines: async (ids) =>
        rows.linesRows
          .filter((row) => ids.includes(row.id))
          .map((row) => ({ ...row, name: parseTranslations(row.name) })),
    };
  } else {
    if (process.env.REDIS_URL) {
      try {
        setResponseHeader('Cache-Control', 'no-store');
      } catch {
        /* no request context */
      }
    }
    loaded = await loadSqlStationsDirectory(referenceNow);
  }
  const {
    stationRows,
    membershipRows,
    townRows,
    latestRows,
    activeDataset,
    loadLines,
  } = loaded;
  const issuesByStationId = new Map<string, IssueWithOperationalEffects[]>();

  for (const issue of Object.values(activeDataset?.allIssues ?? {})) {
    const stationIds = new Set(
      issue.branchesAffected.flatMap((branch) => branch.stationIds),
    );
    for (const stationId of stationIds) {
      const stationIssues = issuesByStationId.get(stationId);
      if (stationIssues == null) {
        issuesByStationId.set(stationId, [issue]);
      } else {
        stationIssues.push(issue);
      }
    }
  }

  const membershipsByStationId = Map.groupBy(
    membershipRows,
    (membership) => membership.stationId,
  );
  const latestByStationId = new Map(
    latestRows.map((row) => [row.stationId, row]),
  );
  const stations = stationRows.map((station) => {
    const memberships = (membershipsByStationId.get(station.id) ?? []).map(
      (membership) => ({
        lineId: membership.lineId,
        branchId: `${membership.lineId}:${membership.code}`,
        code: membership.code,
        startedAt: membership.startedAt,
        endedAt: undefined,
        structureType: membership.structureType,
        sequenceOrder: 0,
      }),
    );
    const stationIssues = issuesByStationId.get(station.id) ?? [];
    const status = deriveStationDirectoryStatus(stationIssues, referenceNow);
    const operationalState = deriveStationDirectoryOperationalState(
      memberships,
      referenceDate,
    );
    const latestDisruption = latestByStationId.get(station.id);

    return {
      id: station.id,
      name: parseTranslations(station.name),
      townId: station.townId,
      memberships,
      status,
      operationalState,
      latestDisruption:
        latestDisruption == null
          ? null
          : {
              id: latestDisruption.issueId,
              at: latestDisruption.latestActivityAt,
            },
    };
  });

  const lineIds = new Set(
    stations.flatMap((station) =>
      station.memberships.map((membership) => membership.lineId),
    ),
  );
  const lineRows = await loadLines([...lineIds]);

  return {
    stations,
    lines: Object.fromEntries(
      lineRows.map((line) => [
        line.id,
        {
          id: line.id,
          name: parseTranslations(line.name),
          color: line.color,
          type: line.type,
        },
      ]),
    ),
    towns: Object.fromEntries(
      townRows.map((town) => [
        town.id,
        { id: town.id, name: parseTranslations(town.name) },
      ]),
    ),
  };
}
