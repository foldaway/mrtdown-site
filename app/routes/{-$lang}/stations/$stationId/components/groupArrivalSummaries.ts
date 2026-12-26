import type { StationArrivalsV2 } from '~/util/stationArrivalsV2';
import {
  type ArrivalStates,
  arrivalBranchKey,
  type BranchArrivalState,
} from './stationArrivalRefresh';
import type { ArrivalTiming } from './stationGuide.types';

type ScheduledResponse = Extract<StationArrivalsV2, { source: 'scheduled' }>;
type Departure = ScheduledResponse['timings'][number]['departures'][number];

export type ArrivalSummaryMember = {
  arrivalTiming: ArrivalTiming;
  arrivalState?: BranchArrivalState;
  showReports?: boolean;
};

export type StationArrivalRowModel = {
  members: ArrivalSummaryMember[];
  platformLabels: string[];
  scheduledPlatformIds: string[];
  nextStopStationId?: string;
};

/** Compare visit order only within the same scheduled trip. */
function scheduledVisitIndexes(
  visits: NonNullable<ArrivalTiming['loopVisits']>,
  timings: ScheduledResponse['timings'],
) {
  if (visits.length !== timings.length) return new Map<number, number>();
  if (
    timings.some(({ platforms }) => platforms.length !== 1) ||
    new Set(timings.map(({ platforms }) => platforms[0]?.id)).size !==
      timings.length
  )
    return new Map<number, number>();
  const byTrip = new Map<string, Map<number, Set<bigint>>>();
  for (const [index, { departures }] of timings.entries()) {
    for (const departure of departures) {
      if (!/^\d+$/.test(departure.stopSequence)) continue;
      const key = JSON.stringify([
        departure.manifestSha256,
        departure.serviceDate,
        departure.providerTripId,
      ]);
      const sequences = byTrip.get(key) ?? new Map<number, Set<bigint>>();
      const atPlatform = sequences.get(index) ?? new Set<bigint>();
      atPlatform.add(BigInt(departure.stopSequence));
      sequences.set(index, atPlatform);
      byTrip.set(key, sequences);
    }
  }
  let order: number[] | undefined;
  for (const sequences of byTrip.values()) {
    if (sequences.size !== timings.length) continue;
    if ([...sequences.values()].some((values) => values.size !== 1))
      return new Map<number, number>();
    const sorted = [...sequences]
      .map(([index, values]) => ({ index, sequence: [...values][0] }))
      .sort((a, b) =>
        a.sequence < b.sequence ? -1 : a.sequence > b.sequence ? 1 : 0,
      );
    if (
      sorted.some(
        (entry, index) =>
          index > 0 && sorted[index - 1].sequence === entry.sequence,
      )
    )
      return new Map<number, number>();
    const nextOrder = sorted.map(({ index }) => index);
    if (order?.some((index, visit) => index !== nextOrder[visit]))
      return new Map<number, number>();
    order = nextOrder;
  }
  return new Map(order?.map((index, visit) => [index, visit]) ?? []);
}

/** Share a display, never infer shared train identity from matching times. */
export function groupArrivalSummaries(
  timings: ArrivalTiming[],
  states: ArrivalStates,
  now: number | null,
) {
  const groups: ArrivalSummaryMember[][] = [];
  const matching = new Map<string, ArrivalSummaryMember[]>();
  for (const arrivalTiming of timings) {
    const arrivalState =
      states[
        arrivalBranchKey(
          arrivalTiming.lineId,
          arrivalTiming.serviceId,
          arrivalTiming.destinationStationId,
        )
      ];
    const member = { arrivalTiming, arrivalState };
    const data = arrivalState?.data;
    // Failed refreshes render retained departures as clocks, including elapsed
    // times. Use the same clock policy when selecting their platform headings.
    const displayNow = arrivalState?.status === 'error' ? null : now;
    if (
      !arrivalState ||
      data?.source !== 'scheduled' ||
      !data.timings.some((timing) =>
        timing.departures.some(
          ({ time }) => displayNow == null || Date.parse(time) > displayNow,
        ),
      )
    ) {
      groups.push([member]);
      continue;
    }
    const canMerge = arrivalState.status !== 'error' && data.coverage.complete;
    const firstTimed = data.timings.findIndex((timing) =>
      timing.departures.some(
        ({ time }) => displayNow == null || Date.parse(time) > displayNow,
      ),
    );
    const visitIndexes = scheduledVisitIndexes(
      arrivalTiming.loopVisits ?? [],
      data.timings,
    );
    for (const [index, timing] of data.timings.entries()) {
      const visitIndex = visitIndexes.get(index);
      const visit =
        visitIndex == null ? undefined : arrivalTiming.loopVisits?.[visitIndex];
      const platformTiming = {
        ...arrivalTiming,
        ...(visit?.viaStationId && visit.viaStationName
          ? {
              viaStationId: visit.viaStationId,
              viaStationName: visit.viaStationName,
            }
          : {}),
        nextStopStationId:
          visit?.nextStopStationId ?? arrivalTiming.nextStopStationId,
        nextStopStationName:
          visit?.nextStopStationName ?? arrivalTiming.nextStopStationName,
      };
      const platformMember: ArrivalSummaryMember = {
        arrivalTiming: platformTiming,
        arrivalState: { ...arrivalState, data: { ...data, timings: [timing] } },
        // Reports describe the canonical branch, not each platform row.
        showReports: index === firstTimed,
      };
      const departures = timing.departures.filter(
        ({ time }) => displayNow == null || Date.parse(time) > displayNow,
      );
      if (!canMerge || !departures.length) {
        groups.push([platformMember]);
        continue;
      }
      const key = JSON.stringify([
        data.scope.stationId,
        data.scope.lineId,
        timing.platforms.map(({ id }) => id).sort(),
        data.coverage.serviceDays.map(({ serviceDate, source }) => [
          serviceDate,
          source,
        ]),
      ]);
      const existing = matching.get(key);
      if (existing) {
        existing.push(platformMember);
      } else {
        const group = [platformMember];
        matching.set(key, group);
        groups.push(group);
      }
    }
  }
  return groups;
}

