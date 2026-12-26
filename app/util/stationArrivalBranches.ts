import type { Station } from '@mrtdown/core';

/** Canonical branch identity and display metadata; contains no arrival predictions. */
export type StationArrivalBranch = {
  serviceId: string;
  lineId: string;
  serviceGroupId?: string;
  serviceGroupName?: Station['name'];
  serviceName: Station['name'];
  destinationStationId: string | null;
  destinationCode: string;
  destinationName: Station['name'] | null;
  platformLabels: string[];
  isLoop?: true;
  nextStopStationId?: string;
  nextStopStationName?: Station['name'];
  loopVisits?: {
    nextStopStationId: string;
    nextStopStationName?: Station['name'];
    viaStationId?: string;
    viaStationName?: Station['name'];
  }[];
  viaStationId?: string;
  viaStationName?: Station['name'];
};

export function isLoopPath(
  path: readonly { stationId: string }[],
  anchor: string,
) {
  return (
    path.length > 2 &&
    path[0].stationId === anchor &&
    path.at(-1)?.stationId === anchor
  );
}

/** Resolve the next stop when the path visits this station only once. */
export function arrivalNextStops(
  path: readonly { stationId: string }[],
  stationId: string,
): { nextStopStationId?: string } {
  const visits = path.flatMap((entry, index) =>
    entry.stationId === stationId ? [index] : [],
  );
  return visits.length === 1 && visits[0] < path.length - 1
    ? { nextStopStationId: path[visits[0] + 1].stationId }
    : {};
}

/** A branch-wide via label is safe only when every boarding visit agrees. */
export function loopViaStationId(
  path: readonly { stationId: string }[],
  stationId: string,
) {
  const nextStations = new Set(
    path.flatMap((entry, index) =>
      entry.stationId === stationId && index < path.length - 1
        ? [path[index + 1].stationId]
        : [],
    ),
  );
  return nextStations.size === 1 ? [...nextStations][0] : undefined;
}

type ArrivalPath = {
  id: string;
  lineId: string;
  entries: readonly { stationId: string }[];
};

/** A via is useful where non-loop services offer different paths to one terminus. */
export function nonLoopViaStationIds(
  branches: ArrivalPath[],
  stationId: string,
) {
  const directions = branches.flatMap((branch) => {
    const destination = branch.entries.at(-1)?.stationId;
    const visits = branch.entries.flatMap((entry, index) =>
      entry.stationId === stationId ? [index] : [],
    );
    if (
      !destination ||
      isLoopPath(branch.entries, destination) ||
      visits.length !== 1 ||
      visits[0] >= branch.entries.length - 1
    )
      return [];
    return [
      {
        ...branch,
        destination,
        remaining: branch.entries
          .slice(visits[0] + 1, -1)
          .map((entry) => entry.stationId),
      },
    ];
  });
  const vias = new Map<string, string>();
  for (const branch of directions) {
    const alternatives = directions.filter(
      (other) =>
        other.id !== branch.id &&
        other.lineId === branch.lineId &&
        other.destination === branch.destination,
    );
    if (!alternatives.length) continue;
    const via = branch.remaining.find((candidate) =>
      alternatives.every((other) => !other.remaining.includes(candidate)),
    );
    if (via) vias.set(branch.id, via);
  }
  return vias;
}

/** Compare matching loop visits, finding a waypoint unique to each service. */
export function loopVisitDirections(
  branches: ArrivalPath[],
  stationId: string,
) {
  const visits = (path: ArrivalPath['entries']) =>
    path.flatMap((entry, index) =>
      entry.stationId === stationId && index < path.length - 1 ? [index] : [],
    );
  const result = new Map<
    string,
    { nextStopStationId: string; viaStationId?: string }[]
  >();
  for (const branch of branches) {
    const destination = branch.entries.at(-1)?.stationId;
    const branchVisits = visits(branch.entries);
    if (
      !destination ||
      !isLoopPath(branch.entries, destination) ||
      branchVisits.length < 2
    )
      continue;
    const alternatives = branches.filter(
      (other) =>
        other.id !== branch.id &&
        other.lineId === branch.lineId &&
        other.entries.at(-1)?.stationId === destination &&
        isLoopPath(other.entries, destination) &&
        visits(other.entries).length === branchVisits.length,
    );
    result.set(
      branch.id,
      branchVisits.map((index, visit) => {
        const remaining = branch.entries
          .slice(index + 1)
          .map((entry) => entry.stationId);
        const viaStationId = alternatives.length
          ? remaining.find((candidate, offset) =>
              alternatives.every((other) => {
                const otherVisit = visits(other.entries)[visit];
                return (
                  other.entries[otherVisit + offset + 1]?.stationId !==
                  candidate
                );
              }),
            )
          : undefined;
        return {
          nextStopStationId: branch.entries[index + 1].stationId,
          ...(viaStationId ? { viaStationId } : {}),
        };
      }),
    );
  }
  return result;
}
