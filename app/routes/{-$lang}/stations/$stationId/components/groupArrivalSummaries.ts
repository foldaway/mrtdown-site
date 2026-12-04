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

/** Match ordered path visits to platforms only when scheduled sequences separate. */
function scheduledVisitIndexes(
  visits: NonNullable<ArrivalTiming['loopVisits']>,
  timings: ScheduledResponse['timings'],
) {
  if (visits.length !== timings.length) return new Map<number, number>();
  const ranges = timings.map(({ departures, platforms }, index) => {
    const sequences = departures.map(({ stopSequence }) =>
      /^\d+$/.test(stopSequence) ? Number(stopSequence) : Number.NaN,
    );
    return {
      index,
      min: Math.min(...sequences),
      max: Math.max(...sequences),
      valid:
        platforms.length === 1 &&
        sequences.length > 0 &&
        sequences.every(Number.isSafeInteger),
    };
  });
  if (
    ranges.some(({ valid }) => !valid) ||
    new Set(timings.map(({ platforms }) => platforms[0]?.id)).size !==
      timings.length
  )
    return new Map<number, number>();
  ranges.sort((a, b) => a.min - b.min);
  if (
    ranges.some(
      (range, index) => index > 0 && ranges[index - 1].max >= range.min,
    )
  )
    return new Map<number, number>();
  return new Map(ranges.map(({ index }, visit) => [index, visit]));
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