/** Materialize the data needed by one rendered platform and direction row. */
export function buildStationArrivalRows(
  timings: ArrivalTiming[],
  states: ArrivalStates,
  now: number | null,
): StationArrivalRowModel[] {
  return groupArrivalSummaries(timings, states, now).flatMap((group) => {
    const membersByNextStop = new Map<string | null, ArrivalSummaryMember[]>();
    for (const member of group) {
      const nextStopId = member.arrivalTiming.nextStopStationId ?? null;
      const members = membersByNextStop.get(nextStopId) ?? [];
      members.push(member);
      membersByNextStop.set(nextStopId, members);
    }
    return [...membersByNextStop].map(([nextStopStationId, members]) => ({
      members,
      platformLabels: [
        ...new Set(
          members.flatMap(({ arrivalTiming }) => arrivalTiming.platformLabels),
        ),
      ],
      scheduledPlatformIds: [
        ...new Set(
          members.flatMap(({ arrivalState }) =>
            arrivalState?.data?.source === 'scheduled'
              ? arrivalState.data.timings.flatMap(({ platforms }) =>
                  platforms.map(({ id }) => id),
                )
              : [],
          ),
        ),
      ].sort(),
      nextStopStationId: nextStopStationId ?? undefined,
    }));
  });
}

/** Shared services need no markers when each runs directly to one terminus. */
export function sharedDirectToDestination(services: ArrivalTiming[]) {
  const [first] = services;
  const destinationId = first?.destinationStationId;
  return (
    services.length > 1 &&
    destinationId != null &&
    first.destinationName != null &&
    services.every(
      (service) =>
        service.destinationStationId === destinationId &&
        service.nextStopStationId === destinationId &&
        service.viaStationId == null,
    )
  );
}

/** Combine time slots for display; original per-service responses stay intact. */
export function sharedArrivalDisplay(members: ArrivalSummaryMember[]) {
  const data = members[0].arrivalState?.data;
  if (!data || data.source !== 'scheduled' || members.length < 2) return null;
  const slots = new Map<
    string,
    { departure: Departure; services: ArrivalTiming[] }[]
  >();
  for (const { arrivalTiming, arrivalState } of members) {
    const response = arrivalState?.data;
    if (response?.source !== 'scheduled') return null;
    for (const departure of response.timings[0].departures) {
      const key = JSON.stringify([
        Date.parse(departure.time),
        departure.precision,
        departure.serviceDate,
        departure.manifestSha256,
        departure.snapshotSha256,
        arrivalTiming.destinationStationId,
      ]);
      const matches = slots.get(key) ?? [];
      const match = matches.find(
        ({ services }) =>
          !services.some(
            ({ serviceId }) => serviceId === arrivalTiming.serviceId,
          ),
      );
      if (match) match.services.push(arrivalTiming);
      else matches.push({ departure, services: [arrivalTiming] });
      slots.set(key, matches);
    }
  }
  const ordered = [...slots.values()]
    .flat()
    .sort(
      (a, b) => Date.parse(a.departure.time) - Date.parse(b.departure.time),
    );
  const showServices = ordered.some(
    ({ services }) => services.length !== members.length,
  );
  return {
    data: {
      ...data,
      timings: [
        {
          ...data.timings[0],
          departures: ordered.map(({ departure }) => departure),
        },
      ],
    },
    departureServices: showServices
      ? new Map(ordered.map(({ departure, services }) => [departure, services]))
      : undefined,
  };
}
